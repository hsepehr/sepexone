/** Picks the token details for a contract address out of DexScreener's pairs. */

export interface DexToken { address?: string; name?: string; symbol?: string }

export interface DexScreenerPair {
  chainId?: string;
  pairAddress?: string;
  baseToken?: DexToken;
  quoteToken?: DexToken;
  priceUsd?: string;
  priceNative?: string;
  info?: { imageUrl?: string };
  liquidity?: { usd?: number };
}

export interface PairSide { token: DexToken; logoUrl: string; priceUsd: number | null }

const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/**
 * The best pair that holds `address`: the preferred chain first, then pairs where the token is the
 * base (DexScreener's price and logo describe the base token), then the deepest liquidity.
 */
export function pickTokenPair(
  pairs: DexScreenerPair[],
  address: string,
  supportedChains: string[],
  preferredChain?: string,
): DexScreenerPair | null {
  const rank = (p: DexScreenerPair) =>
    (preferredChain && p.chainId === preferredChain ? 2 : 0) + (same(p.baseToken?.address, address) ? 1 : 0);
  return (
    pairs
      .filter(
        (p) =>
          p?.chainId &&
          supportedChains.includes(p.chainId) &&
          (same(p.baseToken?.address, address) || same(p.quoteToken?.address, address)),
      )
      .sort((a, b) => rank(b) - rank(a) || (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0] || null
  );
}

/** The details of `address` itself in a pair, whichever side it is on. Never the other token's. */
export function tokenSide(pair: DexScreenerPair, address: string): PairSide | null {
  const usd = Number(pair.priceUsd) || null;
  if (pair.baseToken && same(pair.baseToken.address, address)) {
    return { token: pair.baseToken, logoUrl: pair.info?.imageUrl || '', priceUsd: usd };
  }
  if (pair.quoteToken && same(pair.quoteToken.address, address)) {
    // priceNative is the base token's price in the quote token.
    const inQuote = Number(pair.priceNative);
    return { token: pair.quoteToken, logoUrl: '', priceUsd: usd && inQuote > 0 ? usd / inQuote : null };
  }
  return null;
}
