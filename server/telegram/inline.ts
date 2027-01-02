/**
 * Inline mode: someone writes @Sepex_bot and a few letters in any chat, and picks a card to post there.
 *   @bot            prices of the first tokens of Spot
 *   @bot BNB        the price of that token
 *   @bot p2p        the writer's own open P2P ads
 *   @bot ad 12      that one ad of the writer (the Share button in "My ads" writes this)
 *   @bot gift       the writer's own open Leema Gifts
 *
 * Cards are read by everyone in the chat, so they hold only what the site shows to visitors. A person gets their own
 * ads and gifts only: whoever reads the code of a gift can take a share of it. Telegram asks again at every letter, so answers come from memory where possible.
 */
import type pg from 'pg';
import { formatUnits, parseUnits } from '../../src/lib/units.ts';
import { openGifts, type SenderGift } from '../gifts/gifts.ts';
import { getPool } from '../ledger/db.ts';
import { shareableAds, type MarketAd } from '../p2p/p2p.ts';
import { userLinkButtons } from '../site.ts';
import { displayPrices } from '../spot/displayPrices.ts';
import { getTickers, listMarkets } from '../spot/engine.ts';
import { cachedMarket } from '../spot/marketCache.ts';
import { stats24h } from '../spot/oracle.ts';
import type { Tg } from './api.ts';

export interface InlineQuery {
  id: string;
  from: { id: number };
  query: string;
}
export interface InlineDeps {
  tg: Tg;
  uidFor: (tgId: string) => Promise<string>;
  pool?: pg.Pool;
}

const MAX_RESULTS = 10;
const OWN_MS = 10_000;

/** A card to post: `title` and `description` are what the writer picks from, `text` is what the chat gets. */
const card = (id: string, title: string, description: string, text: string, start: string, entities?: Array<{ type: 'code'; offset: number; length: number }>) => {
  const buttons = userLinkButtons(start);
  return {
    type: 'article',
    id,
    title,
    description,
    input_message_content: { message_text: text, entities, link_preview_options: { is_disabled: true } },
    ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons] } } : {}),
  };
};

/* ---------------- prices ---------------- */
interface Token {
  code: string;
  name: string;
  market: string;
  /** of this exchange's own trades, for tokens without an outside market */
  ownChange: number | null;
}

/** Tokens people can open in Spot, in its order, each with its dollar market when it has one. */
const tokens = (db: pg.Pool) =>
  cachedMarket('inline-tokens', async () => {
    const [markets, tickers, names] = await Promise.all([listMarkets(db), getTickers(db), db.query<{ code: string; name: string }>('SELECT code, name FROM assets')]);
    const nameOf = new Map(names.rows.map((a) => [a.code, a.name]));
    const out = new Map<string, Token>();
    for (const m of markets) {
      if (out.has(m.base_asset) && m.quote_asset !== 'USDT') continue;
      const t = tickers.find((x) => x.symbol === m.symbol);
      const ownChange = t?.last && t.open24h ? (Number(t.last) / Number(t.open24h) - 1) * 100 : null;
      out.set(m.base_asset, { code: m.base_asset, name: nameOf.get(m.base_asset) || m.base_asset, market: m.symbol, ownChange });
    }
    return [...out.values()];
  });

export const usdPrice = (n: number) =>
  `$${n >= 1 ? n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : n.toLocaleString('en-US', { maximumSignificantDigits: 4, maximumFractionDigits: 20 })}`;

/** 24 h change in percent, like the Spot page: against the outside market, else this exchange's own trades. */
async function change(t: Token, db: pg.Pool): Promise<number | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), 2500)));
  const s = await Promise.race([stats24h(t.market, db).catch(() => null), late]).finally(() => clearTimeout(timer));
  const pct = s && s.open > 0 ? (s.close / s.open - 1) * 100 : t.ownChange;
  return pct !== null && Number.isFinite(pct) ? pct : null;
}

async function priceCards(words: string, db: pg.Pool) {
  const want = words.replace(/^\$/, '').split('/')[0].trim().toLowerCase();
  const [all, prices] = await Promise.all([tokens(db), displayPrices(db)]);
  const priced = all.filter((t) => prices[t.code]);
  const rank = (t: Token) => {
    const code = t.code.toLowerCase();
    return code === want ? 0 : code.startsWith(want) ? 1 : t.name.toLowerCase().includes(want) ? 2 : 3;
  };
  const found = priced.filter((t) => rank(t) < 3).sort((a, b) => rank(a) - rank(b));
  return Promise.all(
    found.slice(0, MAX_RESULTS).map(async (t) => {
      const price = usdPrice(prices[t.code]);
      const pct = await change(t, db);
      const moved = pct === null ? '' : `${pct < 0 ? '📉' : '📈'} ${pct < 0 ? '' : '+'}${pct.toFixed(2)}% in 24h`;
      const label = t.name === t.code ? t.code : `${t.code} (${t.name})`;
      return card(`price:${t.code}`, `${t.code} · ${price}`, [t.name, moved].filter(Boolean).join(' · '), [label, `💰 ${price}`, moved].filter(Boolean).join('\n'), `spot_${t.market.replace('/', '_')}`);
    }),
  );
}

/* ---------------- P2P ads ---------------- */
function adCard(ad: MarketAd) {
  const fiat = (v: string) => formatUnits(v, ad.fiatDecimals);
  const does = ad.side === 'sell' ? 'Selling' : 'Buying';
  const price = `${formatUnits(parseUnits(ad.price, 8), 8)} ${ad.fiat}`;
  const limits = `${fiat(ad.minFiat)} – ${fiat(ad.maxFiat)} ${ad.fiat}`;
  const a = ad.advertiser;
  const text = [
    `${ad.side === 'sell' ? '🟢' : '🔵'} ${does} ${ad.asset} on Sepex P2P`,
    '',
    `Price: ${price}`,
    `${ad.side === 'sell' ? 'Available' : 'Wanted'}: ${formatUnits(ad.available, ad.decimals, 2)} ${ad.asset}`,
    `Limit: ${limits}`,
    `Payment: ${ad.methods.map((m) => m.name).join(', ')}`,
    '',
    `👤 ${a.nickname}${a.merchant ? ' ✅' : ''}${a.totalTrades ? ` · ${a.totalTrades} trades` : ''}`,
  ].join('\n');
  return card(`ad:${ad.id}`, `${does} ${ad.asset} · ${price}`, `Limit ${limits}`, text, `ad_${ad.id}`);
}

/* ---------------- Leema Gift ---------------- */
function giftCard(g: SenderGift) {
  const gives = `${formatUnits(g.total, g.decimals)} ${g.asset} for ${g.people} ${g.people === 1 ? 'person' : 'people'}`;
  const code = `${g.code.slice(0, 4)}-${g.code.slice(4)}`;
  const text = [
    `🎁 ${g.title}`,
    `${gives} in Leema Gift on Sepex`,
    g.people > 1 ? `${g.kind === 'fixed' ? 'Equal' : 'Random'} shares` : '',
    g.kycOnly ? 'For verified users only' : '',
    `Open until ${g.expiresAt.toISOString().slice(0, 16).replace('T', ' ')} UTC, or until all shares are taken`,
    `Code: ${code}`,
  ].filter(Boolean).join('\n');
  // as `code`, one tap copies it
  return card(`gift:${g.id}`, `🎁 ${g.title}`, `${gives} · ${g.claimed} opened`, text, `gift_${g.code}`, [{ type: 'code', offset: text.length - code.length, length: code.length }]);
}

/* ---------------- what only the writer gets ---------------- */
const KINDS = {
  p2p: { cards: async (uid: string, db: pg.Pool) => (await shareableAds(uid, db)).map(adCard), none: 'You have no open P2P ad. Open Sepex' },
  gift: { cards: async (uid: string, db: pg.Pool) => (await openGifts(uid, db)).map(giftCard), none: 'You have no open gift. Open Sepex' },
};
type Cards = Array<ReturnType<typeof card>>;

const kept = new Map<string, { at: number; cards: Promise<Cards> }>();
function ownCards(kind: keyof typeof KINDS, tgId: string, deps: InlineDeps, db: pg.Pool): Promise<Cards> {
  const key = `${kind}:${tgId}`;
  const hit = kept.get(key);
  if (hit && Date.now() - hit.at < OWN_MS) return hit.cards;
  if (kept.size > 1000) kept.clear();
  const entry = { at: Date.now(), cards: deps.uidFor(tgId).then((uid) => KINDS[kind].cards(uid, db)) };
  kept.set(key, entry);
  entry.cards.catch(() => kept.delete(key));
  return entry.cards;
}

export async function answerInline(q: InlineQuery, deps: InlineDeps): Promise<void> {
  const db = deps.pool ?? getPool();
  const words = q.query.trim().slice(0, 64);
  const own = /^(?:p2p|ads?\s+(\d{1,18})|(gifts?))$/i.exec(words);
  if (!own) {
    await deps.tg.call('answerInlineQuery', { inline_query_id: q.id, results: await priceCards(words, db), cache_time: 15 });
    return;
  }
  const kind = own[2] ? 'gift' : 'p2p';
  const cards = (await ownCards(kind, String(q.from.id), deps, db)).filter((c) => !own[1] || c.id === `ad:${own[1]}`);
  await deps.tg.call('answerInlineQuery', {
    inline_query_id: q.id,
    results: cards.slice(0, MAX_RESULTS),
    cache_time: 5,
    is_personal: true, // never shown to anyone else who writes the same
    ...(cards.length ? {} : { button: { text: KINDS[kind].none, start_parameter: kind } }),
  });
}
