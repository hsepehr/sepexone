import { useCallback, useEffect, useMemo, useState } from "react";
import { useTonConnectUI } from "@tonconnect/ui-react";
import { useAuthBridge } from "../../context/AuthBridgeContext";
import { authedGet, authedPost } from "../../firebase";

/** TON Connect ton_proof: proves the user owns a wallet so deposits from it are credited and payouts to it are instant. */
export function useTonVerify(
  wallets: Array<{ raw: string }>,
  onVerified: () => void
) {
  const { user, language } = useAuthBridge();
  const fa = language === "fa";
  const [tonConnectUI] = useTonConnectUI();
  const [verifyMsg, setVerifyMsg] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  useEffect(() => {
    return tonConnectUI.onStatusChange(async (wallet) => {
      const item = wallet?.connectItems?.tonProof;
      if (!wallet || !item || !("proof" in item) || !user) return;
      const res = await authedPost<{ address?: string }>(
        "/api/wallet/ton-proof/verify",
        {
          address: wallet.account.address,
          network: wallet.account.chain,
          public_key: wallet.account.publicKey,
          proof: { ...item.proof, state_init: wallet.account.walletStateInit },
        }
      );
      if (res.ok) {
        setVerifyMsg({
          kind: "ok",
          text: fa
            ? `کیف پول ${res.data.address} با امضا تأیید شد.`
            : `Wallet ${res.data.address} verified by signature.`,
        });
        onVerified();
      } else {
        setVerifyMsg({
          kind: "error",
          text: res.data.error || "Wallet verification failed",
        });
      }
    });
  }, [tonConnectUI, user, fa, onVerified]);

  const verifyWallet = useCallback(async () => {
    setVerifyMsg(null);
    try {
      const r = await authedGet<{ payload: string }>(
        "/api/wallet/ton-proof/payload"
      );
      if (!r.ok)
        throw new Error(r.data.error || "Could not start verification");
      tonConnectUI.setConnectRequestParameters({
        state: "ready",
        value: { tonProof: r.data.payload },
      });
      if (tonConnectUI.connected) await tonConnectUI.disconnect(); // a proof is only produced on connect
      await tonConnectUI.openModal();
    } catch (err) {
      setVerifyMsg({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    }
  }, [tonConnectUI]);

  const connectedWallet = tonConnectUI.account?.address || "";
  // TON Connect reports the raw form "0:abcd..."; the API returns the same raw form.
  const connectedIsVerified = useMemo(
    () =>
      !!connectedWallet &&
      wallets.some(
        (w) => w.raw.toLowerCase() === connectedWallet.toLowerCase()
      ),
    [connectedWallet, wallets]
  );

  return {
    tonConnectUI,
    verifyWallet,
    verifyMsg,
    setVerifyMsg,
    connectedWallet,
    connectedIsVerified,
  };
}

export type TonVerify = ReturnType<typeof useTonVerify>;
