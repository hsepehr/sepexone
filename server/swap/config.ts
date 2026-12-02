// Swap fee configuration. The fee is charged on every swap but is never shown in the UI;
// it is taken by the DEX/aggregator contracts and paid to the wallets below.

/** STON.fi v2 referral wallet. Fees accrue in STON.fi Vault contracts and are claimed from
 *  https://app.ston.fi/vault (or the STON.fi SDK demo app) with this wallet. */
const DEFAULT_TON_FEE_WALLET = 'UQDLjigoSdUAWBvnB4TRAzksDwx8D06Q4vfiT2A9retx-jq4';
/** EVM fee wallet (same address on every EVM chain). */
const DEFAULT_EVM_FEE_WALLET = '0xca1e55aBedF9071d447553B1c842DaD99B36ff20';

function clampBps(raw: string | undefined, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || raw === undefined || raw === '') return fallback;
  return Math.max(0, Math.min(max, Math.round(n)));
}

export function getSwapFeeConfig() {
  const tonFeeWallet = (process.env.TON_SWAP_FEE_WALLET || DEFAULT_TON_FEE_WALLET).trim();
  // STON.fi v2 accepts 0..100 bps (1%) for the referral fee.
  const tonFeeBps = clampBps(process.env.TON_SWAP_FEE_BPS ?? process.env.SWAP_FEE_BPS, 25, 100);
  const evmFeeWallet = (process.env.EVM_SWAP_FEE_WALLET || DEFAULT_EVM_FEE_WALLET).trim();
  // 0x allows up to 1000 bps; keep it at most 3%. Default 50 = 0.5%.
  const evmFeeBps = clampBps(process.env.EVM_SWAP_FEE_BPS, 50, 300);
  // 0x Swap API v2 key (dashboard.0x.org). Server-side only; never ship it to the browser.
  const zeroXApiKey = (process.env.ZEROX_API_KEY || '').trim();
  const kyberClientId = (process.env.KYBERSWAP_CLIENT_ID || 'SepexOne').trim();
  const kyberApiKey = (process.env.KYBERSWAP_API_KEY || '').trim();
  return {
    tonFeeWallet,
    tonFeeBps,
    evmFeeWallet: /^0x[0-9a-fA-F]{40}$/.test(evmFeeWallet) ? evmFeeWallet : '',
    evmFeeBps,
    kyberClientId,
    kyberApiKey,
    zeroXApiKey,
  };
}
