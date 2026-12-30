import type { Express, Request, Response } from 'express';
import { alertUser, telegramIdsOf } from '../auth/securityAlerts.ts';
import { getKyc, userView } from '../kyc/kyc.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { findUser } from '../profile/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { telegram } from '../telegram/api.ts';
import { confirmable } from '../security/routes.ts';
import { firebaseDirectory, limit } from '../transfers/routes.ts';
import { adminCustom, claimStates, claimTask, decideClaim, listCustomTasks, saveCustomTask, setCustomTask, startTask, tokenRewards, type CustomTask } from './customTasks.ts';
import {
  adjustPoints, adminOverview, changeSeasonDays, currentSeason, getSettings, isRunning, leaderboard, listTasks, myPoints, PointsError, rates, saveSettings,
  saveTask, saveTelegramMember, startSeason, syncPoints, userTasks, type Ranked, type Season,
} from './points.ts';
import { getCrossChainConfig } from '../swap/crossChain.ts';
import { checkSwaps, sentSwap, setCrossFee, startSwap, swapRates, waitingSwaps } from './swaps.ts';

const seasonView = (s: Season | null) => s && { number: s.id, startsAt: s.starts_at, endsAt: s.ends_at, running: isRunning(s) };

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** What everyone sees, kept for a minute so page views do not each read the whole season. */
let shared: { at: number; data: Promise<{ season: Season | null; rates: Awaited<ReturnType<typeof rates>> & { swap: Awaited<ReturnType<typeof swapRates>> }; tasks: Array<{ code: string; points: number }>; channel: string | null; custom: CustomTask[]; top: Ranked[] }> } | null = null;
function publicData() {
  if (!shared || Date.now() - shared.at > 60_000) {
    const data = (async () => {
      const [season, r, swap, tasks, settings, custom] = await Promise.all([currentSeason(), rates(), swapRates(), listTasks(), getSettings(), listCustomTasks()]);
      return {
        season,
        rates: { ...r, swap },
        tasks: tasks.filter((t) => t.enabled && (t.code !== 'telegram' || settings.telegramChannel)).map(({ code, points }) => ({ code, points })),
        channel: settings.telegramChannel,
        custom,
        top: season ? await leaderboard(season.id) : [],
      };
    })();
    data.catch(() => (shared = null));
    shared = { at: Date.now(), data };
  }
  return shared.data;
}

export function registerPointsRoutes(app: Express, deps: SecureRouteDeps): void {
  const dir = firebaseDirectory(deps);
  setCrossFee(() => getCrossChainConfig(deps));
  const route = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request) => Promise<unknown>) =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new PointsError(503, 'Ledger is not configured yet');
        const out = await run(req);
        res.setHeader('Cache-Control', 'private, no-store');
        res.json(out);
      } catch (err) {
        fail(res, err, fallback);
      }
    });

  route('get', '/api/points', 'Could not load points', async () => {
    const d = await publicData();
    return { season: seasonView(d.season), rates: d.rates, tasks: d.tasks, channel: d.channel, custom: d.custom, top: d.top.map(({ uid: _uid, ...x }) => x) };
  });

  route('get', '/api/points/me', 'Could not load your points', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points:${uid}`, 30, 60_000);
    // a price source that is down must not hide the page
    await syncPoints().catch((e: unknown) => console.error('[points] sync failed', e));
    // the chains can be slow: the page opens anyway, and the check goes on
    const swaps = checkSwaps(uid).catch((e: unknown) => console.error('[points] swaps could not be checked', e));
    await Promise.race([swaps, wait(6000)]);
    const tasks = await userTasks(uid);
    const season = await currentSeason();
    const all = await publicData();
    const [mine, custom, tokens, waiting] = await Promise.all([season ? myPoints(uid, season.id) : null, claimStates(uid, all.custom), tokenRewards(uid), waitingSwaps(uid)]);
    return { mine, tasks, custom, tokens, swapsWaiting: waiting, verified: userView(await getKyc(uid)).status === 'verified', place: all.top.find((t) => t.uid === uid)?.number ?? null };
  });

  // The Swap page calls these two by itself: before the wallet signs, and after it sent the swap.
  route('post', '/api/points/swap/start', 'Could not note the swap', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-swap:${uid}`, 60, 10 * 60_000);
    return { id: await startSwap(uid, req.body ?? {}) };
  });
  route('post', '/api/points/swap/sent', 'Could not note the swap', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-sent:${uid}`, 60, 10 * 60_000);
    await sentSwap(uid, req.body ?? {});
    // nothing waits for this answer; a node forgets the balances of a block within a minute or so, so it is checked now
    let waiting = 1;
    for (const ms of [4000, 6000, 12_000]) {
      await wait(ms);
      waiting = await checkSwaps(uid, getPool(), 2);
      if (!waiting) break;
    }
    return { waiting };
  });

  route('post', '/api/points/telegram', 'Could not check Telegram', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-tg:${uid}`, 10, 10 * 60_000);
    const { telegramChannel } = await getSettings();
    if (!telegramChannel) throw new PointsError(409, 'This task is closed');
    const ids = await telegramIdsOf(uid, deps);
    if (!ids.length) throw new PointsError(409, 'Link your Telegram in your profile first');
    let checked = false;
    for (const id of ids) {
      const m = await telegram.call<{ status: string; is_member?: boolean }>('getChatMember', { chat_id: telegramChannel, user_id: Number(id) }).catch((e: Error) => {
        // Telegram answers this way for someone it has never seen in the channel
        if (/user not found|PARTICIPANT_ID_INVALID/i.test(e.message)) return { status: 'left', is_member: false };
        console.error('[points] getChatMember failed (is the bot an admin of the channel?)', e.message);
        return null;
      });
      if (!m) continue;
      checked = true;
      if (['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member)) {
        await saveTelegramMember(uid, id);
        return { ok: true };
      }
    }
    if (!checked) throw new PointsError(503, 'Telegram could not be checked. Please try again later.');
    throw new PointsError(409, 'You are not in the channel yet');
  });

  route('post', '/api/points/claim', 'Could not collect the points', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-task:${uid}`, 60, 10 * 60_000);
    const code = String(req.body?.code ?? '');
    const before = (await userTasks(uid)).find((t) => t.code === code);
    if (before?.state !== 'claim') throw new PointsError(409, 'There is nothing to collect for this task yet');
    await userTasks(uid, getPool(), code);
    return { points: before.points };
  });
  route('post', '/api/points/custom/start', 'Could not open the task', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-start:${uid}`, 60, 10 * 60_000);
    await startTask(uid, req.body?.id);
    return { ok: true };
  });
  route('post', '/api/points/custom/claim', 'Could not collect the reward', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points-claim:${uid}`, 30, 10 * 60_000);
    return { status: await claimTask(uid, req.body ?? {}, dir) };
  });

  /* ---------- admin ---------- */
  const admin = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request, uid: string) => Promise<unknown>) =>
    route(method, `/api/admin/points${path}`, fallback, async (req) => {
      const out = await run(req, (await requireAdmin(req, deps)).uid);
      if (method === 'post') shared = null;
      return out ?? { ok: true };
    });

  admin('get', '', 'Could not load points', async () => {
    await syncPoints().catch((e: unknown) => console.error('[points] sync failed', e));
    const o = await adminOverview(getPool());
    return { ...o, season: seasonView(o.season) };
  });
  admin('post', '/season/start', 'Could not start the season', (req, uid) => startSeason(req.body?.days, uid));
  admin('post', '/season/days', 'Could not change the season', (req, uid) => changeSeasonDays(req.body?.days, uid));
  admin('post', '/settings', 'Could not save', (req, uid) => saveSettings(req.body ?? {}, uid));
  admin('post', '/tasks', 'Could not save the task', (req, uid) => saveTask(req.body ?? {}, uid));
  admin('get', '/custom', 'Could not load the tasks', (_req, uid) => adminCustom(uid));
  admin('post', '/custom', 'Could not save the task', async (req, uid) => {
    limit(`points-task:${uid}`, 60, 10 * 60_000);
    return { id: await confirmable(uid, req.body, deps, (proof) => saveCustomTask(req.body ?? {}, uid, proof)) };
  });
  admin('post', '/custom/set', 'Could not save the task', (req, uid) => setCustomTask(req.body ?? {}, uid));
  admin('post', '/claims', 'Could not save the decision', async (req, uid) => {
    const d = await decideClaim(req.body ?? {}, uid, dir);
    const text = d.approved ? `🎁 Your task "${d.title}" was accepted: ${d.reward} was added to your Sepex account.` : `Your task "${d.title}" was not accepted.${d.note ? ` Reason: ${d.note}` : ''} You can try it again.`;
    await alertUser(d.uid, { id: d.approved ? 'task_paid' : 'task_refused', vars: [d.title, d.approved ? d.reward : (d.note ?? '')], text }, deps, undefined, async () => {});
  });
  admin('post', '/adjust', 'Could not change points', async (req, uid) => {
    const target = await findUser(String(req.body?.user ?? '').trim(), deps.getAdminFirestoreDb);
    await adjustPoints({ uid: target, points: req.body?.points, note: req.body?.note, requestId: req.body?.requestId }, uid);
  });
}
