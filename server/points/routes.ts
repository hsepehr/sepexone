import type { Express, Request, Response } from 'express';
import { telegramIdsOf } from '../auth/securityAlerts.ts';
import { getPool, isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import { findUser } from '../profile/routes.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import { telegram } from '../telegram/api.ts';
import { limit } from '../transfers/routes.ts';
import {
  adjustPoints, adminOverview, changeSeasonDays, currentSeason, getSettings, isRunning, leaderboard, listTasks, myPoints, PointsError, rates, saveSettings,
  saveTask, saveTelegramMember, startSeason, syncPoints, userTasks, type Ranked, type Season,
} from './points.ts';

const seasonView = (s: Season | null) => s && { number: s.id, startsAt: s.starts_at, endsAt: s.ends_at, running: isRunning(s) };

/** What everyone sees, kept for a minute so page views do not each read the whole season. */
let shared: { at: number; data: Promise<{ season: Season | null; rates: Awaited<ReturnType<typeof rates>>; tasks: Array<{ code: string; points: number }>; channel: string | null; top: Ranked[] }> } | null = null;
function publicData() {
  if (!shared || Date.now() - shared.at > 60_000) {
    const data = (async () => {
      const [season, r, tasks, settings] = await Promise.all([currentSeason(), rates(), listTasks(), getSettings()]);
      return {
        season,
        rates: r,
        tasks: tasks.filter((t) => t.enabled && (t.code !== 'telegram' || settings.telegramChannel)).map(({ code, points }) => ({ code, points })),
        channel: settings.telegramChannel,
        top: season ? await leaderboard(season.id) : [],
      };
    })();
    data.catch(() => (shared = null));
    shared = { at: Date.now(), data };
  }
  return shared.data;
}

export function registerPointsRoutes(app: Express, deps: SecureRouteDeps): void {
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
    return { season: seasonView(d.season), rates: d.rates, tasks: d.tasks, channel: d.channel, top: d.top.map(({ uid: _uid, ...x }) => x) };
  });

  route('get', '/api/points/me', 'Could not load your points', async (req) => {
    const { uid } = await requireUser(req, deps);
    limit(`points:${uid}`, 30, 60_000);
    // a price source that is down must not hide the page
    await syncPoints().catch((e: unknown) => console.error('[points] sync failed', e));
    const tasks = await userTasks(uid);
    const season = await currentSeason();
    const mine = season ? await myPoints(uid, season.id) : null;
    return { mine, tasks, place: (await publicData()).top.find((t) => t.uid === uid)?.number ?? null };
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
  admin('post', '/adjust', 'Could not change points', async (req, uid) => {
    const target = await findUser(String(req.body?.user ?? '').trim(), deps.getAdminFirestoreDb);
    await adjustPoints({ uid: target, points: req.body?.points, note: req.body?.note, requestId: req.body?.requestId }, uid);
  });
}
