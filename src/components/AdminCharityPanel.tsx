/**
 * Admin: Charity. The switch, the funds, donations, payouts with their reports and pictures, the tokens people can give, and
 * the log of what was edited or deleted. Everything can be edited and deleted here; a deleted amount moves back with its record.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { ImagePlus, X } from 'lucide-react';
import { authedGet, authedPost } from '../firebase';
import { LANGUAGES, type Language } from '../i18n';
import { photoUrl, usdText, words, type CharityToken, type Fund, type FundKind, type Report, type Words } from '../lib/charity';
import { newId } from '../lib/gifts';
import { formatUnits, toInput } from '../lib/units';
import { compressImage } from '../p2p/lib';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Num, Select, TextArea } from '../p2p/ui';
import { TokenSelect } from './portfolio/TokenSelect';
import { securePost } from './security/SecondFactor';
import { Amount, shortTime, useLoad, usePager } from './admin/ui';

interface Payout {
  id: string;
  fund: string;
  asset: string;
  decimals: number;
  amount: string;
  returned: string;
  returns: Array<{ id: string; amount: string }>;
  purpose: Words;
  place: string;
  toAccount: string | null;
  mine: boolean;
  reports: Report[];
  at: string;
}
interface Donation {
  id: string;
  fund: string;
  asset: string;
  decimals: number;
  amount: string;
  /** null = anonymous for the public */
  name: string | null;
  account: string | null;
  at: string;
}
interface LogEntry {
  id: string;
  admin: string | null;
  action: 'edit' | 'delete';
  what: 'fund' | 'donation' | 'payout' | 'return' | 'report' | 'photo';
  ref: string;
  was: Words;
  asset: string | null;
  decimals: number | null;
  amount: string | null;
  at: string;
}
/** What the delete dialog is about; `path` is the server's. */
interface Deleting {
  path: 'fund' | 'donation' | 'payout' | 'return' | 'report';
  id: string;
  title: string;
  /** what happens, money first */
  text: string;
}
interface Data {
  enabled: boolean;
  assets: CharityToken[];
  choices: Array<{ code: string; name: string }>;
  funds: Fund[];
  myAccount: string;
  payouts: Payout[];
  log: LogEntry[];
}
type Lf = (en: string, fa: string) => string;
type Answer = { ok: boolean; error: string; id?: string };
type Run = (path: string, body: Record<string, unknown>, secure?: boolean) => Promise<Answer>;

const kinds = (L: Lf): Array<[FundKind, string]> => [
  ['food', L('Food', 'غذا')], ['education', L('Education', 'تعلیم و تربیه')], ['health', L('Health', 'صحت')], ['emergency', L('Emergency', 'حالت اضطراری')], ['general', L('General', 'عمومی')],
];
const small = '!px-3 !py-1.5 text-xs';
const amountOnly = (v: string) => v.replace(/[^\d.]/g, '');

export function AdminCharityPanel({ fa }: { fa: boolean }) {
  const L: Lf = (en, persian) => (fa ? persian : en);
  const { data, error, reload } = useLoad<Data>('/api/admin/charity');
  const [open, setOpen] = useState<
    | { what: 'fund'; fund?: Fund } | { what: 'pay'; fund: Fund } | { what: 'payout' | 'return'; payout: Payout } | { what: 'report'; payout: Payout; report?: Report }
    | { what: 'donation'; donation: Donation } | { what: 'delete'; it: Deleting } | null
  >(null);
  /** goes up with every change, so the donations load again */
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const { rows, pager } = usePager(data?.payouts ?? []);

  const reasons: Record<string, string> = {
    english: L('Write the text in English too.', 'متن را به انگلیسی هم بنویسید.'),
    paid_out: L('This money was already paid out of the fund. Delete that payout first, then this one.', 'پول این کمک از صندوق پرداخت شده است. اول آن پرداخت را حذف کنید، بعد این را.'),
    own_balance: L('Your Sepex balance is not enough to put this money back into the fund.', 'موجودی شما در Sepex برای برگرداندن این پول به صندوق کافی نیست.'),
    fund_used: L('This fund still has donations. Delete its payouts and donations first, or close the fund.', 'این صندوق هنوز کمک دارد. اول پرداخت‌ها و کمک‌های آن را حذف کنید، یا صندوق را ببندید.'),
  };
  const run: Run = async (path, body, secure) => {
    const r = await (secure ? securePost : authedPost)<{ error?: string; reason?: string; id?: string }>(`/api/admin/charity/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message, reason: undefined, id: undefined } }));
    if (r.ok) {
      await reload();
      setVersion((v) => v + 1);
    }
    return { ok: r.ok, error: r.ok ? '' : reasons[r.data.reason ?? ''] || r.data.error || L('Failed', 'انجام نشد'), id: r.data.id };
  };
  /** for the buttons of the page itself; forms show their own errors */
  const quick = async (path: string, body: Record<string, unknown>) => {
    setBusy(true);
    setProblem((await run(path, body)).error);
    setBusy(false);
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{error || L('Loading…', 'در حال بارگذاری…')}</Card>;
  const close = () => setOpen(null);
  const say = (w: Words) => words(w, fa ? 'fa' : 'en');
  const titleOf = (id: string) => { const f = data.funds.find((x) => x.id === id); return f ? say(f.title) : ''; };
  const sum = (units: string | bigint, x: { decimals: number; asset: string }) => `${formatUnits(units, x.decimals)} ${x.asset}`;
  const remove = (it: Deleting) => setOpen({ what: 'delete', it });

  return (
    <div className="space-y-5">
      <Card className="space-y-3 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2 font-bold">{L('Charity', 'خیریه')} {data.enabled ? <Badge tone="green">{L('On', 'روشن')}</Badge> : <Badge tone="yellow">{L('Off', 'خاموش')}</Badge>}</div>
          <Btn kind={data.enabled ? 'danger' : 'primary'} disabled={busy} onClick={() => void quick('settings', { enabled: !data.enabled })}>{data.enabled ? L('Turn off', 'خاموش کردن') : L('Turn on', 'روشن کردن')}</Btn>
        </div>
        <p className="text-sm leading-7 text-slate-400">{L('While it is off nobody can donate. The public page and all records stay visible, and you can still pay out.', 'وقتی خاموش است، کسی کمک نمی‌تواند. صفحهٔ عمومی و تمام ثبت‌ها دیده می‌شود و شما باز هم پرداخت می‌توانید.')}</p>
        {problem && <ErrorText>{problem}</ErrorText>}
      </Card>

      <Card>
        <div className="flex items-center justify-between gap-3 px-5 py-4">
          <h3 className="font-bold">{L('Funds', 'صندوق‌ها')}</h3>
          <Btn kind="ghost" onClick={() => setOpen({ what: 'fund' })}>{L('New fund', 'صندوق نو')}</Btn>
        </div>
        {!data.funds.length && <Empty>{L('No funds yet', 'هنوز صندوقی نیست')}</Empty>}
        <ul>
          {data.funds.map((f) => (
            <li key={f.id} className="space-y-2 border-t border-[#1c2742] px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <bdi className="font-bold">{say(f.title)}</bdi>
                {f.status === 'open' ? <Badge tone="green">{L('Open', 'باز')}</Badge> : f.status === 'closed' ? <Badge>{L('Closed', 'بسته')}</Badge> : <Badge tone="yellow">{L('Draft, only admins see it', 'پیش‌نویس، فقط ادمین می‌بیند')}</Badge>}
                {f.zakat && <Badge tone="blue">{L('Zakat', 'زکات')}</Badge>}
                {!f.matches && <Badge tone="red">{L('Sums differ, check the ledger', 'جمع‌ها برابر نیست، دفتر را ببینید')}</Badge>}
              </div>
              <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-400">
                <span>{L('Raised', 'جمع شده')}: <Num className="text-white">{usdText(f.raisedUsd)}</Num></span>
                <span>{L('Paid out', 'پرداخت شده')}: <Num className="text-white">{usdText(f.paidUsd)}</Num></span>
                <span>{L('Donors', 'کمک‌کننده')}: <Num className="text-white">{f.donors}</Num></span>
                <span>{L('In the fund', 'در صندوق')}: {f.assets.length ? f.assets.map((a) => <Amount key={a.asset} units={a.left} decimals={a.decimals} asset={a.asset} className="me-2 text-white" />) : '0'}</span>
              </div>
              <div className="flex flex-wrap gap-2">
                <Btn className={small} disabled={busy || !f.assets.some((a) => a.left !== '0')} onClick={() => setOpen({ what: 'pay', fund: f })}>{L('Pay out', 'پرداخت از صندوق')}</Btn>
                <Btn kind="ghost" className={small} onClick={() => setOpen({ what: 'fund', fund: f })}>{L('Edit', 'تغییر')}</Btn>
                <Btn kind="ghost" className={small} disabled={busy} onClick={() => void quick('fund/status', { id: f.id, status: f.status === 'open' ? 'closed' : 'open' })}>
                  {f.status === 'open' ? L('Stop donations', 'بستن کمک') : L('Open for donations', 'باز کردن برای کمک')}
                </Btn>
                {f.status !== 'draft' && !f.donations && <Btn kind="ghost" className={small} disabled={busy} onClick={() => void quick('fund/status', { id: f.id, status: 'draft' })}>{L('Hide from the public', 'پنهان از مردم')}</Btn>}
                <DeleteBtn L={L} onClick={() => remove({ path: 'fund', id: f.id, title: say(f.title), text: L('A fund can be deleted when it has no donations left in it. Its page text goes away for everyone.', 'صندوق وقتی حذف می‌شود که دیگر کمکی در آن نباشد. متن آن از صفحهٔ همه برداشته می‌شود.') })} />
              </div>
            </li>
          ))}
        </ul>
      </Card>

      <Donations L={L} fa={fa} version={version} titleOf={titleOf} onEdit={(donation) => setOpen({ what: 'donation', donation })} onDelete={remove} />

      <Card>
        <h3 className="px-5 py-4 font-bold">{L('Payouts and reports', 'پرداخت‌ها و گزارش‌ها')}</h3>
        {!rows.length && <Empty>{L('No payouts yet', 'هنوز پرداختی نیست')}</Empty>}
        <ul>
          {rows.map((p) => (
            <li key={p.id} className="space-y-2 border-t border-[#1c2742] px-5 py-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <bdi className="min-w-0 break-words font-bold">{say(p.purpose)}</bdi>
                <Amount units={p.amount} decimals={p.decimals} asset={p.asset} className="font-bold text-white" />
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400">
                <bdi>{titleOf(p.fund)}</bdi><bdi>{p.place}</bdi><span>{shortTime(p.at, fa)}</span>
                <span>{L('To account', 'به حساب')} <Num>#{p.toAccount}</Num></span>
                {!p.reports.length && <span className="text-amber-300">{L('No report yet: everyone sees "waiting for the report"', 'هنوز گزارش ندارد: همه «در انتظار گزارش» می‌بینند')}</span>}
              </div>
              {p.returns.map((b) => (
                <div key={b.id} className="flex flex-wrap items-center gap-3 text-xs text-slate-400">
                  <span>{L('Came back', 'برگشته')}: <Amount units={b.amount} decimals={p.decimals} asset={p.asset} className="text-white" /></span>
                  <button type="button" className="cursor-pointer text-rose-300 hover:text-rose-200" onClick={() => remove({ path: 'return', id: b.id, title: sum(b.amount, p), text: L('{0} leaves the fund again and goes back to the account that had returned it.', '{0} دوباره از صندوق می‌رود و به حسابی برمی‌گردد که آن را پس داده بود.').replace('{0}', sum(b.amount, p)) })}>{L('Delete', 'حذف')}</button>
                </div>
              ))}
              {p.reports.map((r) => (
                <div key={r.id} className="space-y-2 rounded-xl border border-[#1c2742] p-3">
                  <p dir="auto" className="whitespace-pre-line break-words text-slate-300">{say(r.text)}</p>
                  {(r.families || r.people) && <p className="text-xs text-slate-400">{[r.families && `${r.families} ${L('families', 'فامیل')}`, r.people && `${r.people} ${L('people', 'نفر')}`].filter(Boolean).join(' · ')}</p>}
                  <Pictures report={r} L={L} run={run} />
                  <div className="flex flex-wrap gap-2">
                    <Btn kind="ghost" className={small} onClick={() => setOpen({ what: 'report', payout: p, report: r })}>{L('Edit report', 'تغییر گزارش')}</Btn>
                    <DeleteBtn L={L} label={L('Delete report', 'حذف گزارش')} onClick={() => remove({ path: 'report', id: r.id, title: L('Report', 'گزارش'), text: L('The report disappears for everyone, and its pictures are deleted for good.', 'گزارش از صفحهٔ همه برداشته می‌شود و عکس‌های آن برای همیشه پاک می‌شود.') })} />
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap gap-2">
                <Btn kind="ghost" className={small} onClick={() => setOpen({ what: 'report', payout: p })}>{L('Add a report', 'افزودن گزارش')}</Btn>
                {p.mine && BigInt(p.returned) < BigInt(p.amount) && <Btn kind="ghost" className={small} onClick={() => setOpen({ what: 'return', payout: p })}>{L('Return unspent money', 'برگشت پول مصرف‌نشده')}</Btn>}
                <Btn kind="ghost" className={small} onClick={() => setOpen({ what: 'payout', payout: p })}>{L('Edit payout', 'تغییر پرداخت')}</Btn>
                <DeleteBtn
                  L={L} label={L('Delete payout', 'حذف پرداخت')}
                  onClick={() => {
                    const rest = BigInt(p.amount) - BigInt(p.returned);
                    remove({
                      path: 'payout', id: p.id, title: say(p.purpose),
                      text: [
                        rest > 0n && L('{0} is taken from your own Sepex balance and goes back into the fund.', '{0} از موجودی خود شما در Sepex کم می‌شود و به صندوق برمی‌گردد.').replace('{0}', sum(rest, p)),
                        L('The payout disappears for everyone, with its reports and pictures.', 'این پرداخت با گزارش‌ها و عکس‌هایش از صفحهٔ همه برداشته می‌شود.'),
                      ].filter(Boolean).join(' '),
                    });
                  }}
                />
              </div>
            </li>
          ))}
        </ul>
        {pager}
      </Card>

      <Tokens L={L} data={data} run={run} />
      <Log L={L} fa={fa} log={data.log} />

      {open?.what === 'fund' && <FundForm L={L} fund={open.fund} run={run} onClose={close} />}
      {open?.what === 'pay' && <PayForm L={L} fund={open.fund} myAccount={data.myAccount} run={run} onClose={close} />}
      {open?.what === 'report' && <ReportForm L={L} payout={open.payout} report={open.report} run={run} onClose={close} />}
      {open?.what === 'return' && <ReturnForm L={L} payout={open.payout} run={run} onClose={close} />}
      {open?.what === 'payout' && <PayoutForm L={L} payout={open.payout} run={run} onClose={close} />}
      {open?.what === 'donation' && <DonationForm L={L} donation={open.donation} run={run} onClose={close} />}
      {open?.what === 'delete' && <DeleteForm L={L} it={open.it} run={run} onClose={close} />}
    </div>
  );
}

function DeleteBtn({ L, label, onClick }: { L: Lf; label?: string; onClick: () => void }) {
  return <button type="button" onClick={onClick} className="cursor-pointer rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-bold text-rose-300 hover:bg-rose-500/20">{label ?? L('Delete', 'حذف')}</button>;
}

/** Everything people gave, also what is anonymous on the public page, with the account it came from. */
function Donations({ L, fa, version, titleOf, onEdit, onDelete }: { L: Lf; fa: boolean; version: number; titleOf: (id: string) => string; onEdit: (d: Donation) => void; onDelete: (it: Deleting) => void }) {
  const [typed, setTyped] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState<{ donations: Donation[]; next: string | null } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async (before = '') => {
    const r = await authedGet<{ donations: Donation[]; next: string | null; error?: string }>(`/api/admin/charity/donations?${new URLSearchParams({ q, before })}`)
      .catch((e: Error) => ({ ok: false, data: { donations: [], next: null, error: e.message } }));
    setError(r.ok ? '' : r.data.error || 'Error');
    if (r.ok) setPage((old) => ({ donations: before && old ? [...old.donations, ...r.data.donations] : r.data.donations, next: r.data.next }));
  }, [q]);
  useEffect(() => void load(), [load, version]);
  return (
    <Card>
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
        <h3 className="font-bold">{L('Donations', 'کمک‌ها')}</h3>
        <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); setQ(typed.trim()); }}>
          <Input dir="ltr" className="w-48" value={typed} onChange={(e) => { setTyped(e.target.value); if (!e.target.value) setQ(''); }} placeholder={L('Donation or account no.', 'شمارهٔ کمک یا حساب')} aria-label={L('Donation or account no.', 'شمارهٔ کمک یا حساب')} />
          <Btn type="submit" kind="ghost" className={small}>{L('Search', 'جستجو')}</Btn>
        </form>
      </div>
      {error && <div className="px-5 pb-4"><ErrorText>{error}</ErrorText></div>}
      {page && !page.donations.length && <Empty>{q ? L('Nothing found', 'چیزی پیدا نشد') : L('No donations yet', 'هنوز کمکی نیست')}</Empty>}
      <ul>
        {page?.donations.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t border-[#1c2742] px-5 py-3 text-sm">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2"><Amount units={d.amount} decimals={d.decimals} asset={d.asset} className="font-bold text-white" /><bdi className="break-words">{d.name ?? L('Anonymous', 'بی‌نام')}</bdi></div>
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-400"><bdi>{titleOf(d.fund)}</bdi><span>{shortTime(d.at, fa)}</span>{d.account && <span>{L('From account', 'از حساب')} <Num>#{d.account}</Num></span>}<Num>{d.id}</Num></div>
            </div>
            <div className="flex gap-2">
              {d.name !== null && <Btn kind="ghost" className={small} onClick={() => onEdit(d)}>{L('Edit name', 'تغییر نام')}</Btn>}
              <DeleteBtn
                L={L}
                onClick={() => {
                  const amount = `${formatUnits(d.amount, d.decimals)} ${d.asset}`;
                  onDelete({ path: 'donation', id: d.id, title: `${amount}, ${d.name ?? L('Anonymous', 'بی‌نام')}`, text: L('{0} goes from the fund back to the giver, and the donation disappears from the public page. If the money was already paid out, delete that payout first.', '{0} از صندوق به خود کمک‌کننده برمی‌گردد و این کمک از صفحهٔ مردم برداشته می‌شود. اگر پول آن پرداخت شده باشد، اول همان پرداخت را حذف کنید.').replace('{0}', amount) });
                }}
              />
            </div>
          </li>
        ))}
      </ul>
      {page?.next && <div className="border-t border-[#1c2742] p-3 text-center"><Btn kind="ghost" className={small} onClick={() => void load(page.next!)}>{L('Show more', 'بیشتر')}</Btn></div>}
    </Card>
  );
}

function Log({ L, fa, log }: { L: Lf; fa: boolean; log: LogEntry[] }) {
  const { rows, pager } = usePager(log);
  const names = { fund: L('Fund', 'صندوق'), donation: L('Donation', 'کمک'), payout: L('Payout', 'پرداخت'), return: L('Returned money', 'پول برگشته'), report: L('Report', 'گزارش'), photo: L('Picture', 'عکس') };
  return (
    <Card>
      <div className="px-5 py-4">
        <h3 className="font-bold">{L('What admins edited and deleted', 'تغییر و حذف توسط ادمین‌ها')}</h3>
        <p className="mt-1 text-xs text-slate-500">{L('Only admins see this list.', 'این لست را فقط ادمین‌ها می‌بینند.')}</p>
      </div>
      {!rows.length && <Empty>{L('Nothing yet', 'هنوز چیزی نیست')}</Empty>}
      <ul>
        {rows.map((x) => (
          <li key={x.id} className="space-y-1 border-t border-[#1c2742] px-5 py-3 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={x.action === 'delete' ? 'red' : 'blue'}>{x.action === 'delete' ? L('Deleted', 'حذف شد') : L('Edited', 'تغییر کرد')}</Badge>
              <span className="font-bold">{names[x.what]}</span>
              {x.amount && x.amount !== '0' && <Amount units={x.amount} decimals={x.decimals ?? 0} asset={x.asset ?? ''} />}
            </div>
            {words(x.was, fa ? 'fa' : 'en') && <p dir="auto" className="line-clamp-2 break-words text-slate-300">{x.action === 'edit' && <span className="text-slate-500">{L('Before:', 'قبلاً:')} </span>}{words(x.was, fa ? 'fa' : 'en')}</p>}
            <div className="flex flex-wrap gap-x-4 text-xs text-slate-400"><span>{shortTime(x.at, fa)}</span>{x.admin && <span>{L('Admin', 'ادمین')} <Num>#{x.admin}</Num></span>}{x.what !== 'photo' && <Num>{x.ref}</Num>}</div>
          </li>
        ))}
      </ul>
      {pager}
    </Card>
  );
}

/** A dialog with a form: shows the error, closes when it worked. */
function FormModal({ L, title, save, onSave, onClose, disabled, danger, children }: { L: Lf; title: string; save: string; onSave: () => Promise<Answer>; onClose: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <Modal title={title} onClose={onClose}>
      <form
        className="space-y-4"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          const r = await onSave();
          setBusy(false);
          if (r.ok) onClose();
          else setError(r.error);
        }}
      >
        {children}
        {error && <ErrorText>{error}</ErrorText>}
        <div className="flex justify-end gap-2">
          <Btn type="button" kind="ghost" disabled={busy} onClick={onClose}>{L('Cancel', 'لغو')}</Btn>
          <Btn type="submit" kind={danger ? 'danger' : 'primary'} busy={busy} disabled={disabled}>{save}</Btn>
        </div>
      </form>
    </Modal>
  );
}
interface FormProps {
  L: Lf;
  run: Run;
  onClose: () => void;
}

interface TextField<K extends string> {
  key: K;
  label: string;
  max: number;
  long?: boolean;
  placeholder?: string;
}
/** The same texts in several languages: English always, any other one after it is picked from the list. */
function LanguageFields<K extends string>({ L, fields, value, onChange }: { L: Lf; fields: Array<TextField<K>>; value: Record<K, Words>; onChange: (v: Record<K, Words>) => void }) {
  const [picked, setPicked] = useState<Language[]>(() => LANGUAGES.map((l) => l.code).filter((c) => c !== 'en' && fields.some((f) => value[f.key][c])));
  const set = (key: K, lang: Language, text: string) => onChange({ ...value, [key]: { ...value[key], [lang]: text } });
  const drop = (lang: Language) => {
    setPicked((old) => old.filter((c) => c !== lang));
    const next = { ...value };
    for (const k of Object.keys(value) as K[]) next[k] = { ...value[k], [lang]: undefined };
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {(['en', ...picked] as Language[]).map((code) => {
        const lang = LANGUAGES.find((l) => l.code === code)!;
        return (
          <fieldset key={code} className="space-y-3 rounded-xl border border-[#1c2742] p-3">
            <legend className="px-1 text-sm font-bold">{lang.name}</legend>
            {fields.map((f) => {
              const props = {
                dir: lang.rtl ? 'rtl' : 'ltr', lang: code, maxLength: f.max, value: value[f.key][code] ?? '', placeholder: code === 'en' ? f.placeholder : undefined,
                onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => set(f.key, code, e.target.value),
              };
              return <Field key={f.key} label={`${f.label} (${lang.name})`}>{f.long ? <TextArea {...props} /> : <Input {...props} />}</Field>;
            })}
            {code !== 'en' && <button type="button" onClick={() => drop(code)} className="cursor-pointer text-xs text-rose-300 hover:text-rose-200">{L('Remove this language', 'برداشتن این زبان')}</button>}
          </fieldset>
        );
      })}
      <Field label={L('Add another language (optional)', 'افزودن زبان دیگر (اختیاری)')} hint={L('Readers of a language you did not write see the English text.', 'کسی که زبانش نوشته نشده باشد، متن انگلیسی را می‌بیند.')}>
        <Select value="" onChange={(e) => setPicked((old) => [...old, e.target.value as Language])}>
          <option value="">{L('Choose a language', 'انتخاب زبان')}</option>
          {LANGUAGES.filter((l) => l.code !== 'en' && !picked.includes(l.code)).map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
        </Select>
      </Field>
    </div>
  );
}

function FundForm({ L, fund: f, run, onClose }: FormProps & { fund?: Fund }) {
  const [v, setV] = useState({
    kind: f?.kind ?? 'food', zakat: f?.zakat ?? false, goalUsd: f?.goalUsd ? String(f.goalUsd) : '', unitUsd: f?.unitUsd ? String(f.unitUsd) : '',
  });
  const [text, setText] = useState({ title: f?.title ?? {}, about: f?.about ?? {}, unit: f?.unit ?? {} });
  const fixed = Boolean(f?.donations);
  return (
    <FormModal L={L} title={f ? L('Edit fund', 'تغییر صندوق') : L('New fund', 'صندوق نو')} save={L('Save', 'ذخیره')} onClose={onClose} onSave={() => run('fund', { ...v, ...text, id: f?.id })} disabled={!text.title.en?.trim()}>
      <Field label={L('For what', 'برای چه')} hint={fixed ? L('People already gave to it, so the purpose is fixed.', 'مردم به آن کمک کرده‌اند، پس هدف آن عوض نمی‌شود.') : undefined}>
        <Select value={v.kind} onChange={(e) => setV((o) => ({ ...o, kind: e.target.value as FundKind }))} disabled={fixed}>{kinds(L).map(([k, name]) => <option key={k} value={k}>{name}</option>)}</Select>
      </Field>
      <label className="flex items-start gap-3 text-sm">
        <input type="checkbox" checked={v.zakat} disabled={fixed} onChange={(e) => setV((o) => ({ ...o, zakat: e.target.checked }))} className="mt-0.5 h-5 w-5 accent-emerald-500 [color-scheme:dark]" />
        <span>{L('Zakat only', 'فقط زکات')}<span className="block text-xs leading-5 text-slate-500">{L('Zakat may only go to certain people, so keep it in a fund of its own.', 'زکات فقط به کسان معین می‌رسد، پس صندوق جدا داشته باشد.')}</span></span>
      </label>
      <Field label={L('Goal in USD (optional)', 'هدف به دالر (اختیاری)')}><Input dir="ltr" inputMode="decimal" value={v.goalUsd} onChange={(e) => setV((o) => ({ ...o, goalUsd: amountOnly(e.target.value) }))} /></Field>
      <Field label={L('Cost of one package in USD (optional)', 'مصرف یک بسته به دالر (اختیاری)')} hint={L('Givers then see how many packages their money buys.', 'کمک‌کننده می‌بیند با پولش چند بسته خریده می‌شود.')}>
        <Input dir="ltr" inputMode="decimal" value={v.unitUsd} onChange={(e) => setV((o) => ({ ...o, unitUsd: amountOnly(e.target.value) }))} />
      </Field>
      <LanguageFields
        L={L} value={text} onChange={setText}
        fields={[
          { key: 'title', label: L('Title', 'عنوان'), max: 80 }, { key: 'about', label: L('Text', 'توضیح'), max: 1500, long: true },
          ...(v.unitUsd ? [{ key: 'unit' as const, label: L('What one package is', 'یک بسته چیست'), max: 80, placeholder: "one family's food for a month" }] : []),
        ]}
      />
    </FormModal>
  );
}

const purposeField = (L: Lf) => ({ key: 'purpose' as const, label: L('For what', 'برای چه'), max: 300, placeholder: '20 food packages: rice, flour, oil, beans' });

function PayForm({ L, fund, myAccount, run, onClose }: FormProps & { fund: Fund; myAccount: string }) {
  const held = fund.assets.filter((a) => a.left !== '0');
  const [asset, setAsset] = useState(held[0]?.asset ?? '');
  const [amount, setAmount] = useState('');
  const [text, setText] = useState<{ purpose: Words }>({ purpose: {} });
  const [place, setPlace] = useState('');
  const [toAccount, setTo] = useState('');
  const a = held.find((x) => x.asset === asset);
  // the same form sent twice pays once; a changed form is another payout
  const form = JSON.stringify([asset, amount, text.purpose, place, toAccount]);
  const [request, setRequest] = useState({ form: '', id: '' });
  const pay = () => {
    const id = request.form === form ? request.id : newId();
    setRequest({ form, id });
    return run('payout', { requestId: id, fund: fund.id, asset, amount, ...text, place, toAccount }, true);
  };
  return (
    <FormModal L={L} title={L('Pay out of the fund', 'پرداخت از صندوق')} save={L('Pay out', 'پرداخت')} onClose={onClose} onSave={pay} disabled={!amount || !place || !text.purpose.en?.trim()}>
      <Notice tone="blue">{L('The money goes to a Sepex account that buys the help. Everyone sees the amount, purpose and place at once.', 'پول به یک حساب Sepex می‌رود که با آن کمک خریده می‌شود. مبلغ، هدف و جای آن همان لحظه برای همه نشان داده می‌شود.')}</Notice>
      <Field label={L('Token', 'توکن')}><Select value={asset} onChange={(e) => { setAsset(e.target.value); setAmount(''); }}>{held.map((x) => <option key={x.asset}>{x.asset}</option>)}</Select></Field>
      <Field label={L('Amount', 'مبلغ')} hint={a && <button type="button" onClick={() => setAmount(toInput(BigInt(a.left), a.decimals))} className="cursor-pointer text-sky-300">{L('In the fund', 'در صندوق')}: <Amount units={a.left} decimals={a.decimals} /></button>}>
        <Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(amountOnly(e.target.value))} />
      </Field>
      <LanguageFields L={L} value={text} onChange={setText} fields={[purposeField(L)]} />
      <Field label={L('Country and city', 'کشور و شهر')}><Input maxLength={80} value={place} onChange={(e) => setPlace(e.target.value)} /></Field>
      <Field label={L('Sepex account number that receives it', 'شمارهٔ حساب Sepex گیرنده')} hint={L('Empty = your own account. The public does not see it.', 'خالی = حساب خود شما. مردم آن را نمی‌بینند.')}>
        <Input dir="ltr" inputMode="numeric" maxLength={8} value={toAccount} onChange={(e) => setTo(e.target.value.replace(/\D/g, ''))} placeholder={myAccount} />
      </Field>
    </FormModal>
  );
}

/** The words of a payout. Its amount is money that already moved, so a wrong one is deleted and paid again. */
function PayoutForm({ L, payout: p, run, onClose }: FormProps & { payout: Payout }) {
  const [text, setText] = useState({ purpose: p.purpose });
  const [place, setPlace] = useState(p.place);
  return (
    <FormModal L={L} title={L('Edit payout', 'تغییر پرداخت')} save={L('Save', 'ذخیره')} onClose={onClose} onSave={() => run('payout/edit', { id: p.id, ...text, place })} disabled={!place.trim() || !text.purpose.en?.trim()}>
      <Notice tone="blue">{L('The amount cannot be edited, because the money has moved. If it is wrong, delete the payout and pay again.', 'مبلغ تغییر نمی‌کند، چون پول رفته است. اگر اشتباه است، پرداخت را حذف کنید و دوباره بپردازید.')}</Notice>
      <LanguageFields L={L} value={text} onChange={setText} fields={[purposeField(L)]} />
      <Field label={L('Country and city', 'کشور و شهر')}><Input maxLength={80} value={place} onChange={(e) => setPlace(e.target.value)} /></Field>
    </FormModal>
  );
}

function DonationForm({ L, donation: d, run, onClose }: FormProps & { donation: Donation }) {
  const [name, setName] = useState(d.name ?? '');
  return (
    <FormModal L={L} title={L('Edit name', 'تغییر نام')} save={L('Save', 'ذخیره')} onClose={onClose} onSave={() => run('donation/edit', { id: d.id, name })}>
      <Field label={L('Name on the public page', 'نام در صفحهٔ مردم')} hint={L('Empty = anonymous. Then the name cannot be put back.', 'خالی = بی‌نام. بعد از آن نام دوباره نوشته نمی‌شود.')}><Input dir="auto" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></Field>
    </FormModal>
  );
}

function ReportForm({ L, payout, report, run, onClose }: FormProps & { payout: Payout; report?: Report }) {
  const [text, setText] = useState<{ text: Words }>({ text: report?.text ?? {} });
  const [families, setFamilies] = useState(String(report?.families ?? ''));
  const [people, setPeople] = useState(String(report?.people ?? ''));
  const [files, setFiles] = useState<string[]>([]);
  const [saved, setSaved] = useState('');
  const save = async (): Promise<Answer> => {
    if (report) return run('report/edit', { id: report.id, ...text, families, people });
    let id = saved;
    if (!id) {
      const r = await run('report', { payout: payout.id, ...text, families, people });
      if (!r.ok || !r.id) return r;
      setSaved((id = r.id));
    }
    // a picture that failed stays in the form, so "save" tries only the rest again
    let left = files;
    for (const image of files) {
      const r = await run('photo', { report: id, image });
      if (!r.ok) return { ok: false, error: `${L('The report is saved, but a picture was not:', 'گزارش ذخیره شد، ولی یک عکس نشد:')} ${r.error}` };
      setFiles((left = left.slice(1)));
    }
    return { ok: true, error: '' };
  };
  return (
    <FormModal L={L} title={L('What was done with the money', 'با این پول چه شد')} save={report ? L('Save', 'ذخیره') : L('Publish for everyone', 'نشر برای همه')} onClose={onClose} onSave={save} disabled={!text.text.en?.trim()}>
      <Notice>{L('Do not show faces, names or addresses of the people who got help. Pictures of receipts and goods are enough.', 'روی، نام و آدرس کسانی که کمک گرفتند را نشر نکنید. عکس رسید و اجناس کافی است.')}</Notice>
      <fieldset disabled={Boolean(saved)}>
        <LanguageFields L={L} value={text} onChange={setText} fields={[{ key: 'text', label: L('Report', 'گزارش'), max: 1500, long: true }]} />
      </fieldset>
      <div className="grid grid-cols-2 gap-3">
        <Field label={L('Families helped', 'چند فامیل')}><Input dir="ltr" inputMode="numeric" disabled={Boolean(saved)} value={families} onChange={(e) => setFamilies(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label={L('People helped', 'چند نفر')}><Input dir="ltr" inputMode="numeric" disabled={Boolean(saved)} value={people} onChange={(e) => setPeople(e.target.value.replace(/\D/g, ''))} /></Field>
      </div>
      {!report && <PickPictures L={L} max={12 - files.length} onPicked={(more) => setFiles((old) => [...old, ...more])} />}
      {files.length > 0 && (
        <div className="grid grid-cols-4 gap-2">
          {files.map((src, i) => <Thumb key={i} src={src} label={L('Remove picture', 'برداشتن عکس')} onRemove={() => setFiles((old) => old.filter((_, n) => n !== i))} />)}
        </div>
      )}
    </FormModal>
  );
}

/** Pictures are made small in the browser, which also drops the location a phone stores in them. */
function PickPictures({ L, max, onPicked }: { L: Lf; max: number; onPicked: (images: string[]) => void | Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (max <= 0) return null;
  return (
    <div>
      <label className="flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-dashed border-[#2a3a5f] px-4 py-3 text-sm text-slate-300 focus-within:border-emerald-600 hover:text-white">
        <ImagePlus className="h-4 w-4" />
        {busy ? '…' : L('Add receipts and pictures (up to 12)', 'افزودن رسید و عکس (تا ۱۲)')}
        <input
          type="file"
          accept="image/*"
          multiple
          disabled={busy}
          className="sr-only"
          onChange={async (e) => {
            const picked = [...(e.target.files ?? [])].slice(0, max);
            e.target.value = '';
            setBusy(true);
            setError('');
            const images: string[] = [];
            for (const f of picked) {
              try {
                images.push(await compressImage(f));
              } catch {
                setError(`${L('This file is not a picture that can be read:', 'این فایل عکس خوانا نیست:')} ${f.name}`);
              }
            }
            await onPicked(images);
            setBusy(false);
          }}
        />
      </label>
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}
function Thumb({ src, label, onRemove }: { src: string; label: string; onRemove: () => void }) {
  return (
    <div className="relative aspect-square overflow-hidden rounded-xl border border-[#1c2742]">
      <img src={src} alt="" className="h-full w-full object-cover" />
      <button type="button" onClick={onRemove} aria-label={label} className="absolute end-1 top-1 grid h-7 w-7 cursor-pointer place-items-center rounded-full bg-black/70 text-white"><X className="h-3.5 w-3.5" /></button>
    </div>
  );
}
function Pictures({ report, L, run }: { report: Report; L: Lf; run: Run }) {
  const [error, setError] = useState('');
  return (
    <div className="space-y-2">
      {report.photos.length > 0 && (
        <div className="grid grid-cols-4 gap-2 sm:grid-cols-8">
          {report.photos.map((p) => (
            <Thumb key={p} src={photoUrl(p)} label={L('Delete picture', 'پاک کردن عکس')} onRemove={async () => { if (window.confirm(L('Delete this picture for good?', 'این عکس برای همیشه پاک شود؟'))) setError((await run('photo/remove', { id: p })).error); }} />
          ))}
        </div>
      )}
      <PickPictures
        L={L}
        max={12 - report.photos.length}
        onPicked={async (images) => {
          setError('');
          for (const image of images) {
            const r = await run('photo', { report: report.id, image });
            if (!r.ok) return setError(r.error);
          }
        }}
      />
      {error && <ErrorText>{error}</ErrorText>}
    </div>
  );
}

function ReturnForm({ L, payout: p, run, onClose }: FormProps & { payout: Payout }) {
  const [amount, setAmount] = useState('');
  const [request, setRequest] = useState({ amount: '', id: '' });
  const most = BigInt(p.amount) - BigInt(p.returned);
  return (
    <FormModal
      L={L} title={L('Return unspent money to the fund', 'برگشت پول مصرف‌نشده به صندوق')} save={L('Return', 'برگشت')} onClose={onClose} disabled={!amount}
      onSave={() => {
        const id = request.amount === amount ? request.id : newId();
        setRequest({ amount, id });
        return run('return', { requestId: id, payout: p.id, amount }, true);
      }}
    >
      <p className="text-sm leading-7 text-slate-300">{L('It is taken from your own Sepex balance, and everyone sees it.', 'از موجودی خود شما در Sepex کم می‌شود و همه آن را می‌بینند.')}</p>
      <Field label={<><span>{L('Amount', 'مبلغ')} ({p.asset})</span><span>{L('at most', 'حداکثر')} <Amount units={most.toString()} decimals={p.decimals} /></span></>}>
        <Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(amountOnly(e.target.value))} />
      </Field>
    </FormModal>
  );
}

function DeleteForm({ L, it, run, onClose }: FormProps & { it: Deleting }) {
  const money = it.path === 'donation' || it.path === 'payout' || it.path === 'return';
  return (
    <FormModal L={L} title={L('Delete?', 'حذف شود؟')} save={L('Delete', 'حذف')} danger onClose={onClose} onSave={() => run(`${it.path}/remove`, { id: it.id }, money)}>
      <p dir="auto" className="break-words font-bold">{it.title}</p>
      <p className="text-sm leading-7 text-slate-300">{it.text}</p>
      <p className="text-xs leading-6 text-slate-500">{L('The log for admins keeps who deleted it and when.', 'در لاگ ادمین می‌ماند که چه کسی و چه وقت آن را حذف کرد.')}</p>
    </FormModal>
  );
}

function Tokens({ L, data, run }: { L: Lf; data: Data; run: Run }) {
  const [asset, setAsset] = useState('');
  const [min, setMin] = useState('');
  const [error, setError] = useState('');
  return (
    <Card>
      <h3 className="px-5 py-4 font-bold">{L('Tokens people can give', 'توکن‌هایی که مردم کمک می‌توانند')}</h3>
      {!data.assets.length && <p className="border-t border-[#1c2742] px-5 py-4 text-sm text-amber-300">{L('No token yet, so nobody can donate.', 'هنوز توکنی نیست، پس کسی کمک نمی‌تواند.')}</p>}
      <ul>
        {data.assets.map((t) => (
          <li key={t.code} className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1c2742] px-5 py-3 text-sm">
            <bdi className="font-bold">{t.code}</bdi>
            <span className="text-xs text-slate-400">{L('Smallest donation', 'حداقل کمک')}: <Amount units={t.minAmount} decimals={t.decimals} className="text-white" /></span>
            <Btn kind="ghost" className={small} onClick={async () => setError((await run('asset/remove', { asset: t.code })).error)}>{L('Remove', 'برداشتن')}</Btn>
          </li>
        ))}
      </ul>
      <form
        className="grid items-end gap-3 border-t border-[#1c2742] p-5 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_auto]"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await run('asset', { asset, minAmount: min });
          setError(r.error);
          if (r.ok) { setAsset(''); setMin(''); }
        }}
      >
        <div>
          <span className="mb-1 block text-xs text-slate-400">{L('Add a token', 'افزودن توکن')}</span>
          <TokenSelect label={L('Add a token', 'افزودن توکن')} options={data.choices} value={asset} onChange={setAsset} />
        </div>
        <Field label={L('Smallest donation (optional)', 'حداقل کمک (اختیاری)')}><Input value={min} onChange={(e) => setMin(amountOnly(e.target.value))} inputMode="decimal" dir="ltr" /></Field>
        <Btn type="submit" disabled={!asset}>{L('Add', 'افزودن')}</Btn>
      </form>
      {error && <div className="px-5 pb-5"><ErrorText>{error}</ErrorText></div>}
    </Card>
  );
}
