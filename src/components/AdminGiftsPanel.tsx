/** Admin: Leema Gift. The switch, the limit of people, and every gift, which can be stopped. */
import React, { useEffect, useRef, useState } from 'react';
import { authedPost } from '../firebase';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Num } from '../p2p/ui';
import { showCode, type GiftToken } from '../lib/gifts';
import { toInput } from '../lib/units';
import type { MyGift } from './gifts/MyGifts';
import { TokenSelect } from './portfolio/TokenSelect';
import { Amount, shortTime, useConsole, useLoad, usePager } from './admin/ui';

type AdminGift = MyGift & { uid: string; sender: string; accountNo: string | null };
interface Data {
  settings: { enabled: boolean; maxPeople: number };
  assets: GiftToken[];
  /** tokens of Sepex that are not in the list yet */
  choices: Array<{ code: string; name: string }>;
  totals: Array<{ asset: string; decimals: number; gifts: number; people: number; given: string; locked: string }>;
  gifts: AdminGift[];
}

export function AdminGiftsPanel({ fa }: { fa: boolean }) {
  const L = (en: string, persian: string) => (fa ? persian : en);
  const nav = useConsole();
  const { data, error, reload } = useLoad<Data>('/api/admin/gifts');
  const [people, setPeople] = useState('');
  const [stopping, setStopping] = useState<AdminGift | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string; at: string } | null>(null);
  const { rows, pager } = usePager(data?.gifts ?? []);
  const filled = useRef(false);
  useEffect(() => {
    if (!data || filled.current) return;
    filled.current = true;
    setPeople(String(data.settings.maxPeople));
  }, [data]);

  const run = async (path: string, body: unknown, done: string) => {
    setBusy(path);
    setMsg(null);
    const r = await authedPost(`/api/admin/gifts/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message } }));
    setMsg({ ok: r.ok, text: r.ok ? done : r.data.error || 'Failed', at: path });
    if (r.ok) await reload();
    setBusy('');
    return r.ok;
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;

  const note = msg && (msg.ok ? <p className="text-sm text-emerald-300">{msg.text}</p> : <ErrorText>{msg.text}</ErrorText>);
  const on = data.settings.enabled;
  const badge = (g: AdminGift) =>
    g.status === 'open' ? <Badge tone="green">{L('Open', 'باز')}</Badge>
      : g.status === 'finished' ? <Badge tone="blue">{L('All taken', 'همه گرفته شد')}</Badge>
        : g.status === 'stopped' ? <Badge tone="red">{L('Stopped', 'متوقف شد')}</Badge>
          : <Badge>{L('Ended', 'تمام شد')}</Badge>;

  return (
    <div className="space-y-5">
      <Card className="space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 font-bold">{L('Leema Gift', 'لیما گیفت')} {on ? <Badge tone="green">{L('On', 'روشن')}</Badge> : <Badge tone="yellow">{L('Off', 'خاموش')}</Badge>}</div>
          <Btn kind={on ? 'danger' : 'primary'} busy={busy === 'settings'} onClick={() => void run('settings', { enabled: !on }, L('Saved.', 'ذخیره شد.'))}>{on ? L('Turn off', 'خاموش کردن') : L('Turn on', 'روشن کردن')}</Btn>
        </div>
        <p className="text-sm leading-7 text-slate-400">
          {L(
            'While it is off nobody can make or open a gift; money of open gifts still goes back when their time is over.',
            'وقتی خاموش است، هیچ‌کس تحفه نمی‌سازد و باز نمی‌کند؛ پول تحفه‌های باز بعد از ختم مدت‌شان باز هم برمی‌گردد.',
          )}
        </p>
        <div className="flex items-end gap-2">
          <Field label={L('Most people in one gift (up to 10,000)', 'حداکثر نفر در یک تحفه (تا ۱۰٬۰۰۰)')}>
            <Input value={people} onChange={(e) => setPeople(e.target.value.replace(/\D/g, ''))} inputMode="numeric" dir="ltr" />
          </Field>
          <Btn kind="ghost" disabled={busy !== '' || !people} onClick={() => void run('settings', { maxPeople: Number(people) }, L('Saved.', 'ذخیره شد.'))}>{L('Save', 'ذخیره')}</Btn>
        </div>
        {msg && !msg.at.startsWith('asset') && note}
      </Card>

      <Tokens
        fa={fa}
        assets={data.assets}
        choices={data.choices}
        busy={busy !== ''}
        note={msg?.at.startsWith('asset') ? note : null}
        onSave={(body) => run('asset', body, L('Saved.', 'ذخیره شد.'))}
        onRemove={(asset) => run('asset/remove', { asset }, L('The token was taken out.', 'توکن برداشته شد.'))}
      />

      {data.totals.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {data.totals.map((t) => (
            <Card key={t.asset} className="space-y-1 p-4 text-sm">
              <div className="font-bold">{t.asset}</div>
              <div className="flex justify-between text-slate-400"><span>{L('Gifts', 'تحفه‌ها')}</span><Num>{t.gifts.toLocaleString('en-US')}</Num></div>
              <div className="flex justify-between text-slate-400"><span>{L('Shares taken', 'سهم‌های گرفته‌شده')}</span><Num>{t.people.toLocaleString('en-US')}</Num></div>
              <div className="flex justify-between text-slate-400"><span>{L('Given', 'پرداخت‌شده')}</span><Amount units={t.given} decimals={t.decimals} className="text-white" /></div>
              <div className="flex justify-between text-slate-400"><span>{L('Locked now', 'قفل فعلی')}</span><Amount units={t.locked} decimals={t.decimals} className="text-white" /></div>
            </Card>
          ))}
        </div>
      )}

      <Card>
        <div className="flex items-center justify-between px-5 py-4">
          <h3 className="font-bold">{L('Latest gifts', 'آخرین تحفه‌ها')}</h3>
          <button type="button" onClick={() => nav?.openTransactions({ kind: 'gift' })} className="cursor-pointer text-xs text-sky-300">{L('Every share taken', 'همهٔ سهم‌های گرفته‌شده')}</button>
        </div>
        {!rows.length && <Empty>{L('No gifts yet', 'هنوز تحفه‌ای نیست')}</Empty>}
        <ul>
          {rows.map((g) => (
            <li key={g.id} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-[#1c2742] px-5 py-3 text-sm">
              <div className="min-w-[180px] flex-1">
                <div className="flex items-center gap-2"><bdi className="break-words font-bold">{g.title}</bdi>{badge(g)}{g.kycOnly && <Badge tone="blue">KYC</Badge>}</div>
                <button type="button" onClick={() => nav?.openAccount({ user: g.uid })} className="cursor-pointer text-xs text-slate-400 hover:text-sky-300"><bdi>{g.sender}</bdi> {g.accountNo && <Num>#{g.accountNo}</Num>}</button>
              </div>
              <div className="text-xs text-slate-400">
                <Num className="block text-sm text-slate-200">{showCode(g.code)}</Num>
                {shortTime(g.createdAt, fa)}
              </div>
              <div className="text-xs text-slate-400">
                <Amount units={g.total} decimals={g.decimals} asset={g.asset} className="block text-sm text-white" />
                {L('taken', 'گرفته‌شده')}: <Num>{g.claimed}/{g.people}</Num>
              </div>
              {g.status === 'open' && <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" onClick={() => setStopping(g)}>{L('Stop', 'توقف')}</Btn>}
            </li>
          ))}
        </ul>
        {pager}
      </Card>

      {stopping && (
        <Modal title={L('Stop this gift?', 'این تحفه متوقف شود؟')} onClose={() => setStopping(null)}>
          <p className="text-sm leading-7 text-slate-300">{L('Nobody can open it any more, and what is left goes back to the sender now. This cannot be undone.', 'دیگر هیچ‌کس آن را باز نمی‌کند و باقیمانده همین حالا به فرستنده برمی‌گردد. این کار برگشت ندارد.')}</p>
          <div className="mt-4 flex justify-end gap-2">
            <Btn kind="ghost" onClick={() => setStopping(null)}>{L('Cancel', 'لغو')}</Btn>
            <Btn kind="danger" onClick={() => { const { id } = stopping; setStopping(null); void run('stop', { id }, L('The gift was stopped.', 'تحفه متوقف شد.')); }}>{L('Stop the gift', 'توقف تحفه')}</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** The tokens senders can choose. Added from what Sepex already has, with limits of their own. */
function Tokens({ fa, assets, choices, busy, note, onSave, onRemove }: {
  fa: boolean;
  assets: GiftToken[];
  choices: Data['choices'];
  busy: boolean;
  note: React.ReactNode;
  onSave: (body: { asset: string; minAmount: string; dailyCap: string }) => Promise<boolean>;
  onRemove: (asset: string) => Promise<boolean>;
}) {
  const L = (en: string, persian: string) => (fa ? persian : en);
  const [asset, setAsset] = useState('');
  const [min, setMin] = useState('');
  const [cap, setCap] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const clear = () => { setAsset(''); setMin(''); setCap(''); setEditing(null); };
  const edit = (t: GiftToken) => {
    setEditing(t.code);
    setMin(t.minAmount === '0' ? '' : toInput(BigInt(t.minAmount), t.decimals));
    setCap(t.dailyCap ? toInput(BigInt(t.dailyCap), t.decimals) : '');
  };
  const code = editing ?? asset;
  const amount = (v: string) => v.replace(/[^\d.]/g, '');

  return (
    <Card>
      <div className="px-5 py-4">
        <h3 className="font-bold">{L('Tokens for gifts', 'توکن‌های تحفه')}</h3>
        <p className="mt-1 text-sm leading-6 text-slate-400">{L('Senders can only choose these tokens. This list is separate from internal transfers.', 'فرستنده فقط از این توکن‌ها انتخاب می‌تواند. این لست از انتقال داخلی جداست.')}</p>
      </div>
      {!assets.length && <p className="border-t border-[#1c2742] px-5 py-4 text-sm text-amber-300">{L('No token yet. Add the first one below; until then nobody can make a gift.', 'هنوز توکنی نیست. اولی را پایین اضافه کنید؛ تا آن وقت کسی تحفه ساخته نمی‌تواند.')}</p>}
      <ul>
        {assets.map((t) => (
          <li key={t.code} className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-[#1c2742] px-5 py-3 text-sm">
            <div className="min-w-[120px] flex-1"><bdi className="font-bold">{t.code}</bdi>{t.name !== t.code && <div className="text-xs text-slate-400"><bdi>{t.name}</bdi></div>}</div>
            <div className="text-xs text-slate-400">{L('Smallest gift', 'کمترین تحفه')}: {t.minAmount === '0' ? L('no limit', 'بدون حد') : <Amount units={t.minAmount} decimals={t.decimals} className="text-white" />}</div>
            <div className="text-xs text-slate-400">{L('Daily limit per sender', 'سقف روزانهٔ هر فرستنده')}: {t.dailyCap === null ? L('no limit', 'بدون حد') : <Amount units={t.dailyCap} decimals={t.decimals} className="text-white" />}</div>
            <div className="flex gap-2">
              <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" disabled={busy} onClick={() => edit(t)}>{L('Edit', 'تغییر')}</Btn>
              <Btn kind="ghost" className="!px-3 !py-1.5 text-xs" disabled={busy} onClick={() => { if (editing === t.code) clear(); void onRemove(t.code); }}>{L('Remove', 'برداشتن')}</Btn>
            </div>
          </li>
        ))}
      </ul>
      <form
        className="grid items-end gap-3 border-t border-[#1c2742] p-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)_auto]"
        onSubmit={async (e) => {
          e.preventDefault();
          if (code && (await onSave({ asset: code, minAmount: min, dailyCap: cap }))) clear();
        }}
      >
        <div>
          <span className="mb-1 block text-xs text-slate-400">{editing ? L('Change limits of', 'تغییر حد برای') : L('Add a token', 'افزودن توکن')}</span>
          {editing ? <div className="rounded-2xl border border-slate-800/80 px-4 py-3 font-bold"><bdi>{editing}</bdi></div> : <TokenSelect label={L('Add a token', 'افزودن توکن')} options={choices} value={asset} onChange={setAsset} />}
        </div>
        <Field label={L('Smallest gift (optional)', 'کمترین تحفه (اختیاری)')}><Input value={min} onChange={(e) => setMin(amount(e.target.value))} inputMode="decimal" dir="ltr" /></Field>
        <Field label={L('Daily limit per sender (optional)', 'سقف روزانهٔ هر فرستنده (اختیاری)')}><Input value={cap} onChange={(e) => setCap(amount(e.target.value))} inputMode="decimal" dir="ltr" /></Field>
        <div className="flex gap-2">
          <Btn type="submit" disabled={busy || !code}>{editing ? L('Save', 'ذخیره') : L('Add', 'افزودن')}</Btn>
          {editing && <Btn type="button" kind="ghost" onClick={clear}>{L('Cancel', 'لغو')}</Btn>}
        </div>
      </form>
      {note && <div className="px-5 pb-5">{note}</div>}
    </Card>
  );
}
