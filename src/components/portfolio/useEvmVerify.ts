import { useCallback, useMemo, useState } from 'react';
import { erc20Abi } from 'viem';
import { useAccount, useConnect, useSendTransaction, useSignMessage, useSwitchChain, useWriteContract } from 'wagmi';
import { useAuthBridge } from '../../context/AuthBridgeContext';
import { authedGet } from '../../firebase';
import { securePost } from '../security/SecondFactor';
import { openEvmWalletModal } from '../../providers/Web3Provider';

export const BSC_CHAIN_ID = 56;

/**
 * BNB Smart Chain wallet for the exchange account: proves ownership with a free signature (personal_sign of a
 * one-time code), so deposits from it are credited and payouts to it are instant; and sends BEP20/BNB deposits.
 */
export function useEvmVerify(wallets: Array<{ raw: string; chain?: string }>, onVerified: () => void) {
  const { language } = useAuthBridge();
  const fa = language === 'fa';
  const { address, chainId } = useAccount();
  const { connectAsync, connectors } = useConnect();
  const { signMessageAsync } = useSignMessage();
  const { switchChainAsync } = useSwitchChain();
  const { sendTransactionAsync } = useSendTransaction();
  const { writeContractAsync } = useWriteContract();
  const [verifyMsg, setVerifyMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [verifying, setVerifying] = useState(false);

  const connectedWallet = (address || '').toLowerCase();
  const connectedIsVerified = useMemo(
    () => !!connectedWallet && wallets.some((w) => w.chain === 'BSC' && w.raw.toLowerCase() === connectedWallet),
    [connectedWallet, wallets]
  );

  const connect = useCallback(async () => {
    if (openEvmWalletModal()) return;
    const injected = connectors.find((c) => c.type === 'injected') || connectors[0];
    if (!injected) throw new Error(fa ? 'کیف پول EVM پیدا نشد (MetaMask، Trust یا Binance Wallet).' : 'No EVM wallet found (MetaMask, Trust or Binance Wallet).');
    await connectAsync({ connector: injected, chainId: BSC_CHAIN_ID });
  }, [connectors, connectAsync, fa]);

  const verifyWallet = useCallback(async () => {
    setVerifyMsg(null);
    try {
      if (!address) {
        await connect();
        return;
      }
      setVerifying(true);
      const p = await authedGet<{ payload: string; message: string }>(`/api/wallet/evm/payload?address=${address}`);
      if (!p.ok) throw new Error(p.data.error || 'Could not start verification');
      const signature = await signMessageAsync({ message: p.data.message });
      const r = await securePost<{ address?: string }>('/api/wallet/evm/verify', { address, payload: p.data.payload, signature });
      if (!r.ok) throw new Error(r.data.error || 'Wallet verification failed');
      setVerifyMsg({
        kind: 'ok',
        text: fa ? `کیف پول ${r.data.address} با امضا تأیید شد.` : `Wallet ${r.data.address} verified by signature.`,
      });
      onVerified();
    } catch (err) {
      setVerifyMsg({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setVerifying(false);
    }
  }, [address, connect, signMessageAsync, onVerified, fa]);

  /** Sends a deposit on BSC from the connected wallet; returns the tx hash. `amount` is in on-chain units. */
  const sendDeposit = useCallback(
    async (to: string, contract: string | null, amount: bigint): Promise<string> => {
      if (chainId !== BSC_CHAIN_ID) await switchChainAsync({ chainId: BSC_CHAIN_ID });
      if (!contract) return sendTransactionAsync({ to: to as `0x${string}`, value: amount, chainId: BSC_CHAIN_ID });
      return writeContractAsync({
        address: contract as `0x${string}`,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [to as `0x${string}`, amount],
        chainId: BSC_CHAIN_ID,
      });
    },
    [chainId, switchChainAsync, sendTransactionAsync, writeContractAsync]
  );

  return { connect, verifyWallet, verifying, verifyMsg, setVerifyMsg, connectedWallet, connectedIsVerified, sendDeposit };
}

export type EvmVerify = ReturnType<typeof useEvmVerify>;
