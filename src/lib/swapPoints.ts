/**
 * Tells the server about a swap, so it can find it on the chain and give its points (server/points/swaps.ts).
 * All of it is silent and never delays or breaks the swap itself.
 */
import { auth, authedPost } from '../firebase';

const KEY = 'sepex_swap_points';
const KEEP = 24 * 3600_000;
interface Unsent {
  id: number;
  tx: string;
  uid: string;
  at: number;
}
const unsent = (): Unsent[] => {
  try {
    return (JSON.parse(localStorage.getItem(KEY) || '[]') as Unsent[]).filter((x) => Date.now() - x.at < KEEP);
  } catch {
    return [];
  }
};
const store = (list: Unsent[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-20)));
  } catch {
    /* storage blocked */
  }
};
const send = async (x: Unsent) => {
  const r = await authedPost('/api/points/swap/sent', { id: x.id, tx: x.tx });
  // 429 and server errors are tried again when the points page opens
  if (r.ok || (r.status >= 400 && r.status < 500 && r.status !== 429 && r.status !== 401)) store(unsent().filter((y) => y.id !== x.id));
};

/** Call just before the wallet is asked to sign; give the result what the wallet sent. */
export function swapPoints(network: 'ton' | number, wallet: string | null | undefined): (tx: string) => void {
  const uid = auth.currentUser?.uid;
  if (!uid || !wallet) return () => {};
  const id = authedPost<{ id: number | null }>('/api/points/swap/start', { network: String(network), wallet })
    .then((r) => (r.ok ? r.data.id : null))
    .catch(() => null);
  return (tx) =>
    void id
      .then((n) => {
        if (!n) return;
        const x = { id: n, tx, uid, at: Date.now() };
        store([...unsent(), x]);
        return send(x);
      })
      .catch(() => {});
}

/** Swaps that the server has not heard of, because the page was closed or offline. */
export async function sendOldSwaps(): Promise<void> {
  const uid = auth.currentUser?.uid;
  // a new one is still on its way
  for (const x of unsent().filter((y) => y.uid === uid && Date.now() - y.at > 60_000)) await send(x).catch(() => {});
}
