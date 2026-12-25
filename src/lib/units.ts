/** Integer smallest-unit strings <-> human decimal strings, without floating point. */
export function formatUnits(raw: string | bigint | null | undefined, decimals: number, maxFrac = decimals): string {
  if (raw === null || raw === undefined || raw === '') return '-';
  let v = typeof raw === 'bigint' ? raw : BigInt(raw);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const int = v / base;
  let frac = (v % base).toString().padStart(decimals, '0').slice(0, Math.max(0, maxFrac));
  frac = frac.replace(/0+$/, '');
  const intStr = int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${neg ? '-' : ''}${intStr}${frac ? `.${frac}` : ''}`;
}

/** "1.5" -> 1500000n for 6 decimals; null when invalid or too precise. */
export function parseUnits(human: string, decimals: number): bigint | null {
  const s = human.trim().replace(/,/g, '');
  if (!/^\d{1,30}(\.\d{0,18})?$/.test(s)) return null;
  const [int, frac = ''] = s.split('.');
  if (frac.length > decimals) return null;
  return BigInt(int) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, '0') || '0');
}

/** Bigint -> plain decimal string usable as form input (no thousands separators). */
export function toInput(v: bigint, decimals: number): string {
  return formatUnits(v, decimals).replace(/,/g, '');
}

/** A number as a plain decimal (never 9.877e-7): `sig` significant digits, e.g. 0.0000009877. */
export function plainNumber(n: number, sig = 4): string {
  if (!Number.isFinite(n)) return '-';
  if (Math.abs(n) >= 1) return n.toLocaleString('en-US', { maximumFractionDigits: 4, useGrouping: false });
  return n.toLocaleString('en-US', { maximumSignificantDigits: sig, useGrouping: false });
}

/**
 * Lot size that allows this minimum order: the current lot when it already divides the minimum, else the largest
 * finer one (e.g. lot 1, minimum 0.00001 -> 0.00001). It always divides the current lot, so open orders stay valid.
 */
export function fitLot(minOrder: bigint, lot: bigint): bigint {
  if (minOrder <= 0n || lot <= 0n || minOrder % lot === 0n) return lot;
  let a = lot;
  let b = 1n;
  while (minOrder % (b * 10n) === 0n) b *= 10n;
  while (b) [a, b] = [b, a % b];
  return a;
}

/** Price tick for this lot: one lot at one tick must be worth at least 1 quote unit (the server refuses less). */
export function fitTick(tick: bigint, lot: bigint, priceBaseDecimals: number): bigint {
  if (tick <= 0n || lot <= 0n) return tick;
  let t = tick;
  while (t * lot < 10n ** BigInt(priceBaseDecimals)) t *= 10n;
  return t;
}
