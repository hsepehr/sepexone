import React, { useEffect, useMemo, useState } from "react";
import { ArrowUpFromLine, ShieldCheck } from "lucide-react";
import { useAuthBridge } from "../../context/AuthBridgeContext";
import { authedPost } from "../../firebase";
import { formatUnits, parseUnits, toInput } from "../../lib/units";
import { Notice, PrimaryButton, Sheet } from "./Sheet";
import { AmountBox, AssetChips, DetailRows } from "./AssetChips";
import { fmtUsd, shortAddr, useAssetMeta } from "./assetMeta";
import type { ExchangeFunds, Withdrawal } from "./useExchangeFunds";

export function WithdrawSheet({
  open,
  onClose,
  funds,
  initialAsset,
}: {
  open: boolean;
  onClose: () => void;
  funds: ExchangeFunds;
  initialAsset?: string;
}) {
  const { language } = useAuthBridge();
  const fa = language === "fa";
  const L = (f: string, e: string) => (fa ? f : e);
  const meta = useAssetMeta();
  const { wdAssets, wallets, available } = funds;
  const [asset, setAsset] = useState("GRAM");
  const [amount, setAmount] = useState("");
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null
  );

  useEffect(() => {
    if (open && initialAsset && wdAssets.some((a) => a.code === initialAsset))
      setAsset(initialAsset);
    if (!open) setMsg(null);
  }, [open, initialAsset, wdAssets]);
  useEffect(() => {
    if (wdAssets.length && !wdAssets.some((a) => a.code === asset))
      setAsset(wdAssets[0].code);
  }, [wdAssets, asset]);
  useEffect(() => {
    if (!address && wallets[0]) setAddress(wallets[0].address);
  }, [wallets, address]);

  const info = wdAssets.find((a) => a.code === asset);
  const dec = info?.decimals ?? 9;
  const bal = available[asset] || 0n;
  const units = parseUnits(amount || "0", dec);
  const fee = BigInt(info?.fee || "0");
  const net = units !== null && units > fee ? units - fee : 0n;
  const isVerified = useMemo(
    () => wallets.some((w) => w.address === address.trim()),
    [wallets, address]
  );
  const tooLow =
    units !== null && units > 0n && info?.min && units < BigInt(info.min);
  const tooHigh = units !== null && units > bal;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg(null);
    setBusy(true);
    try {
      const r = await authedPost<{ withdrawal?: Withdrawal }>(
        "/api/withdrawals",
        {
          asset,
          amount: amount.replace(/,/g, ""),
          toAddress: address.trim(),
        }
      );
      if (!r.ok || !r.data.withdrawal)
        throw new Error(r.data.error || "Withdrawal failed");
      setMsg({
        kind: "ok",
        text:
          r.data.withdrawal.status === "pending_delay"
            ? L(
                "درخواست ثبت شد. چون آدرس مقصد با امضا تأیید نشده، پرداخت بعد از ۲۴ ساعت انجام می‌شود.",
                "Request saved. The destination is not a verified wallet, so it is paid after a 24-hour delay."
              )
            : L(
                "درخواست ثبت شد و در صف پرداخت است.",
                "Request saved and queued for payout."
              ),
      });
      setAmount("");
      void funds.load();
    } catch (err) {
      setMsg({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const usd = units
    ? meta.price(asset) * Number(formatUnits(units, dec).replace(/,/g, ""))
    : 0;

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={L("برداشت", "Withdraw")}
      subtitle={L(
        "ارسال از حساب صرافی به کیف پول TON",
        "Send from your exchange account to a TON wallet"
      )}
      icon={<ArrowUpFromLine className="w-5 h-5 text-sky-400" />}
    >
      {wdAssets.length === 0 ? (
        <div className="py-10 text-center text-sm text-slate-500">
          {L("برداشت فعلاً فعال نیست.", "Withdrawals are not enabled yet.")}
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          {msg && <Notice kind={msg.kind}>{msg.text}</Notice>}
          <div className="space-y-2">
            <div className="text-xs text-slate-400">{L("دارایی", "Asset")}</div>
            <AssetChips
              codes={wdAssets.map((a) => a.code)}
              value={asset}
              onChange={setAsset}
              hint={(c) => {
                const b = available[c];
                const d = wdAssets.find((a) => a.code === c)?.decimals ?? 9;
                return b && b > 0n ? formatUnits(b, d, 2) : undefined;
              }}
            />
          </div>

          <AmountBox
            label={L("مقدار (با کارمزد)", "Amount (incl. fee)")}
            value={amount}
            onChange={setAmount}
            symbol={asset}
            balanceLabel={`${L("موجودی", "Bal")} ${formatUnits(bal, dec, 6)}`}
            onMax={() => setAmount(toInput(bal, dec))}
            usd={usd > 0 ? `≈ ${fmtUsd(usd)}` : undefined}
          />

          <div className="p-4 bg-[#0B0F19] rounded-[22px] border border-slate-800/80 focus-within:border-slate-600 space-y-2.5">
            <div className="text-xs text-slate-400">
              {L("آدرس مقصد (TON)", "Destination (TON)")}
            </div>
            <input
              value={address}
              onChange={(e) => setAddress(e.target.value)}
              required
              dir="ltr"
              placeholder="UQ… / EQ…"
              className="w-full bg-transparent text-sm text-white placeholder:text-slate-600 focus:outline-none font-mono-num"
            />
            {wallets.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {wallets.map((w) => (
                  <button
                    key={w.raw}
                    type="button"
                    onClick={() => setAddress(w.address)}
                    className={`flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-mono-num border cursor-pointer ${
                      address === w.address
                        ? "border-emerald-500/60 bg-emerald-500/10 text-white"
                        : "border-slate-800 text-slate-300 hover:border-slate-600"
                    }`}
                    dir="ltr"
                  >
                    <ShieldCheck className="w-3 h-3 text-emerald-400" />
                    {shortAddr(w.address)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <DetailRows
            rows={[
              [
                L("کارمزد شبکه", "Network fee"),
                <span className="font-mono-num" dir="ltr">
                  {formatUnits(fee, dec, 6)} {asset}
                </span>,
              ],
              [
                L("دریافتی شما", "You receive"),
                <span className="font-mono-num font-semibold" dir="ltr">
                  {formatUnits(net, dec, 6)} {asset}
                </span>,
              ],
              [
                L("زمان پرداخت", "Arrival"),
                address.trim() ? (
                  isVerified ? (
                    <span className="text-emerald-300">
                      {L("فوری", "Instant")}
                    </span>
                  ) : (
                    <span className="text-amber-300">
                      {L(
                        "۲۴ ساعت (آدرس تأییدنشده)",
                        "24h (unverified address)"
                      )}
                    </span>
                  )
                ) : (
                  "—"
                ),
              ],
            ]}
          />

          {tooLow && info?.min && (
            <Notice kind="warn">
              {L("حداقل برداشت: ", "Minimum: ")}
              {formatUnits(info.min, dec, 6)} {asset}
            </Notice>
          )}

          <PrimaryButton
            tone="sky"
            disabled={
              busy ||
              !amount ||
              units === null ||
              units <= 0n ||
              tooHigh ||
              !!tooLow ||
              !address.trim()
            }
          >
            {busy
              ? L("در حال ثبت…", "Submitting…")
              : tooHigh
              ? L("موجودی کافی نیست", "Insufficient balance")
              : L("برداشت", "Withdraw")}
          </PrimaryButton>
        </form>
      )}
    </Sheet>
  );
}
