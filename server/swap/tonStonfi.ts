// STON.fi v2 swaps with a referral fee paid to the platform's TON fee wallet.
// The quote comes from STON.fi's simulate endpoint with the referral set, so the amount the
// user sees is already net of the fee; the transaction is built with the same referral so the
// router pays the fee into the STON.fi Vault owned by the fee wallet.
import { beginCell, storeStateInit } from '@ton/core';
import { StonApiClient } from '@ston-fi/api';
import { Client, dexFactory } from '@ston-fi/sdk';
import { getSwapFeeConfig } from './config.ts';

export const TON_NATIVE_ADDRESS = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';

let apiClient: StonApiClient | null = null;
let tonClient: Client | null = null;

function getApi(): StonApiClient {
  if (!apiClient) apiClient = new StonApiClient();
  return apiClient;
}

function getTonClient(): Client {
  if (!tonClient) {
    tonClient = new Client({
      endpoint: process.env.TONCENTER_RPC_URL || 'https://toncenter.com/api/v2/jsonRPC',
      apiKey: process.env.TONCENTER_API_KEY || undefined,
      stonApiClient: getApi(),
    });
  }
  return tonClient;
}

export function isTonNative(addr: string): boolean {
  return addr === TON_NATIVE_ADDRESS || ['ton', 'gram'].includes(addr.toLowerCase());
}

export async function simulateStonfiSwap(params: {
  offerAddress: string;
  askAddress: string;
  offerUnits: string;
  slippageTolerance: string;
}) {
  const fee = getSwapFeeConfig();
  return getApi().simulateSwap({
    offerAddress: params.offerAddress,
    askAddress: params.askAddress,
    offerUnits: params.offerUnits,
    slippageTolerance: params.slippageTolerance,
    ...(fee.tonFeeBps > 0 && fee.tonFeeWallet
      ? { referralAddress: fee.tonFeeWallet, referralFeeBps: String(fee.tonFeeBps) }
      : {}),
  });
}

/** Spot price of 1 token in TON from STON.fi pools (no fee). Used to show a USD price for jettons
 *  STON.fi has no USD price for (e.g. small pools), as the STON.fi UI shows "$-" for those. */
export async function spotPriceInTon(tokenAddress: string, decimals: number): Promise<number | null> {
  const units = (10n ** BigInt(Math.max(0, Math.min(18, decimals)))).toString();
  try {
    const sim = await getApi().simulateSwap({
      offerAddress: tokenAddress,
      askAddress: TON_NATIVE_ADDRESS,
      offerUnits: units,
      slippageTolerance: '0.01',
    });
    const rate = Number(sim.swapRate);
    if (Number.isFinite(rate) && rate > 0) return rate;
    const ask = Number(sim.askUnits) / 1e9;
    return ask > 0 ? ask : null;
  } catch {
    return null;
  }
}

export interface TonConnectMessage {
  address: string;
  amount: string;
  payload?: string;
  stateInit?: string;
}

/** Re-simulates on the server (so the client cannot drop the referral) and builds TonConnect messages. */
export async function buildStonfiSwapMessages(params: {
  senderAddress: string;
  offerAddress: string;
  askAddress: string;
  offerUnits: string;
  slippageTolerance: string;
}): Promise<{ messages: TonConnectMessage[]; minAskUnits: string; askUnits: string }> {
  const fee = getSwapFeeConfig();
  const sim = await simulateStonfiSwap(params);
  const routerInfo = sim.router;
  const dex = dexFactory(routerInfo);
  const client = getTonClient();
  const router = client.open(dex.Router.create(routerInfo.address));
  const referral =
    fee.tonFeeBps > 0 && fee.tonFeeWallet
      ? { referralAddress: fee.tonFeeWallet, referralValue: fee.tonFeeBps }
      : {};

  const offerIsTon = isTonNative(params.offerAddress);
  const askIsTon = isTonNative(params.askAddress);
  const queryId = Date.now();

  type AnyRouter = {
    getSwapTonToJettonTxParams: (p: Record<string, unknown>) => Promise<TxParams>;
    getSwapJettonToTonTxParams: (p: Record<string, unknown>) => Promise<TxParams>;
    getSwapJettonToJettonTxParams: (p: Record<string, unknown>) => Promise<TxParams>;
  };
  type TxParams = {
    to: { toString: () => string };
    value: bigint;
    body?: { toBoc: () => Buffer } | null;
    init?: Parameters<typeof storeStateInit>[0] | null;
  };
  const r = router as unknown as AnyRouter;

  let tx: TxParams;
  if (offerIsTon) {
    const proxyTon = dex.pTON.create(routerInfo.ptonMasterAddress);
    tx = await r.getSwapTonToJettonTxParams({
      userWalletAddress: params.senderAddress,
      proxyTon,
      offerAmount: sim.offerUnits,
      askJettonAddress: sim.askAddress,
      askJettonWalletAddress: sim.askJettonWallet || undefined,
      minAskAmount: sim.minAskUnits,
      queryId,
      ...referral,
    });
  } else if (askIsTon) {
    const proxyTon = dex.pTON.create(routerInfo.ptonMasterAddress);
    tx = await r.getSwapJettonToTonTxParams({
      userWalletAddress: params.senderAddress,
      offerJettonAddress: sim.offerAddress,
      proxyTon,
      offerAmount: sim.offerUnits,
      minAskAmount: sim.minAskUnits,
      queryId,
      ...referral,
    });
  } else {
    tx = await r.getSwapJettonToJettonTxParams({
      userWalletAddress: params.senderAddress,
      offerJettonAddress: sim.offerAddress,
      askJettonAddress: sim.askAddress,
      askJettonWalletAddress: sim.askJettonWallet || undefined,
      offerAmount: sim.offerUnits,
      minAskAmount: sim.minAskUnits,
      queryId,
      ...referral,
    });
  }

  const message: TonConnectMessage = {
    address: tx.to.toString(),
    amount: tx.value.toString(),
    payload: tx.body ? tx.body.toBoc().toString('base64') : undefined,
    stateInit: tx.init ? beginCell().store(storeStateInit(tx.init)).endCell().toBoc().toString('base64') : undefined,
  };
  return { messages: [message], minAskUnits: sim.minAskUnits, askUnits: sim.askUnits };
}
