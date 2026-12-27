import { authedPost } from '../../firebase';
import { messagesChanged } from '../../lib/messagesChanged';

/** What the server says next to an error of the second step (see server/security/guard.ts). */
export interface Need {
  error?: string;
  need?: 'pin' | 'pin_setup' | 'pin_locked' | 'pin_easy' | 'pin_owner' | 'login' | 'code' | 'telegram' | 'setup' | 'wait' | 'open_bot' | 'locked' | 'blocked' | 'hold';
  problem?: 'wrong' | 'used' | 'locked';
  /** pin: an authenticator code may be entered in its place */
  codeInstead?: boolean;
  /** pin: tries before it is locked */
  left?: number;
  /** pin_setup: the authenticator is on, so its code is needed too */
  withCode?: boolean;
  confirmation?: string;
  bot?: string;
  until?: string;
  reason?: string;
  limitUsd?: number | null;
}
export type Proof = { sfPin?: string; sfCode?: string; sfConfirmation?: string };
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
 * authedPost for anything that sends money out or links a wallet. When the server asks for the PIN, a code or a tap in
 * Telegram, the user is asked here and the same request is sent again with the answer.
 */
export async function securePost<T = Record<string, unknown>>(url: string, body: Record<string, unknown>) {
  let proof: Proof = {};
  let codeInstead = false;
  for (;;) {
    const r = await authedPost<T>(url, { ...body, ...proof });
    const need = r.data as Need;
    if (r.ok) messagesChanged(); // a new wallet, a held withdrawal and a new PIN write an alert
    if (r.ok || !need.need || !host) return r;
    if (r.status !== 428) return { ...r, data: { ...r.data, error: host.explain(need) } };
    // a wrong PIN is refused before the server looks at the rest, so remember what it said the first time
    if (need.need === 'pin') need.codeInstead = codeInstead = need.codeInstead ?? codeInstead;
    const answer = await host.ask(need);
    if (!answer) return { ...r, data: { ...r.data, error: host.explain({}) } };
    // a code is good for one try; an answer in Telegram stays valid until it is used
    const sfPin = need.need === 'pin' || need.need === 'pin_setup' ? answer.sfPin : proof.sfPin;
    proof = { sfPin, sfConfirmation: answer.sfConfirmation ?? proof.sfConfirmation, sfCode: answer.sfCode };
  }
}
