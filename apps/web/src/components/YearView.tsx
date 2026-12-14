/** Twelve finished months in one picture. Every part answers another question, and one without data is not shown. */
import { useState, type ReactNode } from 'react';
import { Bar, CartesianGrid, Cell, ComposedChart, Line, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ils, monthLabel, pct } from '../lib/format.ts';
import { useApi, useCategories } from '../lib/hooks.ts';
import { Card, Empty, Skeleton } from './ui.tsx';
import { Legend, TipBox, useTapArm, useTheme } from './charts.tsx';
import { CategoryIcon, useCategoryColor } from './CategoryPicker.tsx';
import { SliceSheet } from './SliceSheet.tsx';

interface Sums { income: number; expense: number; fixed: number; variable: number; savings: number; left: number; rate: number | null }
interface Year {
  months: (Sums & { month: string })[]; totals: Sums;
  categories: { categoryId: string | null; total: number; byMonth: number[] }[];
  changes: { categoryId: string | null; before: number; now: number; diff: number }[];
  merchants: { key: string; name: string; categoryId: string | null; total: number; visits: number; average: number; byMonth: number[] }[];
  sizes: { from: number; to: number | null; count: number; sum: number }[];
}
interface Slice { title: string; source: string; keys?: (string | null)[]; month?: string }

// The same twelve months, so the list behind a number always adds up to it.
const P = 'period last 12 full months by month show bar';
const BY_BUCKET = `metric "הכנסות והוצאות" value sum(earn) + sum(spend) by bucket ${P}`;
const BY_ROOT = `metric "הוצאות לפי קטגוריה ראשית" where bucket = expense value sum(spend) by parent_category ${P}`;
const BY_CATEGORY = `metric "הוצאות לפי קטגוריה" where bucket = expense value sum(spend) by category ${P}`;
const BY_MERCHANT = `metric "קניות לפי עסק" where bucket = expense and is_fixed = false and is_savings = false value sum(spend) by merchant ${P}`;

const monthLong = (m: string) => new Date(`${m}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' });
const short = (v: number) => (Math.abs(v) >= 10_000 ? `${Math.round(v / 1000)}K` : Math.round(v).toLocaleString('he-IL')).replace('-', '−');

function Tile({ label, value, sub }: { label: string; value: ReactNode; sub: ReactNode }) {
  return <div className="card !p-3.5"><div className="text-[12.5px] text-secondary">{label}</div><div className="money mt-0.5 text-[21px] font-bold leading-tight">{value}</div><div className="mt-1 text-[12px] leading-snug text-muted">{sub}</div></div>;
}

export function YearView({ month }: { month: string | null }) {
  const t = useTheme();
  const tap = useTapArm();
  const y = useApi<Year>(`/api/stats/year${month ? `?month=${month}` : ''}`).data;
  const { byId } = useCategories();
  const colorOf = useCategoryColor();
  const [slice, setSlice] = useState<Slice | null>(null);
  if (!y) return <div className="space-y-3"><Skeleton className="h-40" /><Skeleton className="h-72" /></div>;
  const n = y.months.length;
  if (!n) return <Card><Empty icon="chart">עוד אין חודש מלא עם נתונים בתקופה הזו</Empty></Card>;
  const name = (id: string | null) => (id ? byId.get(id)?.name : null) ?? 'ללא קטגוריה';
  const withRate = y.months.filter((m) => m.income > 0);
  const best = y.months.reduce((a, m) => (m.left > a.left ? m : a)), worst = y.months.reduce((a, m) => (m.left < a.left ? m : a));
  const minus = y.months.filter((m) => m.left < 0);
  const openMonth = (i: number) => { const m = y.months[i]; if (m) tap(`m${i}`, () => {}, () => setSlice({ title: monthLong(m.month), source: BY_BUCKET, month: m.month })); };
  let sum = 0;
  const data = y.months.map((m) => ({ ...m, x: monthLabel(m.month), cumulative: (sum = Math.round((sum + m.left) * 100) / 100) }));
  const axes = <><CartesianGrid vertical={false} /><XAxis dataKey="x" tickLine={false} axisLine={false} /><YAxis tickFormatter={(v) => ils(v)} width={72} tickLine={false} axisLine={false} /></>;
  const click = (st: { activeTooltipIndex?: unknown } | null) => { if (st?.activeTooltipIndex !== undefined && st.activeTooltipIndex !== null) openMonth(Number(st.activeTooltipIndex)); };

  return (
    <div className="space-y-3">
      <p className="text-[13px] text-secondary">{n === 1 ? monthLong(y.months[0]!.month) : <>{n === 12 ? '12 חודשים מלאים' : `${n} חודשים מלאים (מאז שיש נתונים)`}: {monthLong(y.months[0]!.month)} עד {monthLong(y.months[n - 1]!.month)}</>}. חודש שעוד לא הסתיים לא נכנס.</p>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Tile label="הכנסות" value={ils(y.totals.income)} sub={<>{ils(Math.round(y.totals.income / n))} בחודש ממוצע</>} />
        <Tile label="הוצאות" value={ils(y.totals.expense)} sub={<>{ils(Math.round(y.totals.expense / n))} בחודש ממוצע · מתוכן {ils(y.totals.savings)} לחיסכון</>} />
        <Tile label={y.totals.left < 0 ? 'חסר' : 'נשאר'} value={ils(y.totals.left)} sub={minus.length ? `${minus.length === 1 ? 'חודש אחד' : `${minus.length} חודשים`} עם יותר הוצאות מהכנסות` : 'בכל החודשים נכנס יותר ממה שיצא'} />
        <Tile label="שיעור חיסכון" value={pct(y.totals.rate)} sub={withRate.length > 1 ? <>בין {pct(Math.min(...withRate.map((m) => m.rate!)))} ל-{pct(Math.max(...withRate.map((m) => m.rate!)))} בחודש</> : 'מה שנחסך ומה שנשאר, מתוך ההכנסה'} />
      </div>
      {n > 1 && <div className="grid gap-3 sm:grid-cols-2">
        {([['החודש הטוב ביותר', best], ['החודש הקשה ביותר', worst]] as const).map(([l, m]) => (
          <button key={l} className="card !p-3.5 text-start" onClick={() => setSlice({ title: monthLong(m.month), source: BY_BUCKET, month: m.month })}>
            <div className="text-[12.5px] text-secondary">{l}</div><div className="text-[17px] font-bold">{monthLong(m.month)} · <span className="money">{ils(m.left, { sign: true })}</span></div>
            <div className="mt-0.5 text-[12px] text-muted">נכנסו {ils(m.income)} · יצאו {ils(m.expense)}</div>
          </button>
        ))}
      </div>}

      {n > 1 && <div className="grid gap-3 lg:grid-cols-2">
        <Card title="ממה מורכבות ההוצאות, מול ההכנסה">
          <ResponsiveContainer width="100%" height={270}>
            <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="24%" stackOffset="sign" onClick={click} style={{ cursor: 'pointer' }}>
              {axes}
              <Tooltip cursor={{ fill: t['--surface-2'], fillOpacity: 0.6 }} content={({ active, payload }) => {
                const d = active ? (payload?.[0]?.payload as (typeof data)[number] | undefined) : undefined;
                return d ? <TipBox title={d.x} rows={[{ color: t['--s3'], label: 'הכנסות', value: ils(d.income) }, { color: t['--s7'], label: 'חיסכון', value: ils(d.savings) }, { color: t['--s2'], label: 'משתנות', value: ils(d.variable) }, { color: t['--s1'], label: 'קבועות', value: ils(d.fixed) }, { label: 'סך ההוצאות', value: ils(d.expense) }]} /> : null;
              }} />
              {([['fixed', '--s1'], ['variable', '--s2'], ['savings', '--s7']] as const).map(([k, c]) => <Bar key={k} dataKey={k} stackId="a" fill={t[c]} stroke={t['--surface-1']} strokeWidth={1} maxBarSize={26} isAnimationActive={false} />)}
              <Line dataKey="income" stroke={t['--s3']} strokeWidth={2.5} dot={{ r: 3.5, fill: t['--s3'], stroke: t['--surface-1'], strokeWidth: 1.5 }} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
          <div className="mt-2"><Legend items={[{ color: t['--s1'], label: 'הוצאות קבועות' }, { color: t['--s2'], label: 'הוצאות משתנות' }, { color: t['--s7'], label: 'חיסכון' }, { color: t['--s3'], label: 'הכנסות (קו)' }]} /></div>
        </Card>
        <Card title="מה נשאר בכל חודש, וכמה הצטבר">
          <ResponsiveContainer width="100%" height={270}>
            <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barCategoryGap="30%" onClick={click} style={{ cursor: 'pointer' }}>
              {axes}
              <Tooltip cursor={{ fill: t['--surface-2'], fillOpacity: 0.6 }} content={({ active, payload }) => {
                const d = active ? (payload?.[0]?.payload as (typeof data)[number] | undefined) : undefined;
                return d ? <TipBox title={d.x} rows={[{ color: d.left < 0 ? t['--s2'] : t['--s3'], label: d.left < 0 ? 'חסר' : 'נשאר', value: ils(d.left) }, { color: t['--s1'], label: 'הצטבר מתחילת התקופה', value: ils(d.cumulative) }]} /> : null;
              }} />
              <ReferenceLine y={0} stroke={t['--text-muted']} />
              <Bar dataKey="left" maxBarSize={22} radius={[4, 4, 0, 0]} isAnimationActive={false}>{data.map((d) => <Cell key={d.month} fill={d.left < 0 ? t['--s2'] : t['--s3']} />)}</Bar>
              <Line dataKey="cumulative" stroke={t['--s1']} strokeWidth={2} dot={false} activeDot={{ r: 5, stroke: t['--surface-1'], strokeWidth: 2 }} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
          <div className="mt-2"><Legend items={[{ color: t['--s3'], label: 'נשאר' }, { color: t['--s2'], label: 'חסר' }, { color: t['--s1'], label: 'מצטבר (קו)' }]} /></div>
        </Card>
      </div>}

      <div className="grid items-start gap-3 lg:grid-cols-2">
        {y.totals.income > 0 && <Waterfall y={y} name={name} colorOf={colorOf} onOpen={(title, keys) => setSlice({ title, source: BY_ROOT, keys })} />}
        {y.changes.length > 0 && <Changes list={y.changes} name={name} onOpen={(id) => setSlice({ title: name(id), source: BY_CATEGORY, keys: [id] })} />}
      </div>
      {n > 2 && <Unusual y={y} name={name} onOpen={(id, m) => setSlice({ title: `${name(id)} · ${monthLong(m)}`, source: BY_ROOT, keys: [id], month: m })} />}
      <div className="grid items-start gap-3 lg:grid-cols-2">
        {y.merchants.length > 0 && (
          <Card title="איפה קונים הכי הרבה">
            <p className="-mt-2 mb-1 text-[12px] text-muted">בלי חיובים קבועים וחיסכון. העמודות הקטנות: כמה בכל חודש.</p>
            <div className="divide-y divide-[var(--line)]">{y.merchants.map((m) => {
              const top = Math.max(1, ...m.byMonth);
              return (
                <button key={m.key} className="flex w-full items-center gap-3 py-2.5 text-start" onClick={() => setSlice({ title: m.name, source: BY_MERCHANT, keys: [m.key] })}>
                  <CategoryIcon id={m.categoryId} size={34} />
                  <span className="min-w-0 flex-1"><span className="block truncate text-[14px] font-semibold">{m.name}</span><span className="block text-[12px] text-muted">{m.visits === 1 ? 'קנייה אחת' : `${m.visits} קניות · ${ils(Math.round(m.average))} בממוצע`}</span></span>
                  <span className="flex h-7 w-[72px] shrink-0 items-end gap-[2px]" aria-hidden>{m.byMonth.map((v, i) => <i key={i} className="flex-1 rounded-t-[2px]" title={`${monthLabel(y.months[i]!.month)}: ${ils(v)}`} style={{ height: v > 0 ? `${Math.max(8, (v / top) * 100)}%` : 2, background: v > 0 ? t['--s1'] : 'var(--surface-3)' }} />)}</span>
                  <b className="money w-[70px] shrink-0 text-end">{ils(Math.round(m.total))}</b>
                </button>
              );
            })}</div>
          </Card>
        )}
        {y.sizes.length > 0 && <Sizes sizes={y.sizes} />}
      </div>
      {slice && <SliceSheet title={slice.title} source={slice.source} keys={slice.keys} month={slice.month ?? null} asOf={month} onClose={() => setSlice(null)} />}
    </div>
  );
}

/** From what came in, one main category after another, to what was left. */
function Waterfall({ y, name, colorOf, onOpen }: { y: Year; name: (id: string | null) => string; colorOf: (id: string | null) => string; onOpen: (title: string, keys: (string | null)[]) => void }) {
  const spent = y.categories.filter((c) => c.total >= 1);
  const top = spent.slice(0, 8), rest = spent.slice(8);
  const credits = y.categories.filter((c) => c.total <= -1);
  const steps = [
    ...top.map((c) => ({ label: name(c.categoryId), v: c.total, color: colorOf(c.categoryId), keys: [c.categoryId] })),
    ...(rest.length ? [{ label: rest.length === 1 ? name(rest[0]!.categoryId) : `עוד ${rest.length} קטגוריות`, v: rest.reduce((a, c) => a + c.total, 0), color: 'var(--text-muted)', keys: rest.map((c) => c.categoryId) }] : []),
    ...(credits.length ? [{ label: 'זיכויים', v: credits.reduce((a, c) => a + c.total, 0), color: 'var(--s3)', keys: credits.map((c) => c.categoryId) }] : []),
  ];
  const low = Math.min(0, y.totals.left, y.totals.income - steps.reduce((a, s) => a + Math.max(0, s.v), 0)), span = y.totals.income - low || 1;
  const at = (v: number) => ((v - low) / span) * 100;
  let left = y.totals.income;
  const Row = ({ label, a, b, color, value, share, onClick, strong }: { label: string; a: number; b: number; color: string; value: string; share?: string; onClick?: () => void; strong?: boolean }) => (
    <button type="button" disabled={!onClick} onClick={onClick} className="block w-full py-1.5 text-start disabled:cursor-default">
      <span className={`flex items-baseline justify-between gap-2 text-[13.5px] ${strong ? 'font-bold' : ''}`}><span className="truncate">{label}</span><span className="shrink-0">{share && <span className="num me-2 text-[12px] font-normal text-muted">{share}</span>}<b className="money">{value}</b></span></span>
      <span className="relative mt-1 block h-3 rounded surface-3">
        <span className="absolute inset-y-0 rounded" style={{ insetInlineStart: `${at(Math.min(a, b))}%`, width: `${Math.max(0.6, at(Math.max(a, b)) - at(Math.min(a, b)))}%`, background: color }} />
        {low < 0 && <span className="absolute -inset-y-0.5 w-px" style={{ insetInlineStart: `${at(0)}%`, background: 'var(--text-secondary)' }} />}
      </span>
    </button>
  );
  return (
    <Card title="מההכנסה למה שנשאר">
      <Row label="הכנסות" a={0} b={y.totals.income} color="var(--s3)" value={ils(Math.round(y.totals.income))} strong />
      {steps.map((s) => { const from = left; left -= s.v; return <Row key={s.label} label={s.label} a={left} b={from} color={s.color} value={ils(-Math.round(s.v), { sign: true })} share={s.v > 0 ? pct(Math.round((s.v / y.totals.income) * 100)) : undefined} onClick={() => onOpen(s.label, s.keys)} />; })}
      <Row label={y.totals.left < 0 ? 'חסר' : 'נשאר'} a={0} b={y.totals.left} color={y.totals.left < 0 ? 'var(--critical)' : 'var(--s3)'} value={ils(Math.round(y.totals.left))} strong />
      <p className="mt-1 text-[11.5px] text-muted">האחוז הוא מתוך ההכנסה. כל שורה מתחילה במקום שבו הקודמת נגמרה.</p>
    </Card>
  );
}

function Changes({ list, name, onOpen }: { list: Year['changes']; name: (id: string | null) => string; onOpen: (id: string | null) => void }) {
  const up = list.filter((c) => c.diff > 0).slice(0, 6), down = list.filter((c) => c.diff < 0).slice(-6).reverse();
  const top = Math.max(...[...up, ...down].map((c) => Math.abs(c.diff)));
  const part = (title: string, rows: Year['changes'], color: string) => rows.length > 0 && (
    <div className="mt-2 first:mt-0">
      <div className="text-[12.5px] font-semibold text-secondary">{title}</div>
      {rows.map((c) => (
        <button key={c.categoryId ?? ''} className="block w-full py-1.5 text-start" onClick={() => onOpen(c.categoryId)}>
          <span className="flex items-baseline justify-between gap-2 text-[13.5px]"><span className="truncate">{name(c.categoryId)}</span><b className="money shrink-0">{ils(Math.round(c.diff), { sign: true })}</b></span>
          <span className="mt-1 block h-1.5 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${(Math.abs(c.diff) / top) * 100}%`, background: color }} /></span>
          <span className="text-[11.5px] text-muted">היה {ils(Math.round(c.before))} בחודש, עכשיו {ils(Math.round(c.now))}</span>
        </button>
      ))}
    </div>
  );
  return (
    <Card title="מה עלה ומה ירד">
      <p className="-mt-2 mb-2 text-[12px] text-muted">חודש ממוצע ב-3 החודשים האחרונים, מול חודש ממוצע לפניהם. שינוי של פחות מ-50 ₪ לא מוצג.</p>
      {part('עלה', up, 'var(--s2)')}
      {part('ירד', down, 'var(--s1)')}
    </Card>
  );
}

/** Each main category against its own average: which month was unusual, and in what. */
function Unusual({ y, name, onOpen }: { y: Year; name: (id: string | null) => string; onOpen: (id: string | null, month: string) => void }) {
  const n = y.months.length;
  const rows = y.categories.filter((c) => c.total / n >= 30).slice(0, 12);
  if (!rows.length) return null;
  const shade = (v: number, avg: number, rare: boolean) => {
    // Something bought once or twice a year: a month without it is the usual month.
    if (rare && !v) return 'var(--surface-2)';
    const off = (v - avg) / avg;
    // Small sums jump a lot in percent: a difference of less than 50 stays neutral.
    if (Math.abs(off) < 0.15 || Math.abs(v - avg) < 50) return 'var(--surface-2)';
    return `color-mix(in oklab, ${off > 0 ? 'var(--s2)' : 'var(--s1)'} ${Math.round(Math.min(1, Math.abs(off)) * 48 + 8)}%, var(--surface-1))`;
  };
  return (
    <Card title="איזה חודש היה חריג, ובמה">
      <p className="-mt-2 mb-2 text-[12px] text-muted">כל קטגוריה מול הממוצע של עצמה. הקשה על משבצת פותחת את התנועות.</p>
      <div className="-mx-1 overflow-x-auto px-1">
        <table className="w-full border-separate text-[12px]" style={{ borderSpacing: 2 }}>
          <thead><tr><th className="sticky start-0 z-[1] bg-[var(--surface-1)] text-start font-medium text-muted" /><th className="px-1 pb-1 text-center font-medium text-muted">ממוצע</th>{y.months.map((m) => <th key={m.month} className="whitespace-nowrap px-1 pb-1 text-center font-medium text-muted">{monthLabel(m.month)}</th>)}</tr></thead>
          <tbody>{rows.map((c) => {
            const avg = c.total / n, rare = c.byMonth.filter((v) => !v).length >= n / 2;
            return (
              <tr key={c.categoryId ?? ''}>
                <th className="sticky start-0 z-[1] max-w-[104px] truncate bg-[var(--surface-1)] pe-2 text-start text-[12.5px] font-semibold sm:max-w-[170px]">{name(c.categoryId)}</th>
                <td className="num px-1 text-center text-muted">{short(avg)}</td>
                {c.byMonth.map((v, i) => <td key={i} className="p-0"><button className="num h-8 w-full min-w-[46px] rounded-md" style={{ background: shade(v, avg, rare) }} title={`${name(c.categoryId)}, ${monthLabel(y.months[i]!.month)}: ${ils(v)} (ממוצע ${ils(Math.round(avg))})`} disabled={!v} onClick={() => onOpen(c.categoryId, y.months[i]!.month)}>{v ? short(v) : '·'}</button></td>)}
              </tr>
            );
          })}</tbody>
        </table>
      </div>
      <div className="mt-2"><Legend items={[{ color: 'color-mix(in oklab, var(--s2) 56%, var(--surface-1))', label: 'יותר מהרגיל' }, { color: 'color-mix(in oklab, var(--s1) 56%, var(--surface-1))', label: 'פחות מהרגיל' }, { color: 'var(--surface-2)', label: 'כרגיל' }]} /></div>
    </Card>
  );
}

/** Many small purchases, or a few big ones? */
function Sizes({ sizes }: { sizes: Year['sizes'] }) {
  const count = sizes.reduce((a, s) => a + s.count, 0), sum = sizes.reduce((a, s) => a + s.sum, 0);
  const label = (s: Year['sizes'][number]) => (s.to === null ? `${ils(s.from)} ומעלה` : s.from === 0 ? `עד ${ils(s.to)}` : `${ils(s.from)} עד ${ils(s.to)}`);
  const bar = (share: number, color: string) => <span className="block h-2 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${share * 100}%`, background: color }} /></span>;
  return (
    <Card title="קניות קטנות או גדולות">
      <p className="-mt-2 mb-2 text-[12px] text-muted">{count.toLocaleString('he-IL')} קניות, בלי חיובים קבועים וחיסכון.</p>
      <div className="space-y-3">{sizes.map((s) => (
        <div key={s.from}>
          <div className="mb-1 flex items-baseline justify-between text-[13.5px]"><b>{label(s)}</b><span className="text-[12.5px] text-secondary">{s.count.toLocaleString('he-IL')} קניות · <span className="money">{ils(Math.round(s.sum))}</span></span></div>
          <div className="grid grid-cols-[1fr_38px] items-center gap-x-2 gap-y-1 text-[11.5px] text-muted">{bar(s.count / count, 'var(--s1)')}<span className="num">{Math.round((s.count / count) * 100)}%</span>{bar(s.sum / sum, 'var(--s2)')}<span className="num">{Math.round((s.sum / sum) * 100)}%</span></div>
        </div>
      ))}</div>
      <div className="mt-3"><Legend items={[{ color: 'var(--s1)', label: 'מתוך מספר הקניות' }, { color: 'var(--s2)', label: 'מתוך הסכום' }]} /></div>
    </Card>
  );
}
