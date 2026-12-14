/**
 * One month, start to finish: what came in, what went out and what is left – then every category, business and
 * transaction behind it. All rows come from the ledger, so each list adds up to the number above it.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { date, ils } from '../lib/format.ts';
import { useApi, useCategories } from '../lib/hooks.ts';
import { byCategory, byMerchant, changes, total, type Group, type MonthEntry, type RootGroup, type Usual } from '../lib/month.ts';
import { Badge, Card, Empty, HowButton, Modal, Money, Segmented, Skeleton } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { CategoryIcon, CategoryTag, useCategoryColor } from '../components/CategoryPicker.tsx';
import { TxnDrawer } from '../components/TxnDrawer.tsx';
import { MonthPicker, monthName } from './Home.tsx';

interface MonthData {
  month: string; currentMonth: string; range: { start: string; end: string };
  current: { income: number; expense: number; net: number; savings: number; fixed: number; variable: number; pending: number };
  average: { income: number; expense: number; months: number };
  burn: { daysElapsed: number; daysTotal: number };
  incomeProjection: { expected: { label: string; amount: number; date: string | null; basis: string }[] };
  howCalculated: string; entries: MonthEntry[]; usual: Usual[];
}
type Open = (id: string, ids: string[]) => void;
type View = 'category' | 'merchant' | 'all';

const times = (n: number) => (n === 1 ? 'תנועה אחת' : `${n} תנועות`);
const share = (v: number, of: number) => (of > 0 && v > 0 ? `${v / of < 0.01 ? 'פחות מ-1' : Math.round((v / of) * 100)}%` : null);

/** Opens and closes in place. */
function Fold({ head, children, label }: { head: ReactNode; children: ReactNode; label: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" aria-expanded={open} aria-label={label} className="flex w-full items-center gap-3 rounded-xl px-1.5 py-2.5 text-start transition hover:surface-2" onClick={() => setOpen(!open)}>
        {head}<Icon name="arrowDown" size={15} className={`shrink-0 text-muted transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && children}
    </div>
  );
}

function EntryRow({ e, onOpen, icon = false, tag = false }: { e: MonthEntry; onOpen: () => void; icon?: boolean; tag?: boolean }) {
  return (
    <button type="button" className="flex w-full items-center gap-3 rounded-xl px-1.5 py-2 text-start transition hover:surface-2" onClick={onOpen}>
      {icon && <CategoryIcon id={e.categoryId} size={34} />}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[14px]">{e.title}</span>
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[12px] text-muted">
          <span className="num">{date(e.date).slice(0, 5)}</span><span>· {e.accountName}</span>
          {e.installment && <span>· תשלום {e.installment.number} מתוך {e.installment.total}</span>}
          {e.isPending && <span>· עוד לא סופי</span>}
          {tag && <CategoryTag id={e.categoryId} />}
        </span>
      </span>
      <Amount value={e.amount} bucket={e.bucket} pending={e.isPending} />
      <Icon name="chevron" size={14} className="shrink-0 text-muted" />
    </button>
  );
}

/** A refund inside the spending is marked in words, not only by its sign. */
function Amount({ value, bucket, pending = false, big = false }: { value: number; bucket: 'income' | 'expense'; pending?: boolean; big?: boolean }) {
  return (
    <span className="shrink-0 text-end">
      <Money value={value} pending={pending} className={big ? 'text-[16px] font-bold' : 'text-[14px] font-semibold'} />
      {bucket === 'expense' && value < 0 && <span className="block text-[11px]" style={{ color: 'var(--good-ink)' }}>זיכוי</span>}
    </span>
  );
}

/** A business: one transaction opens directly, several unfold. */
function MerchantRow({ g, onOpen, icon = false, tag = false }: { g: Group; onOpen: Open; icon?: boolean; tag?: boolean }) {
  const ids = [...new Set(g.entries.map((e) => e.txnId))];
  if (g.entries.length === 1) return <EntryRow e={g.entries[0]!} icon={icon} tag={tag} onOpen={() => onOpen(g.entries[0]!.txnId, ids)} />;
  return (
    <Fold label={`${g.title}, ${times(g.count)}`} head={<>
      {icon && <CategoryIcon id={g.categoryId} size={34} />}
      <span className="min-w-0 flex-1"><span className="block truncate text-[14px]">{g.title}</span><span className="flex flex-wrap items-center gap-1.5 text-[12px] text-muted">{times(g.count)}{tag && <CategoryTag id={g.categoryId} />}</span></span>
      <Amount value={g.total} bucket={g.entries[0]!.bucket} />
    </>}>
      <div className="mb-1 ms-3 border-s-2 ps-2" style={{ borderColor: 'var(--line-2)' }}>{g.entries.map((e, i) => <EntryRow key={`${e.txnId}-${i}`} e={e} onOpen={() => onOpen(e.txnId, ids)} />)}</div>
    </Fold>
  );
}

function Compare({ g, finished }: { g: RootGroup; finished: boolean }) {
  if (g.average <= 0) return <span>בדרך כלל אין כאן הוצאות</span>;
  const diff = g.total - g.average;
  const near = Math.abs(diff) < Math.max(50, g.average * 0.1);
  if (!finished && diff <= 0) return <span>בחודש שלם בדרך כלל {ils(g.average, { digits: 0 })}</span>;
  if (near) return <span>כמו בדרך כלל</span>;
  return <span style={{ color: diff > 0 ? 'var(--warning-ink)' : 'var(--good-ink)' }}>{ils(Math.abs(diff), { digits: 0 })} {diff > 0 ? 'יותר' : 'פחות'} מהרגיל</span>;
}

/** `history` = there are earlier months to compare with. */
function CategoryRow({ g, max, spent, finished, history, onOpen }: { g: RootGroup; max: number; spent: number; finished: boolean; history: boolean; onOpen: Open }) {
  const color = useCategoryColor()(g.categoryId);
  const pos = (v: number) => `${Math.max(0, Math.min(100, (v / max) * 100))}%`;
  const single = g.subs.length === 1;
  return (
    <Fold label={`${g.title}, ${ils(g.total)}`} head={<>
      <CategoryIcon id={g.categoryId} size={42} />
      <span className="min-w-0 flex-1">
        <span className="flex items-start justify-between gap-3"><span className="truncate text-[15px] font-semibold">{g.title}</span><Amount value={g.total} bucket="expense" big /></span>
        <span className="relative my-1.5 block h-2 rounded-full surface-3" aria-hidden="true">
          <span className="absolute inset-y-0 start-0 rounded-full" style={{ width: pos(g.total), background: color }} />
          {g.average > 0 && <span className="absolute -inset-y-1 w-[2px] rounded-full" style={{ insetInlineStart: `calc(${pos(g.average)} - 1px)`, background: 'var(--text-primary)', boxShadow: '0 0 0 2px var(--surface-1)' }} />}
        </span>
        <span className="flex flex-wrap justify-between gap-x-3 text-[12px] text-muted"><span>{[share(g.total, spent), times(g.count)].filter(Boolean).join(' · ')}</span>{history && <Compare g={g} finished={finished} />}</span>
      </span>
    </>}>
      <div className="mb-3 space-y-3 rounded-2xl border hairline surface-2 px-2 py-2.5 sm:ms-[54px]">
        {g.subs.map((s) => (
          <div key={s.key}>
            {!(single && s.categoryId === g.categoryId) && <div className="flex items-center justify-between gap-3 px-1.5 pb-1 text-[13px] font-semibold text-secondary"><span className="flex min-w-0 items-center gap-2"><CategoryIcon id={s.categoryId} size={22} /><span className="truncate">{s.categoryId === g.categoryId ? 'כללי' : s.title}</span></span><Money value={s.total} /></div>}
            {byMerchant(s.entries).map((m) => <MerchantRow key={m.key} g={m} onOpen={onOpen} />)}
          </div>
        ))}
      </div>
    </Fold>
  );
}

/** Income and spending on the same scale: the longer bar is the bigger number. */
function FlowBar({ label, value, max, color, average, finished }: { label: string; value: number; max: number; color: string; average: number; finished: boolean }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-3"><span className="flex items-center gap-2 text-[14px] text-secondary"><i className="size-2.5 rounded-[3px]" style={{ background: color }} />{label}</span><Money value={value} className="text-[24px] font-bold sm:text-[28px]" /></div>
      <div className="mt-1 h-3 rounded-full surface-3" aria-hidden="true"><div className="h-full rounded-full transition-all" style={{ width: `${Math.max(0, Math.min(100, (value / max) * 100))}%`, background: color }} /></div>
      {average > 0 && <div className="mt-1 text-[12px] text-muted">{finished ? 'בדרך כלל' : 'בחודש שלם בדרך כלל'} {ils(average, { digits: 0 })}</div>}
    </div>
  );
}

function Fact({ icon, label, children, onClick }: { icon: ReactNode; label: string; children: ReactNode; onClick?: () => void }) {
  const body = <>{icon}<span className="min-w-0 flex-1"><span className="block text-[12px] text-muted">{label}</span><span className="block text-[14px] leading-snug">{children}</span></span></>;
  const cls = 'flex w-full items-center gap-3 rounded-2xl border hairline surface-2 px-3 py-2.5 text-start';
  return onClick ? <button type="button" className={`${cls} transition hover:surface-3`} onClick={onClick}>{body}</button> : <div className={cls}>{body}</div>;
}

function Month({ d, onOpen }: { d: MonthData; onOpen: Open }) {
  const { byId } = useCategories();
  const [view, setView] = useState<View>('category');
  const [how, setHow] = useState(false);
  const finished = d.month < d.currentMonth;
  const v = useMemo(() => {
    const expenses = d.entries.filter((e) => e.bucket === 'expense');
    const income = d.entries.filter((e) => e.bucket === 'income');
    const roots = byCategory(expenses, byId, d.usual);
    return { expenses, roots, merchants: byMerchant(expenses), sources: byMerchant(income), bySize: [...expenses].sort((a, b) => b.amount - a.amount), spent: total(expenses.filter((e) => e.amount > 0)), ...changes(roots, d.usual, finished) };
  }, [d, byId, finished]);
  const catName = (id: string | null) => (id ? byId.get(id)?.name : null) ?? 'ללא קטגוריה';
  const c = d.current;
  const top = v.roots[0], biggest = v.bySize[0];
  const expected = d.incomeProjection.expected;
  const flowMax = Math.max(c.income, c.expense, 1);
  const barMax = Math.max(1, ...v.roots.flatMap((g) => [g.total, g.average]));
  const allIds = [...new Set(v.bySize.map((e) => e.txnId))];

  if (!d.entries.length && !expected.length) return <Card><Empty icon="cal">אין הכנסות או הוצאות ב{monthName(d.month)}</Empty></Card>;
  return (
    <div className="space-y-[18px]">
      <section className="card !px-5 !py-6 sm:!px-7">
        <div className="grid gap-x-10 gap-y-6 lg:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] lg:items-center">
          <div>
            <div className="text-[14px] text-secondary">{c.net >= 0 ? (finished ? 'נשאר לך בסוף החודש' : 'נשאר לך עד עכשיו') : finished ? 'הוצאת יותר ממה שנכנס' : 'עד עכשיו יצא יותר ממה שנכנס'}</div>
            <div className="mt-1.5 text-[44px] font-bold leading-none tracking-tight sm:text-[54px]" style={{ color: c.net >= 0 ? 'var(--good-ink)' : 'var(--critical-ink)' }}><Money value={Math.abs(c.net)} /></div>
            <div className="mt-3 space-y-0.5 text-[13.5px] text-secondary">
              {!finished && <p>יום {d.burn.daysElapsed} מתוך {d.burn.daysTotal}. המספרים עוד ישתנו.</p>}
              {c.savings > 0 && <p>מתוך ההוצאות, {ils(c.savings)} הלכו לחיסכון.</p>}
              {c.pending > 0 && <p>{ils(c.pending)} מההוצאות עוד לא סופיות.</p>}
            </div>
            <div className="-ms-2 mt-1"><HowButton onClick={() => setHow(true)} /></div>
          </div>
          <div className="space-y-4">
            <FlowBar label="נכנס" value={c.income} max={flowMax} color="var(--s3)" average={d.average.income} finished={finished} />
            <FlowBar label="יצא" value={c.expense} max={flowMax} color="var(--s2)" average={d.average.expense} finished={finished} />
            <div className="text-[13px] text-secondary">מתוך מה שיצא: קבועות <b className="money text-primary">{ils(c.fixed)}</b> · משתנות <b className="money text-primary">{ils(c.variable)}</b></div>
          </div>
        </div>
        {v.expenses.length > 0 && (
          <div className="mt-6 grid gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
            {top && top.total > 0 && <Fact icon={<CategoryIcon id={top.categoryId} size={36} />} label="הכי הרבה הלך על"><b>{top.title}</b> · {ils(top.total)}</Fact>}
            {biggest && biggest.amount > 0 && <Fact icon={<CategoryIcon id={biggest.categoryId} size={36} />} label="ההוצאה הגדולה ביותר" onClick={() => onOpen(biggest.txnId, allIds)}><b>{biggest.title}</b> · {ils(biggest.amount)}</Fact>}
            {v.up && <Fact icon={<CategoryIcon id={v.up.categoryId} size={36} />} label={finished ? 'עלה הכי הרבה' : 'כבר מעל הרגיל'}><b>{catName(v.up.categoryId)}</b> · {ils(v.up.diff, { digits: 0 })} יותר מהרגיל</Fact>}
            {v.down && <Fact icon={<CategoryIcon id={v.down.categoryId} size={36} />} label="ירד הכי הרבה"><b>{catName(v.down.categoryId)}</b> · {ils(-v.down.diff, { digits: 0 })} פחות מהרגיל</Fact>}
          </div>
        )}
      </section>

      <div className="grid items-start gap-[18px] lg:grid-cols-12">
        <section className="card min-w-0 lg:col-span-4">
          <header className="mb-2 flex items-baseline justify-between gap-3"><h2 className="text-[17px] font-bold">מה נכנס</h2><Money value={c.income} className="text-[17px] font-bold" /></header>
          {v.sources.length ? v.sources.map((g) => <MerchantRow key={g.key} g={g} icon tag onOpen={onOpen} />) : <p className="py-4 text-center text-[13.5px] text-muted">{finished ? 'לא נכנס כסף בחודש הזה' : 'עוד לא נכנס כסף החודש'}</p>}
          {expected.length > 0 && (
            <div className="mt-3 rounded-2xl border border-dashed px-3 py-2.5" style={{ borderColor: 'var(--line-2)' }}>
              <div className="mb-1 text-[12.5px] font-semibold text-secondary">עוד צפוי להיכנס (לא נספר למעלה)</div>
              {expected.map((e, i) => <div key={i} className="flex items-center justify-between gap-3 py-1 text-[13.5px]"><span className="min-w-0"><span className="block">{e.label}</span><span className="text-[12px] text-muted">{e.date ? `עד ${date(e.date).slice(0, 5)} · ` : ''}{e.basis}</span></span><Money value={e.amount} pending /></div>)}
            </div>
          )}
        </section>

        <section className="card min-w-0 lg:col-span-8">
          <header className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
            <h2 className="flex items-baseline gap-3 text-[17px] font-bold">על מה יצא<Money value={c.expense} /></h2>
            <Segmented<View> value={view} onChange={setView} options={[{ id: 'category', label: 'קטגוריות' }, { id: 'merchant', label: 'בתי עסק' }, { id: 'all', label: 'כל ההוצאות' }]} />
          </header>
          {!v.expenses.length ? <p className="py-4 text-center text-[13.5px] text-muted">אין הוצאות בחודש הזה</p>
            : view === 'category' ? <>
              {v.roots.some((g) => g.average > 0) && <p className="mb-1 flex items-center gap-2 px-1.5 text-[12px] text-muted"><i className="inline-block h-3.5 w-[2px] rounded-full" style={{ background: 'var(--text-primary)' }} />הרגיל שלך, לפי {d.average.months} חודשים</p>}
              {v.roots.map((g) => <CategoryRow key={g.key} g={g} max={barMax} spent={v.spent} finished={finished} history={d.average.expense > 0} onOpen={onOpen} />)}
            </>
            : view === 'merchant' ? v.merchants.map((g) => <MerchantRow key={g.key} g={g} icon tag onOpen={onOpen} />)
            : v.bySize.map((e, i) => <EntryRow key={`${e.txnId}-${i}`} e={e} icon tag onOpen={() => onOpen(e.txnId, allIds)} />)}
        </section>
      </div>
      <Modal open={how} onClose={() => setHow(false)} title="איך חושב?"><p className="text-sm leading-relaxed text-secondary">{d.howCalculated}</p></Modal>
    </div>
  );
}

export function MonthPage() {
  const [sp, setSp] = useSearchParams();
  const asked = /^\d{4}-(0[1-9]|1[0-2])$/.test(sp.get('m') ?? '') ? sp.get('m') : null;
  const q = useApi<MonthData>(`/api/stats/month${asked ? `?month=${asked}` : ''}`);
  const [open, setOpen] = useState<{ id: string; ids: string[] } | null>(null);
  const d = q.data;
  const month = asked ?? d?.currentMonth ?? null;
  const ready = !!d && d.month === month;
  return (
    <div>
      <PageTitle sub={ready ? <>{date(d.range.start)} עד {date(d.range.end)}{d.month === d.currentMonth && <> <Badge tone="blue">החודש הנוכחי</Badge></>}</> : undefined}
        actions={d && month && <MonthPicker month={month} current={d.currentMonth} range={d.range} onChange={(m) => setSp(m ? { m } : {}, { replace: true })} />}>
        {month ? monthName(month) : 'סיכום חודש'}
      </PageTitle>
      {ready ? <Month key={d.month} d={d} onOpen={(id, ids) => setOpen({ id, ids })} />
        : q.error ? <Card><Empty icon="alert">{q.error}<button className="btn-outline" onClick={q.reload}>נסה שוב</button></Empty></Card>
        : <div className="space-y-[18px]"><Skeleton className="h-72" /><Skeleton className="h-96" /></div>}
      {open && <TxnDrawer id={open.id} ids={open.ids} onClose={() => setOpen(null)} onChanged={q.reload} />}
    </div>
  );
}
