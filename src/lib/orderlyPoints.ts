/** Futures points: Orderly, the futures provider, counts and ranks them by its own rules. We only show them. */
export const ORDERLY_BROKER_ID = (import.meta.env.VITE_ORDERLY_FUTURES_BROKER_ID || 'paisa').trim();

const API = 'https://api.orderly.org/v1/public/points';
const PAGE = 100;
const PAGES = 10;

const get = async <T>(path: string): Promise<T[]> => {
  const r = await fetch(`${API}/${path}`);
  const body = (await r.json()) as { success: boolean; data?: { rows?: T[] } };
  if (!r.ok || !body.success) throw new Error('Futures points could not be loaded');
  return body.data?.rows ?? [];
};

/** The campaign that is running now; null when there is none. */
export async function futuresStage(): Promise<{ id: number; name: string } | null> {
  const rows = await get<{ stage_id: number; stage_name: string; status: string }>(`stages?broker_id=${ORDERLY_BROKER_ID}`);
  const s = rows.find((x) => x.status === 'active');
  return s ? { id: s.stage_id, name: s.stage_name } : null;
}

export interface FuturesPoints {
  total: number;
  week: number;
  rank: number | null;
}
/** The points of one wallet. Orderly's ranking has no search, so its pages are read until the wallet is found. */
export async function futuresPoints(stage: number, wallet: string): Promise<FuturesPoints> {
  const find = async (period: 'all_time' | 'this_week') => {
    for (let page = 1; page <= PAGES; page++) {
      const rows = await get<{ rank: number; address: string; total_points: number }>(`rankings?page=${page}&size=${PAGE}&stage=${stage}&period=${period}&broker_id=${ORDERLY_BROKER_ID}`);
      const mine = rows.find((r) => r.address.toLowerCase() === wallet.toLowerCase());
      if (mine || rows.length < PAGE) return mine;
    }
  };
  const [all, week] = await Promise.all([find('all_time'), find('this_week')]);
  return { total: all?.total_points ?? 0, week: week?.total_points ?? 0, rank: all?.rank ?? null };
}
