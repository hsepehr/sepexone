/**
 * The website's own address, from the one setting APP_URL (apphosting.yaml). Every link in a Telegram message or an
 * email comes from here, so a new domain is one change (docs/DEPLOY_VERCEL_APPHOSTING.md). It is never taken from a
 * request, because a caller could then put their own address into our messages.
 */
export const siteUrl = (): string => (process.env.APP_URL || '').trim().replace(/\/+$/, '');

/** Hosts that open this website: the main one, and others that still work (TON_PROOF_DOMAINS), such as the one before a move. */
export function siteHosts(): string[] {
  const hosts = (process.env.TON_PROOF_DOMAINS || '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean);
  try {
    hosts.unshift(new URL(siteUrl()).host);
  } catch {
    /* APP_URL is not set */
  }
  return [...new Set(hosts)];
}

/** `text` with a link to a page of the website under it. */
export const withLink = (text: string, page = ''): string => (siteUrl() ? `${text}\n${siteUrl()}${page}` : text);

/** Opens the site inside Telegram (TELEGRAM_MINI_APP, a t.me link). `start` names a page: see startPath in src/lib/telegram.ts. */
export function miniAppUrl(start = ''): string {
  const base = (process.env.TELEGRAM_MINI_APP || '').trim().replace(/\/+$/, '');
  if (!/^https:\/\/t\.me\/\w+(\/\w+)?$/.test(base)) return '';
  return start ? `${base}?startapp=${start}` : base;
}

export interface TextLink {
  type: 'text_link';
  offset: number;
  length: number;
  url: string;
}

/** The main website (LANDING_URL), which presents Sepex. Without it, the exchange itself. */
const landingUrl = (): string => (process.env.LANDING_URL || '').trim().replace(/\/+$/, '') || siteUrl();

/** For messages to users: the Mini App, where they act on the message, and the main website. */
const userLinks = (start: string) =>
  [
    { text: 'dApp', url: miniAppUrl(start) },
    { text: 'Sepex', url: landingUrl() },
  ].filter((l) => l.url);

/**
 * `text` with "dApp | Sepex" under it, for a Telegram message to a user. The words are linked with `entities`, not
 * HTML, so names and chat text inside the message need no escaping.
 */
export function withUserLinks(text: string, start = ''): { text: string; entities: TextLink[] } {
  const entities: TextLink[] = [];
  let out = text;
  for (const l of userLinks(start)) {
    out += entities.length ? ' | ' : '\n\n';
    entities.push({ type: 'text_link', offset: out.length, length: l.text.length, url: l.url });
    out += l.text;
  }
  return { text: out, entities };
}

/** The same two links as one row of buttons; Telegram takes only https ones. Empty when nothing is set. */
export const userLinkButtons = (start = '') => userLinks(start).filter((l) => l.url.startsWith('https://'));
