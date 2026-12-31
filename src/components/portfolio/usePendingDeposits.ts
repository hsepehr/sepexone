import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { authedPost } from '../../firebase';
import type { ExchangeFunds } from './useExchangeFunds';

/** A deposit the user signed that is not in their balance yet. */
export interface PendingDeposit {
  id: string;
  network: 'TON' | 'BSC';
  asset: string;
  /** ledger units */
  amount: string;
  /** known on BSC only, where the deposit is credited by its hash */
  hash: string | null;
  at: number;
}

const HOUR = 3600_000;
/** After this it no longer shows: the transfer was dropped by the network, or it was credited another way. */
const KEEP: Record<PendingDeposit['network'], number> = { TON: HOUR, BSC: 24 * HOUR };
/** Waits between two looks at the blockchain; after the last one the next page load starts again. */
const WAITS = [12_000, 18_000, 30_000, 60_000, 60_000, 120_000];

const keyOf = (uid: string) => `sepex.pendingDeposits.${uid}`;
const fresh = (list: PendingDeposit[]) => list.filter((d) => Date.now() - d.at < KEEP[d.network]);
function read(uid: string): PendingDeposit[] {
  try {
    const list = JSON.parse(localStorage.getItem(keyOf(uid)) || '[]');
    return Array.isArray(list) ? fresh(list) : [];
  } catch {
    return [];
  }
}

/** Those that no deposit of the activity list accounts for yet. Each credited deposit settles one of them. */
export function unsettled(pending: PendingDeposit[], activity: ExchangeFunds['activity']): PendingDeposit[] {
  const arrived = activity.filter((a) => a.what === 'deposit');
  return pending.filter((p) => {
    const i = arrived.findIndex((d) =>
      p.hash
        ? d.hash?.toLowerCase() === p.hash.toLowerCase()
        : d.chain === p.network && d.asset === p.asset && d.amount === p.amount && Date.parse(d.at) > p.at - 60_000,
    );
    if (i >= 0) arrived.splice(i, 1);
    return i < 0;
  });
}

/**
 * Follows signed deposits until they are credited. It lives on the wallet page and not in the deposit card, so the
 * card can close, and it survives a reload: nobody else tells the server the hash of a BSC deposit.
 */
export function usePendingDeposits(uid: string | undefined, funds: ExchangeFunds) {
  const [list, setList] = useState<PendingDeposit[]>([]);
  const [round, setRound] = useState(0);
  const { load, activity } = funds;

  useEffect(() => setList(uid ? read(uid) : []), [uid]);

  const items = useMemo(() => unsettled(list, activity), [list, activity]);
  const latest = useRef(items);
  latest.current = items;

  const save = useCallback(
    (next: PendingDeposit[]) => {
      if (!uid) return;
      setList(next);
      try {
        if (next.length) localStorage.setItem(keyOf(uid), JSON.stringify(next));
        else localStorage.removeItem(keyOf(uid));
      } catch {
        /* private mode */
      }
    },
    [uid],
  );
  useEffect(() => {
    if (items.length < list.length) save(items);
  }, [items, list, save]);

  const add = useCallback(
    (d: Omit<PendingDeposit, 'id' | 'at'>) => {
      const at = Date.now();
      save([...latest.current, { ...d, id: `${at}-${Math.random().toString(36).slice(2, 8)}`, at }]);
      setRound((n) => n + 1);
    },
    [save],
  );

  const waiting = items.length > 0;
  useEffect(() => {
    if (!uid || !waiting) return;
    let timer = 0;
    let stopped = false;
    const look = async (step: number) => {
      const now = fresh(latest.current);
      if (now.length < latest.current.length) save(now);
      if (now.some((d) => d.network === 'TON')) await authedPost('/api/deposits/check', {}).catch(() => undefined);
      const hashes = now.flatMap((d) => (d.hash ? [d.hash] : []));
      for (const [i, txHash] of hashes.entries()) {
        // the server takes one every 3 seconds
        if (i) await new Promise((r) => setTimeout(r, 3500));
        if (stopped) return;
        await authedPost('/api/bsc/deposits/claim', { txHash }).catch(() => undefined);
      }
      if (stopped) return;
      await load();
      if (!stopped && step + 1 < WAITS.length) timer = window.setTimeout(() => void look(step + 1), WAITS[step + 1]);
    };
    timer = window.setTimeout(() => void look(0), WAITS[0]);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [uid, waiting, round, load, save]);

  return { items, add };
}

export type PendingDeposits = ReturnType<typeof usePendingDeposits>;
