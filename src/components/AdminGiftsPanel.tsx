/** Admin: Lema Gift. The switch, the limit of people, and every gift, which can be stopped. */
import React, { useEffect, useRef, useState } from 'react';
import { authedPost } from '../firebase';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Num } from '../p2p/ui';
import { showCode } from '../lib/gifts';
import type { MyGift } from './gifts/MyGifts';
import { Amount, shortTime, useConsole, useLoad, usePager } from './admin/ui';

type AdminGift = MyGift & { uid: string; sender: string; accountNo: string | null };
interface Data {
  settings: { enabled: boolean; maxPeople: number };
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
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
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
    setMsg(r.ok ? { ok: true, text: done } : { ok: false, text: r.data.error || 'Failed' });
    if (r.ok) await reload();
    setBusy('');
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;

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
          <div className="flex items-center gap-2 font-bold">Lema Gift {on ? <Badge tone="green">{L('On', 'روشن')}</Badge> : <Badge tone="yellow">{L('Off', 'خاموش')}</Badge>}</div>
          <Btn kind={on ? 'danger' : 'primary'} busy={busy === 'settings'} onClick={() => void run('settings', { enabled: !on }, L('Saved.', 'ذخیره شد.'))}>{on ? L('Turn off', 'خاموش کردن') : L('Turn on', 'روشن کردن')}</Btn>
        </div>
        <p className="text-sm leading-7 text-slate-400">
          {L(
            'While it is off nobody can make or open a gift; money of open gifts still goes back after 24 hours. The tokens, the smallest amount and the daily cap of a sender are the ones of internal transfers.',
            'وقتی خاموش است، هیچ‌کس تحفه نمی‌سازد و باز نمی‌کند؛ پول تحفه‌های باز بعد از ۲۴ ساعت باز هم برمی‌گردد. توکن‌ها، حداقل مبلغ و سقف روزانهٔ فرستنده همان تنظیمات انتقال داخلی است.',
          )}{' '}
          <button type="button" onClick={() => nav?.go('transfers')} className="cursor-pointer text-sky-300 underline">{L('Internal transfers', 'انتقال داخلی')}</button>
        </p>
        <div className="flex items-end gap-2">
          <Field label={L('Most people in one gift (up to 10,000)', 'حداکثر نفر در یک تحفه (تا ۱۰٬۰۰۰)')}>
            <Input value={people} onChange={(e) => setPeople(e.target.value.replace(/\D/g, ''))} inputMode="numeric" dir="ltr" />
          </Field>
          <Btn kind="ghost" disabled={busy !== '' || !people} onClick={() => void run('settings', { maxPeople: Number(people) }, L('Saved.', 'ذخیره شد.'))}>{L('Save', 'ذخیره')}</Btn>
        </div>
        {msg && (msg.ok ? <p className="text-sm text-emerald-300">{msg.text}</p> : <ErrorText>{msg.text}</ErrorText>)}
      </Card>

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
