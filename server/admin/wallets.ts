/**
 * What the exchange's own wallets really hold, read from the blockchains by address. No key is ever here.
 * Together with the ledger it answers the question that matters most: is everything the users own really there?
 */
import { Address } from '@ton/core';
import type pg from 'pg';
import { createBscClient, normalizeEvmAddress, type BscClient } from '../chain/bscClient.ts';
import { TonClient } from '../chain/tonClient.ts';
import { getPool } from '../ledger/db.ts';
import { BNB_GAS_FLOOR, bscSettings, isNativeBnb, loadBscListings, toLedger } from '../payments/bsc.ts';
import { futuresStatus, loadFuturesListings } from '../payments/futures.ts';
import { isNativeTon, loadAssets, nativeAssetCode } from '../payments/deposits.ts';
import { hotAssets, TON_FOR_JETTON_PAYOUT } from '../payments/hotWallet.ts';
import { marketUsd, type UsdOf } from '../payments/withdrawalRules.ts';

export interface WalletAsset {
  asset: string;
  name: string;
  decimals: number;
  usd: number | null;
  balance: string;
  /** the coin that pays the network fees */
  gas: boolean;
  /** hot wallets: under the alert level, or too little for the fees of one payout */
  low: boolean;
}
export interface ExchangeWallet {
  chain: 'TON' | 'BSC' | 'FUTURES';
  /** hot pays withdrawals by itself; deposit is where users send to, and the reserve the hot wallet is refilled from */
  role: 'hot' | 'deposit';
  /** null: not set up */
  address: string | null;
  error: string | null;
  /** tokens this wallet is asked for, also when it could not be read */
  lists: string[];
  assets: WalletAsset[];
}
export interface WalletClients {
  ton: Pick<TonClient, 'getTonBalance' | 'getJettonBalances'>;
  bsc: Pick<BscClient, 'getBalance' | 'getTokenBalance'>;
}

const tonAddress = (text: string | undefined): Address | null => {
  try {
    return Address.parse((text || '').trim());
  } catch {
    return null;
  }
};

export async function wallets(
  pool: pg.Pool = getPool(),
  clients: WalletClients = { ton: new TonClient({ apiKey: process.env.TONCENTER_API_KEY || undefined }), bsc: createBscClient() },
  usdOf: UsdOf = marketUsd,
): Promise<{ wallets: ExchangeWallet[]; at: string }> {
  const [info, tonAssets, limits, listings, settings] = await Promise.all([
    pool.query<{ code: string; name: string; chain: string; decimals: number; contract_address: string | null }>('SELECT code, name, chain, decimals, contract_address FROM assets'),
    loadAssets(pool),
    hotAssets(pool),
    // a token that was switched off can still be in a wallet
    loadBscListings(pool, { includeInactive: true }),
    bscSettings(pool),
  ]);
  const prices = new Map<string, Promise<number | null>>();
  const usd = (code: string) => {
    if (!prices.has(code)) prices.set(code, usdOf(info.rows.find((a) => a.code === code)!).catch(() => null));
    return prices.get(code)!;
  };
  const line = async (code: string, balance: bigint, gas: boolean, low: boolean): Promise<WalletAsset> => {
    const a = info.rows.find((x) => x.code === code)!;
    return { asset: code, name: a.name, decimals: a.decimals, usd: await usd(code), balance: balance.toString(), gas, low };
  };
  const read = async (w: Omit<ExchangeWallet, 'error' | 'assets'>, load: () => Promise<WalletAsset[]>): Promise<ExchangeWallet> => {
    if (!w.address) return { ...w, error: null, assets: [] };
    try {
      return { ...w, error: null, assets: await load() };
    } catch (err) {
      console.error(`[admin] could not read the ${w.chain} ${w.role} wallet`, err);
      return { ...w, error: String((err as Error).message || err).slice(0, 200), assets: [] };
    }
  };

  // several listings can stand for the coin itself (GRAM, an old TON); it is one balance
  const native = nativeAssetCode(tonAssets);
  const tonLists = tonAssets.filter((a) => a.code === native || !isNativeTon(a));
  const ton = (role: ExchangeWallet['role'], address: Address | null) =>
    read({ chain: 'TON', role, lists: tonLists.map((a) => a.code), address: address?.toString({ bounceable: false, urlSafe: true }) ?? null }, async () => {
      const [coin, jettons] = await Promise.all([clients.ton.getTonBalance(address!), clients.ton.getJettonBalances(address!)]);
      return Promise.all(
        tonLists.map((a) => {
          const gas = a.code === native;
          const balance = gas ? coin : (jettons.get(Address.parse(a.contract_address!).toRawString()) ?? 0n);
          const l = limits.find((x) => x.code === a.code);
          const alert = l?.withdrawals_enabled ? BigInt(l.hot_low_balance) : 0n;
          return line(a.code, balance, gas, role === 'hot' && (balance < alert || (gas && balance < TON_FOR_JETTON_PAYOUT)));
        }),
      );
    });
  const bsc = (role: ExchangeWallet['role'], address: string | null) =>
    read({ chain: 'BSC', role, address, lists: listings.map((l) => l.asset) }, () =>
      Promise.all(
        listings.map(async (l) => {
          const gas = isNativeBnb(l);
          const units = gas ? await clients.bsc.getBalance(address!) : await clients.bsc.getTokenBalance(l.contract_address!, address!);
          const balance = toLedger(units, l);
          const alert = l.withdrawals_enabled ? BigInt(l.hot_low_balance) : 0n;
          return line(l.asset, balance, gas, role === 'hot' && (balance < alert || (gas && units < BNB_GAS_FLOOR)));
        }),
      ),
    );

  // Sepex's Futures account: only the signer can read it, so this is what it saw last
  const futures = await futuresStatus(pool);
  const futuresLists = futures ? await loadFuturesListings(pool, { includeInactive: true }) : [];
  const futuresWallet = () =>
    read({ chain: 'FUTURES', role: 'hot', address: futures!.address, lists: futuresLists.map((l) => l.asset) }, () =>
      Promise.all(
        futuresLists.map((l) => {
          const balance = toLedger(BigInt(futures!.balances[l.contract_address!] ?? 0), l);
          return line(l.asset, balance, false, l.withdrawals_enabled && balance < BigInt(l.hot_low_balance));
        }),
      ),
    );

  const tonHot = tonAddress(process.env.HOT_WALLET_ADDRESS);
  const tonDeposit = tonAddress(process.env.DEPOSIT_TON_ADDRESS);
  const list = await Promise.all([
    ton('hot', tonHot),
    // the same address twice would count the money twice
    ...(tonHot && tonDeposit?.equals(tonHot) ? [] : [ton('deposit', tonDeposit)]),
    bsc('hot', normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '')),
    bsc('deposit', settings.depositAddress),
    ...(futures ? [futuresWallet()] : []),
  ]);
  return { wallets: list, at: new Date().toISOString() };
}
