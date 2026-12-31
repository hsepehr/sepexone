import React, { useState } from 'react';
import { authedPost } from '../../firebase';
import { formatUnits, toInput } from '../../lib/units';
import { Badge, Btn, Card, Empty, ErrorText, Field, Input, Modal, Notice, Num, Select, useL } from '../../p2p/ui';
import { TokenIcon } from '../swap/TokenIcon';
import { useAssetMeta } from '../portfolio/assetMeta';
import type { StakingPlanView, StakingPoolView } from '../staking/types';
import { Amount, RefreshBtn, useLoad } from './ui';

interface AdminPlan extends StakingPlanView {
  /** stakes that run on it now */
  running: number;
}
interface AdminPool extends StakingPoolView {
  plans: AdminPlan[];
  /** promised to running stakes and already taken out of rewardsPool */
  reserved: string;
  adminBalance: string;
  owed: string;
}
interface AdminPools {
  pools: AdminPool[];
  available: Array<{ code: string; name: string; networks: string[] }>;
  oldPositionsAsset: string;
}
type Save = (path: string, body: Record<string, unknown>, done: string) => Promise<boolean>;

/** Admin > Staking > Pools: one pool per listed token, on any network. */
export function StakingPools() {
  const { L } = useL();
  const { data, error, busy, reload } = useLoad<AdminPools>('/api/admin/staking/pools');
  const [picked, setPicked] = useState('');
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [newAsset, setNewAsset] = useState('');
  const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));

  const save: Save = async (path, body, done) => {
    setSaving(true);
    setMsg(null);
    try {
      const r = await authedPost(`/api/admin/staking/${path}`, body);
      setMsg(r.ok ? { ok: true, text: done } : { ok: false, text: r.data.error || L('It was not saved', 'ذخیره نشد') });
      if (r.ok) await reload();
      return r.ok;
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
      return false;
    } finally {
      setSaving(false);
    }
  };

  if (!data) return error ? <ErrorText>{error}</ErrorText> : <Empty>{L('Loading…', 'در حال بارگذاری…')}</Empty>;
  const pool = data.pools.find((p) => p.asset === picked) ?? data.pools[0];

  return (
    <div className="space-y-4">
      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-bold text-white">{L('Staking pools', 'استخرهای استیکینگ')}</h3>
            <p className="mt-0.5 text-xs text-slate-400">
              {L('Each token has its own pool. Users stake from their exchange balance and are paid in the same token.', 'هر توکن استخر خودش را دارد. کاربر از موجودی صرافی استیک می‌کند و سود را با همان توکن می‌گیرد.')}
            </p>
          </div>
          <RefreshBtn busy={busy} onClick={() => void reload()} />
        </div>
        <div className="flex flex-wrap gap-2">
          {data.pools.map((p) => (
            <PoolChip key={p.asset} pool={p} on={p.asset === pool?.asset} onClick={() => { setPicked(p.asset); setMsg(null); }} />
          ))}
          {!data.pools.length && <span className="text-xs text-slate-500">{L('There is no pool yet.', 'هنوز استخری وجود ندارد.')}</span>}
        </div>
        <form
          className="flex flex-wrap items-end gap-2 border-t border-[#1c2742] pt-3"
          onSubmit={(e) => {
            e.preventDefault();
            void save('pools', { asset: newAsset }, L(`${newAsset} pool created. Fund it, add a plan, then open it.`, `استخر ${newAsset} ساخته شد. صندوق سود را شارژ کنید، پلن اضافه کنید و بعد بازش کنید.`)).then((ok) => {
              if (ok) { setPicked(newAsset); setNewAsset(''); }
            });
          }}
        >
          <Field label={L('New pool for', 'استخر جدید برای')} className="min-w-[220px]">
            <Select value={newAsset} onChange={(e) => setNewAsset(e.target.value)}>
              <option value="">{L('Choose a token', 'توکن را انتخاب کنید')}</option>
              {data.available.map((a) => <option key={a.code} value={a.code}>{`${a.code} (${a.networks.join(', ')})`}</option>)}
            </Select>
          </Field>
          <Btn type="submit" disabled={!newAsset} busy={saving}>{L('Create pool', 'ساخت استخر')}</Btn>
          <span className="pb-2.5 text-xs text-slate-500">{L('Not in the list? Add the token in Tokens and markets first.', 'توکن در فهرست نیست؟ اول آن را در «توکن‌ها و بازارها» اضافه کنید.')}</span>
        </form>
      </Card>

      {msg && <Notice tone={msg.ok ? 'green' : 'red'}>{msg.text}</Notice>}
      {pool && <PoolEditor key={pool.asset} pool={pool} old={pool.asset === data.oldPositionsAsset} saving={saving} save={save} />}

      <Card className="p-4 space-y-3">
        <h3 className="text-sm font-bold text-white">{L('Daily run', 'اجرای روزانه')}</h3>
        <p className="text-xs text-slate-400">
          {L('Rewards of all pools are distributed by themselves every day at 00:05 UTC. Use this only for a day that was missed; a day that is already done is not paid twice.', 'سود همه استخرها هر روز ساعت ۰۰:۰۵ UTC خودکار پخش می‌شود. این دکمه فقط برای روزی است که اجرا نشده؛ روز انجام‌شده دوباره پرداخت نمی‌شود.')}
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label={L('Day (UTC)', 'روز (UTC)')}><Input dir="ltr" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Btn kind="ghost" busy={saving} disabled={!date} onClick={() => void save('run-day', { date }, L(`Done for ${date}.`, `برای ${date} انجام شد.`))}>{L('Distribute this day', 'پخش سود این روز')}</Btn>
          <Btn kind="ghost" busy={saving} onClick={() => void save('settle', {}, L('Everything the rewards pools can cover was paid.', 'هر چه موجودی صندوق‌ها اجازه می‌داد پرداخت شد.'))}>{L('Pay owed rewards now', 'پرداخت سودهای معوق')}</Btn>
        </div>
      </Card>
    </div>
  );
}

function PoolChip({ pool, on, onClick }: { pool: AdminPool; on: boolean; onClick: () => void }) {
  const { L } = useL();
  const meta = useAssetMeta();
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-2 rounded-xl border px-3 py-2 text-sm font-bold cursor-pointer ${on ? 'border-emerald-500/60 bg-emerald-500/10 text-white' : 'border-[#1c2742] text-slate-300 hover:text-white'}`}
    >
      <TokenIcon symbol={pool.asset} logoUrl={meta.logo(pool.asset)} size={22} />
      <span dir="ltr">{pool.asset}</span>
      {!pool.active && <Badge>{L('closed', 'بسته')}</Badge>}
      {BigInt(pool.owed) > BigInt(pool.rewardsPool) && <Badge tone="yellow">{L('needs funds', 'کمبود موجودی')}</Badge>}
    </button>
  );
}

function PoolEditor({ pool, old, saving, save }: { pool: AdminPool; old: boolean; saving: boolean; save: Save }) {
  const { L } = useL();
  const dec = pool.decimals;
  const [amount, setAmount] = useState('');
  const [plan, setPlan] = useState<PlanForm>({ label: '', lockDays: '30', rate: '', minStake: '0' });
  const [editing, setEditing] = useState<AdminPlan | null>(null);
  const [deleting, setDeleting] = useState<AdminPlan | null>(null);
  const spare = BigInt(pool.rewardsPool) - BigInt(pool.owed);
  const move = (direction: 'fund' | 'withdraw') =>
    save('rewards-pool', { asset: pool.asset, amount, direction }, direction === 'fund' ? L('Rewards pool funded.', 'صندوق سود شارژ شد.') : L('Moved to your exchange balance.', 'به حساب صرافی شما برگشت.')).then((ok) => ok && setAmount(''));
  /** How much more can be staked in a plan before the free rewards run out. */
  const roomLeft = (p: AdminPlan) => {
    const perToken = BigInt(Math.round(p.rate * 100)) * BigInt(p.lockDays);
    if (perToken <= 0n) return null;
    const room = (BigInt(pool.rewardsPool) * 10_000n * 365n) / perToken;
    return <span>{L('room for', 'ظرفیت')} <Num>{formatUnits(room, dec, 0)}</Num></span>;
  };
  const ready = pool.plans.some((p) => p.active);

  return (
    <>
      <Card className="p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-bold text-white"><bdi>{pool.asset}</bdi></h3>
            {pool.networks.map((n) => <Badge key={n} tone="blue">{n}</Badge>)}
            <Badge tone={pool.active ? 'green' : 'slate'}>{pool.active ? L('open for new stakes', 'باز برای استیک جدید') : L('closed for new stakes', 'بسته برای استیک جدید')}</Badge>
          </div>
          <Btn
            kind={pool.active ? 'ghost' : 'primary'}
            busy={saving}
            disabled={!pool.active && !ready}
            title={!pool.active && !ready ? L('Open a plan first', 'اول یک پلن را باز کنید') : undefined}
            onClick={() => void save('pools', { asset: pool.asset, active: !pool.active }, pool.active ? L('Closed. Running stakes keep earning.', 'بسته شد. سپرده‌های فعلی همچنان سود می‌گیرند.') : L('Open for new stakes.', 'برای استیک جدید باز شد.'))}
          >
            {pool.active ? L('Close to new stakes', 'بستن استیک جدید') : L('Open pool', 'باز کردن استخر')}
          </Btn>
        </div>

        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label={L('Staked from exchange balances', 'استیک‌شده از موجودی صرافی')}><Amount units={pool.staked} decimals={dec} /></Stat>
          <Stat label={L('Stakers', 'تعداد کاربران')}><Num>{pool.stakers}</Num></Stat>
          <Stat label={L('Owed, not paid yet', 'بدهی پرداخت‌نشده')}><Amount units={pool.owed} decimals={dec} /></Stat>
          <Stat label={L('Last distribution', 'آخرین پخش سود')}><Num>{pool.lastEpoch ?? '—'}</Num></Stat>
        </div>
        {old && (
          <p className="text-xs text-slate-400">
            {L('Old on-chain positions earn the yearly rate of the plan with the same lock days, from the free part of the rewards pool. They are listed in the "Old PAISA positions" tab.', 'سپرده‌های قدیمی (واریز از کیف پول) فیصدی پلنی را می‌گیرند که روزهای قفلش با آن‌ها یکی است، از بخش آزاد صندوق سود. فهرست آن‌ها در زبانه «سپرده‌های قدیمی پیسه» است.')}
          </p>
        )}
      </Card>

      <Card className="p-4 space-y-3">
        <h3 className="text-sm font-bold text-white">{L('Rewards pool', 'صندوق سود')}</h3>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          <Stat label={L('Free for new stakes', 'آزاد برای استیک جدید')}><Amount units={pool.rewardsPool} decimals={dec} className={spare < 0n ? 'text-amber-300' : 'text-emerald-400'} /></Stat>
          <Stat label={L('Set aside for running stakes', 'رزرو برای سپرده‌های فعلی')}><Amount units={pool.reserved} decimals={dec} /></Stat>
          <Stat label={L('Your exchange balance', 'موجودی حساب صرافی شما')}><Amount units={pool.adminBalance} decimals={dec} /></Stat>
        </div>
        <p className="text-xs text-slate-400">
          {L('The reward of each stake until its lock ends is set aside here. If the free amount is too small, a new stake or a higher rate is refused. A lower rate frees some.', 'سود هر استیک تا پایان قفل از این صندوق رزرو می‌شود. اگر مبلغ آزاد کافی نباشد، استیک جدید یا زیاد کردن فیصدی پذیرفته نمی‌شود. کم کردن فیصدی بخشی را آزاد می‌کند.')}
        </p>
        {spare < 0n && <Notice>{L('The pool holds less than what old positions are owed. Their rewards wait, and are paid when you fund it.', 'موجودی صندوق از بدهی سپرده‌های قدیمی کمتر است. سود آن‌ها منتظر می‌مانند و بعد از شارژ پرداخت می‌شوند.')}</Notice>}
        <div className="flex flex-wrap items-end gap-2">
          <Field label={L(`Amount (${pool.asset})`, `مقدار (${pool.asset})`)}><Input dir="ltr" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          <Btn busy={saving} disabled={!amount} onClick={() => void move('fund')}>{L('Fund from my balance', 'شارژ از موجودی من')}</Btn>
          <Btn kind="ghost" busy={saving} disabled={!amount} onClick={() => void move('withdraw')}>{L('Take back', 'برداشت از صندوق')}</Btn>
        </div>
      </Card>

      <Card className="p-4 space-y-3">
        <h3 className="text-sm font-bold text-white">{L('Plans', 'پلن‌ها')}</h3>
        {pool.plans.length > 0 && (
          <div className="divide-y divide-[#1c2742] rounded-xl border border-[#1c2742]">
            {pool.plans.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-slate-400">
                  <bdi className="text-sm font-bold text-white">{p.label}</bdi>
                  <span>{p.lockDays ? L(`${p.lockDays} days`, `${p.lockDays} روز`) : L('no lock', 'بدون قفل')}</span>
                  <Num className="text-emerald-400">{p.rate}% APR</Num>
                  {roomLeft(p)}
                  <span>{L('min', 'حداقل')} <Num>{formatUnits(p.minStake, dec)}</Num></span>
                  {p.running > 0 && <span>{L(`${p.running} running`, `${p.running} سپرده فعال`)}</span>}
                  {!p.active && <Badge>{L('closed', 'بسته')}</Badge>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                <Btn kind="ghost" busy={saving} className="!px-3 !py-1.5 !text-xs" onClick={() => setEditing(p)}>{L('Edit', 'ویرایش')}</Btn>
                <Btn kind="ghost" busy={saving} className="!px-3 !py-1.5 !text-xs" onClick={() => void save('plans', { id: p.id, active: !p.active }, L('Plan updated.', 'پلن به‌روز شد.'))}>
                  {p.active ? L('Close plan', 'بستن پلن') : L('Open plan', 'باز کردن پلن')}
                </Btn>
                <Btn kind="ghost" busy={saving} className="!px-3 !py-1.5 !text-xs !text-rose-300" onClick={() => setDeleting(p)}>{L('Delete', 'حذف')}</Btn>
                </div>
              </div>
            ))}
          </div>
        )}
        <form
          className="grid grid-cols-2 items-end gap-2 lg:grid-cols-5"
          onSubmit={(e) => {
            e.preventDefault();
            void save('plans', { asset: pool.asset, ...plan }, L('Plan added.', 'پلن اضافه شد.')).then((ok) => ok && setPlan({ ...plan, label: '' }));
          }}
        >
          <PlanFields value={plan} onChange={setPlan} />
          <Btn type="submit" busy={saving}>{L('Add plan', 'افزودن پلن')}</Btn>
        </form>
        <p className="text-xs text-slate-500">{L('A new yearly rate counts for running stakes too, from the next daily payout. A new name, lock or minimum, and closing or deleting the plan, do not change them.', 'فیصدی جدید برای سپرده‌های فعلی هم حساب می‌شود، از پخش روزانه بعدی. تغییر نام، قفل و حداقل، و بستن یا حذف پلن، سپرده‌های فعلی را تغییر نمی‌دهد.')}</p>
      </Card>
      {editing && <EditPlan plan={editing} asset={pool.asset} decimals={dec} saving={saving} save={save} onClose={() => setEditing(null)} />}
      {deleting && (
        <Modal title={L('Delete this plan?', 'این پلن حذف شود؟')} onClose={() => setDeleting(null)}>
          <p className="text-sm leading-7 text-slate-300">
            <bdi className="font-bold text-white">{deleting.label}</bdi>{' '}
            {deleting.running > 0
              ? L(`goes away for new stakes. ${deleting.running} running stakes keep their lock and today's rate to the end.`, `برای استیک جدید حذف می‌شود. ${deleting.running} سپرده فعال آن با همان قفل و فیصدی امروز تا پایان ادامه پیدا می‌کند.`)
              : L('goes away. No stake runs on it.', 'حذف می‌شود. هیچ سپرده فعالی روی آن نیست.')}
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <Btn kind="ghost" onClick={() => setDeleting(null)}>{L('Cancel', 'انصراف')}</Btn>
            <Btn kind="danger" busy={saving} onClick={() => void save('plans/delete', { id: deleting.id }, L('Plan deleted.', 'پلن حذف شد.')).then(() => setDeleting(null))}>{L('Delete plan', 'حذف پلن')}</Btn>
          </div>
        </Modal>
      )}
    </>
  );
}

type PlanForm = { label: string; lockDays: string; rate: string; minStake: string };
function PlanFields({ value, onChange }: { value: PlanForm; onChange: (v: PlanForm) => void }) {
  const { L } = useL();
  const set = (k: keyof PlanForm) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value });
  return (
    <>
      <Field label={L('Name', 'نام')}><Input required dir="auto" maxLength={64} value={value.label} placeholder="90 Days" onChange={set('label')} /></Field>
      <Field label={L('Lock days (0 = none)', 'روزهای قفل (۰ = بدون قفل)')}><Input required dir="ltr" type="number" min="0" max="3650" value={value.lockDays} onChange={set('lockDays')} /></Field>
      <Field label={L('Yearly rate % (0 = no reward)', 'فیصدی سالانه (۰ = بدون سود)')}><Input required dir="ltr" type="number" step="0.01" min="0" max="1000" placeholder="20" value={value.rate} onChange={set('rate')} /></Field>
      <Field label={L('Minimum stake', 'حداقل استیک')}><Input required dir="ltr" inputMode="decimal" value={value.minStake} onChange={set('minStake')} /></Field>
    </>
  );
}

function EditPlan({ plan, asset, decimals, saving, save, onClose }: { plan: AdminPlan; asset: string; decimals: number; saving: boolean; save: Save; onClose: () => void }) {
  const { L } = useL();
  const [form, setForm] = useState<PlanForm>({ label: plan.label, lockDays: String(plan.lockDays), rate: String(plan.rate), minStake: toInput(BigInt(plan.minStake), decimals) });
  return (
    <Modal title={L(`Edit plan (${asset})`, `ویرایش پلن (${asset})`)} onClose={onClose}>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          // the result shows on the page behind, also when it was refused
          void save('plans', { id: plan.id, ...form }, L('Plan saved.', 'پلن ذخیره شد.')).then(onClose);
        }}
      >
        <PlanFields value={form} onChange={setForm} />
        {plan.running > 0 && <Notice tone="blue">{L(`A new rate also counts for the ${plan.running} running stakes, from the next daily payout. The other changes count for new stakes only.`, `فیصدی جدید برای ${plan.running} سپرده فعال هم از پخش روزانه بعدی حساب می‌شود. بقیه تغییرات فقط برای استیک‌های جدید است.`)}</Notice>}
        <div className="flex justify-end gap-2">
          <Btn type="button" kind="ghost" onClick={onClose}>{L('Cancel', 'انصراف')}</Btn>
          <Btn type="submit" busy={saving}>{L('Save', 'ذخیره')}</Btn>
        </div>
      </form>
    </Modal>
  );
}

function Stat({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-[#1c2742] bg-[#0B0F19] p-3">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className="mt-1 text-base font-bold text-white">{children}</div>
    </div>
  );
}
