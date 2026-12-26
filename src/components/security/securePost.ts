import { authedPost } from '../../firebase';

/** What the server says next to an error of the second step (see server/security/guard.ts). */
export interface Need {
  error?: string;
  need?: 'code' | 'telegram' | 'setup' | 'wait' | 'open_bot' | 'locked' | 'blocked' | 'hold';
  problem?: 'wrong' | 'used';
  confirmation?: string;
  bot?: string;
  until?: string;
  reason?: string;
  limitUsd?: number | null;
}
export type Proof = { sfCode?: string; sfConfirmation?: string };
export interface Host {
  /** null = the user closed the question */
  ask: (need: Need) => Promise<Proof | null>;
  explain: (need: Need) => string;
}
let host: Host | null = null;
/** SecondFactorDialog puts itself here while it is on the page. Returns the clean-up. */
export function setHost(mine: Host) {
  host = mine;
  return () => {
    if (host === mine) host = null;
  };
}

/**
 * authedPost for anything that sends money out or links a wallet. When the server asks for a code or for a tap in
 * Telegram, the user is asked here and the same request is sent again with the answer.
 */
export async function securePost<T = Record<string, unknown>>(url: string, body: Record<string, unknown>) {
  let proof: Proof = {};
  for (;;) {
    const r = await authedPost<T>(url, { ...body, ...proof });
    const need = r.data as Need;
    if (r.ok || !need.need || !host) return r;
    if (r.status !== 428) return { ...r, data: { ...r.data, error: host.explain(need) } };
    const answer = await host.ask(need);
    if (!answer) return { ...r, data: { ...r.data, error: host.explain({}) } };
    // a code is good for one try; an answer in Telegram stays valid until it is used
    proof = { sfConfirmation: answer.sfConfirmation ?? proof.sfConfirmation, sfCode: answer.sfCode };
  }
}
