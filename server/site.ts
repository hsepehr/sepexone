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
