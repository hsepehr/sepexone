/** Admin: which TON tokens the "TON tokens" page shows, in which order, and what it says about them. */
import React, { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { authedPost } from '../firebase';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Num, TextArea } from '../p2p/ui';
import { priceText, riskName, shortUsd, type TonToken } from '../lib/tonTokens';
import { TokenIcon } from './swap/TokenIcon';
import { shortTime, useLoad } from './admin/ui';

const TEXTS = ['aboutFa', 'aboutEn', 'website', 'telegram', 'twitter'] as const;
type AdminToken = TonToken & Record<(typeof TEXTS)[number], string> & { visible: boolean; checkedAt: string | null };
interface Data {
  tokens: AdminToken[];
}

export function AdminTokensPanel({ fa }: { fa: boolean }) {
  const L = (en: string, persian: string) => (fa ? persian : en);
  const first = useLoad<Data>('/api/admin/tokens');
  const [newer, setNewer] = useState<Data | null>(null);
  const [address, setAddress] = useState('');
  const [editing, setEditing] = useState<AdminToken | null>(null);
  const [removing, setRemoving] = useState<AdminToken | null>(null);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const data = newer ?? first.data;

  const run = async (path: string, body: Record<string, unknown>, done: string) => {
    setBusy(`${path}${body.address}`);
    setMsg(null);
    const r = await authedPost<Data>(`/api/admin/tokens/${path}`, body).catch((e: Error) => ({ ok: false, data: { error: e.message } as Data & { error?: string } }));
    if (r.ok) setNewer(r.data);
    setMsg({ ok: r.ok, text: r.ok ? done : r.data.error || 'Failed' });
    setBusy('');
    return r.ok;
  };
  if (!data) return <Card className="p-5 text-sm text-slate-400">{first.error || L('Loading…', 'در حال بارگذاری…')}</Card>;
  const small = '!px-3 !py-1.5 text-xs';
  const tone = { low: 'green', medium: 'yellow', high: 'red', unknown: 'slate' } as const;
  const note = msg && (msg.ok ? <p role="status" className="text-sm text-emerald-300">{msg.text}</p> : <ErrorText>{msg.text}</ErrorText>);

  return (
    <div className="space-y-5">
      <Card className="space-y-4 p-5">
        <p className="text-sm leading-7 text-slate-400">
          {L(
            'Only the tokens below are on the TON tokens page. Enter the address of a token; its name, picture, price and safety check are filled in by themselves. Being here does not open deposits or a market.',
            'در صفحهٔ توکن‌های TON فقط توکن‌های پایین نشان داده می‌شوند. آدرس توکن را وارد کنید؛ نام، عکس، قیمت و بررسی امنیت خودکار پر می‌شود. اضافه کردن اینجا واریز یا بازار باز نمی‌کند.',
          )}
        </p>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run('add', { address: address.trim() }, L('The token was added.', 'توکن اضافه شد.')).then((ok) => ok && setAddress(''));
          }}
          className="flex flex-wrap items-end gap-2"
        >
          <Field label={L('Token address on TON', 'آدرس توکن در شبکهٔ TON')} className="min-w-[240px] flex-1">
            <Input value={address} onChange={(e) => setAddress(e.target.value)} dir="ltr" placeholder="EQ…" />
          </Field>
          <Btn type="submit" disabled={!address.trim() || busy !== ''} busy={busy.startsWith('add')}>{L('Add token', 'اضافه کردن')}</Btn>
        </form>
        {!editing && note}
      </Card>

      <Card>
        <h3 className="px-5 py-4 font-bold">{L('Tokens on the page', 'توکن‌های صفحه')} <Num className="text-sm text-slate-400">{data.tokens.length}</Num></h3>
        {!data.tokens.length && <Empty>{L('No tokens yet', 'هنوز توکنی نیست')}</Empty>}
        <ul>
          {data.tokens.map((t, i) => (
            <li key={t.address} className="flex flex-wrap items-center gap-x-5 gap-y-3 border-t border-[#1c2742] px-5 py-3 text-sm">
              <div className="flex gap-1">
                {([[true, ArrowUp, i === 0, L('Move up', 'بالا بردن')], [false, ArrowDown, i === data.tokens.length - 1, L('Move down', 'پایین بردن')]] as const).map(([up, Icon, off, label]) => (
                  <button key={label} type="button" aria-label={`${label}: ${t.symbol}`} disabled={off || busy !== ''} onClick={() => void run('move', { address: t.address, up }, L('Saved.', 'ذخیره شد.'))} className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 enabled:cursor-pointer enabled:hover:bg-[#16213a] enabled:hover:text-white disabled:opacity-25">
                    <Icon className="h-4 w-4" />
                  </button>
                ))}
              </div>
              <div className="flex min-w-[170px] flex-1 items-center gap-3">
                <TokenIcon symbol={t.symbol} logoUrl={t.imageUrl || undefined} size={32} />
                <div className="min-w-0">
                  <div className="flex items-center gap-2"><bdi className="font-bold">{t.symbol}</bdi>{t.risk && <Badge tone={tone[t.risk.level]}>{riskName(t.risk.level)}</Badge>}{!t.visible && <Badge>{L('Hidden', 'پنهان')}</Badge>}</div>
                  <bdi className="block truncate text-xs text-slate-400">{t.name}</bdi>
                </div>
              </div>
              <div className="text-xs text-slate-400">{L('Price', 'قیمت')}<Num className="block text-sm text-slate-200">{priceText(t.market?.priceUsd)}</Num></div>
              <div className="text-xs text-slate-400">{L('Liquidity', 'نقدینگی')}<Num className="block text-sm text-slate-200">{shortUsd(t.market?.liquidityUsd)}</Num></div>
              <div className="text-xs text-slate-400">{L('Checked', 'بررسی‌شده')}<span className="block text-slate-200">{t.checkedAt ? shortTime(t.checkedAt, fa) : '—'}</span></div>
              <div className="flex flex-wrap gap-2">
                {!t.native && <Btn kind="ghost" className={small} disabled={busy !== ''} busy={busy === `check${t.address}`} onClick={() => void run('check', { address: t.address }, L('Checked again.', 'دوباره بررسی شد.'))}>{L('Check again', 'بررسی دوباره')}</Btn>}
                <Btn kind="ghost" className={small} disabled={busy !== ''} onClick={() => { setMsg(null); setEditing(t); }}>{L('Edit', 'تغییر')}</Btn>
                <Btn kind="ghost" className={small} disabled={busy !== ''} onClick={() => void run('visible', { address: t.address, visible: !t.visible }, L('Saved.', 'ذخیره شد.'))}>{t.visible ? L('Hide', 'پنهان کردن') : L('Show', 'نشان دادن')}</Btn>
                <Btn kind="ghost" className={small} disabled={busy !== ''} onClick={() => setRemoving(t)}>{L('Remove', 'حذف')}</Btn>
              </div>
            </li>
          ))}
        </ul>
      </Card>

      {editing && (
        <Modal title={`${editing.symbol}: ${L('text and links', 'متن و لینک‌ها')}`} onClose={() => setEditing(null)}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const body = Object.fromEntries(TEXTS.map((k) => [k, editing[k]]));
              void run('save', { address: editing.address, ...body }, L('Saved.', 'ذخیره شد.')).then((ok) => ok && setEditing(null));
            }}
            className="space-y-3"
          >
            {([['aboutFa', L('About, in Persian', 'معرفی به فارسی')], ['aboutEn', L('About, in English', 'معرفی به انگلیسی')]] as const).map(([k, label]) => (
              <Field key={k} label={label}><TextArea rows={3} maxLength={1000} dir="auto" value={editing[k]} onChange={(e) => setEditing({ ...editing, [k]: e.target.value })} /></Field>
            ))}
            {([['website', L('Website', 'وب‌سایت')], ['telegram', 'Telegram'], ['twitter', 'X']] as const).map(([k, label]) => (
              <Field key={k} label={label}><Input dir="ltr" value={editing[k]} onChange={(e) => setEditing({ ...editing, [k]: e.target.value })} /></Field>
            ))}
            {note}
            <div className="flex justify-end gap-2 pt-1">
              <Btn type="button" kind="ghost" onClick={() => setEditing(null)}>{L('Cancel', 'لغو')}</Btn>
              <Btn type="submit" busy={busy.startsWith('save')}>{L('Save', 'ذخیره')}</Btn>
            </div>
          </form>
        </Modal>
      )}
      {removing && (
        <Modal title={L(`Remove ${removing.symbol}?`, `${removing.symbol} حذف شود؟`)} onClose={() => setRemoving(null)}>
          <p className="text-sm leading-7 text-slate-300">{L('Its page closes and its text and links are deleted. You can add it again later. To keep them, hide it instead.', 'صفحهٔ آن بسته می‌شود و متن و لینک‌هایش پاک می‌شود. بعداً دوباره اضافه کرده می‌توانید. اگر می‌خواهید بماند، آن را پنهان کنید.')}</p>
          <div className="mt-4 flex justify-end gap-2">
            <Btn kind="ghost" onClick={() => setRemoving(null)}>{L('Cancel', 'لغو')}</Btn>
            <Btn kind="danger" onClick={() => { const { address: a } = removing; setRemoving(null); void run('remove', { address: a }, L('The token was removed.', 'توکن حذف شد.')); }}>{L('Remove', 'حذف')}</Btn>
          </div>
        </Modal>
      )}
    </div>
  );
}
