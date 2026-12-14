/** Renders a FinQL metric result (one design system for every chart) + "איך חושב". */
import { Bar, BarChart, CartesianGrid, Cell as Mark, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { date, ils, inUnit, isoDay, monthLabel, type Unit } from '../lib/format.ts';
import { Empty } from './ui.tsx';
import { SliceSheet } from './SliceSheet.tsx';
import { pieSlices } from '../lib/pie.ts';
import { CalendarHeat, ChartTip, Donut, Legend, PARTIAL, useTapArm, useTheme, type Theme } from './charts.tsx';
import { useCategories } from '../lib/hooks.ts';

export interface MetricResult {
  name: string;
  show: string;
  by: string | null;
  byMonth: boolean;
  target: number | null;
  unit: Unit;
  months: string[];
  empty: number | null;
  partialMonth: string | null;
  range: { start: string; end: string } | null;
  rows: { key: string | null; label: string | null; month: string | null; value: number | null }[];
  total: number | null;
  sql: string;
  verified: boolean | null;
  differences: string[];
}

const NONE_HE: Record<string, string> = { category: 'ללא קטגוריה', parent_category: 'ללא קטגוריה', merchant: 'ללא שם עסק', trip: 'לא בטיול', essentiality: 'לא הוגדר', account: 'ללא חשבון' };
const nameOf = (m: MetricResult, r: MetricResult['rows'][number]) => r.label ?? r.key ?? NONE_HE[m.by ?? ''] ?? 'ללא';

/** Nothing to draw: no rows, or only zeros. */
export const isEmptyMetric = (m: MetricResult): boolean => !m.rows.some((r) => r.value !== null && Math.abs(r.value) >= 0.005);

/** Fixed semantic colors for well-known series; everything else gets categorical slots in order. */
const FIXED: Record<string, string> = { 'הכנסה': 'var(--s3)', 'הוצאה': 'var(--s2)', 'קבוע': 'var(--s1)', 'משתנה': 'var(--s2)', 'הכרחי': 'var(--s1)', 'חשוב': 'var(--s3)', 'גמיש': 'var(--s2)' };

type Cell = string | number | null;

/** One row per month of the axis. A month without rows is 0 for a sum, and a gap for a ratio or a balance. */
function pivot(m: MetricResult): { data: Record<string, Cell>[]; series: string[]; keyOf: Map<string, string | null> } {
  const keyOf = new Map(m.rows.map((r) => [nameOf(m, r), r.key]));
  const totals = new Map<string, number>();
  for (const r of m.rows) totals.set(nameOf(m, r), (totals.get(nameOf(m, r)) ?? 0) + Math.abs(r.value ?? 0));
  let series = m.by ? [...totals.entries()].sort((a, b) => (m.by === 'bucket' ? Number(b[0] === 'הכנסה') - Number(a[0] === 'הכנסה') : b[1] - a[1])).map(([k]) => k) : [m.name];
  // Only amounts can be added up into "other".
  const fold = series.length > 8 && m.empty !== null;
  if (series.length > 8) series = series.slice(0, fold ? 7 : 8);
  if (fold) series = [...series, 'אחר'];
  const data = m.months.map((mo) => {
    const row: Record<string, Cell> = { x: monthLabel(mo), _m: mo };
    for (const s of series) row[s] = m.empty;
    for (const r of m.rows.filter((x) => x.month === mo)) {
      const name = m.by ? nameOf(m, r) : m.name;
      const k = fold && !series.includes(name) ? 'אחר' : name;
      if (r.value !== null && series.includes(k)) row[k] = Math.round((((row[k] as number | null) ?? 0) + r.value) * 100) / 100;
    }
    return row;
  });
  return { data, series, keyOf };
}

const colorFor = (s: string, i: number, t: Theme) => (FIXED[s] ? t[FIXED[s]!.slice(4, -1) as '--s1'] : t.series[Math.min(7, i)]!);

/** What was clicked: the exact group keys behind the mark (a folded "other" has several; "no category" is [null]). */
export interface Picked { keys?: (string | null)[]; label?: string }

export function FinqlChart({ m, height = 240, onPick }: { m: MetricResult; height?: number; onPick?: (key: string | null, month: string | null, picked?: Picked) => void }) {
  const t = useTheme();
  const tap = useTapArm();
  const { byId } = useCategories();
  const pickBar = (series: string, shown: string[], d: unknown) => {
    const mo = (d as { payload?: { _m?: string } })?.payload?._m ?? null;
    // The folded series holds every group that did not get a bar of its own.
    const mine = m.rows.filter((r) => (series === 'אחר' && !m.rows.some((x) => nameOf(m, x) === 'אחר') ? !shown.includes(nameOf(m, r)) : nameOf(m, r) === series));
    const keys = m.by ? [...new Set(mine.map((r) => r.key))] : undefined;
    tap(`${series}|${mo}`, () => {}, () => onPick?.(keys?.length === 1 ? keys[0]! : null, mo, { keys, label: series }));
  };
  // Color follows the entity: top-level categories keep their own color everywhere.
  const entityColor = (key: string | null, i: number, name: string) => (m.by === 'parent_category' && key && byId.get(key)?.color) || (FIXED[name] ? colorFor(name, i, t) : t.series[Math.min(7, i)]!);
  const fmt = (v: number) => inUnit(v, m.unit);
  if (isEmptyMetric(m)) return <Empty icon="chart">אין נתונים לתקופה</Empty>;
  if (m.show === 'number' || (!m.by && !m.byMonth)) {
    return <div className="py-5 text-center"><span className="money text-[34px] font-bold tracking-tight">{fmt(m.total ?? 0)}</span>{m.target !== null && <div className="mt-1 text-xs text-muted">יעד {fmt(m.target)}</div>}</div>;
  }
  if (m.byMonth) {
    const { data, series, keyOf } = pivot(m);
    const stacked = series.length > 4;
    const lowest = Math.min(0, ...m.rows.map((r) => r.value ?? 0));
    const color = (s: string, i: number) => (s === 'אחר' && !keyOf.has(s) ? t['--text-muted'] : entityColor(keyOf.get(s) ?? null, i, s));
    const running = m.partialMonth && data.length > 1 ? data.findIndex((d) => d._m === m.partialMonth) : -1;
    // Names at equal steps, counted back from the last month.
    const step = Math.ceil(data.length / 6);
    const ticks = data.filter((_, i) => (data.length - 1 - i) % step === 0).map((d) => String(d.x));
    const title = (l: unknown) => <>{String(l)}{running >= 0 && l === data[running]!.x ? ' · עד היום' : ''}</>;
    // The running month is not a fall: its part of a line is dashed.
    const lines = running < 0 ? data : data.map((d, i) => {
      const row = { ...d };
      for (const s of series) { if (i >= running - 1 && i <= running) row[s + PARTIAL] = d[s]!; if (i === running) row[s] = null; }
      return row;
    });
    return (
      <div>
        <ResponsiveContainer width="100%" height={height}>
          {m.show === 'line' ? (
            <LineChart data={lines} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} style={{ cursor: onPick ? 'pointer' : undefined }} onClick={(st) => { const mo = data[Number(st?.activeTooltipIndex ?? -1)]?._m as string | undefined; if (mo) tap(`line|${mo}`, () => {}, () => onPick?.(null, mo, { label: monthLabel(mo) })); }}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="x" ticks={ticks} interval={0} tickLine={false} axisLine={false} />
              <YAxis tickFormatter={fmt} width={m.unit === 'money' ? 72 : 52} tickLine={false} axisLine={false} />
              <Tooltip content={<ChartTip fmt={fmt} labelFmt={title} />} cursor={{ stroke: t['--text-muted'], strokeOpacity: 0.5 }} />
              {lowest < 0 && <ReferenceLine y={0} stroke={t['--text-muted']} strokeOpacity={0.6} />}
              {m.target !== null && <ReferenceLine y={m.target} stroke={t['--text-muted']} strokeDasharray="4 4" />}
              {running >= 0 && series.map((s, i) => <Line key={s + PARTIAL} dataKey={s + PARTIAL} name={s} stroke={color(s, i)} strokeWidth={2} strokeDasharray="4 4" strokeOpacity={0.75} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />)}
              {series.map((s, i) => <Line key={s} dataKey={s} stroke={color(s, i)} strokeWidth={2} dot={{ r: 2.5, fill: color(s, i), strokeWidth: 0 }} activeDot={{ r: 5, stroke: t['--surface-1'], strokeWidth: 2 }} isAnimationActive={false} />)}
            </LineChart>
          ) : (
            <BarChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }} barGap={2} barCategoryGap="22%" stackOffset={stacked ? 'sign' : undefined}>
              <CartesianGrid vertical={false} />
              <XAxis dataKey="x" ticks={ticks} interval={0} tickLine={false} axisLine={false} />
              <YAxis tickFormatter={fmt} width={m.unit === 'money' ? 72 : 52} tickLine={false} axisLine={false} />
              <Tooltip content={<ChartTip fmt={fmt} labelFmt={title} />} cursor={{ fill: t['--surface-2'], fillOpacity: 0.6 }} />
              {lowest < 0 && <ReferenceLine y={0} stroke={t['--text-muted']} strokeOpacity={0.6} />}
              {m.target !== null && <ReferenceLine y={m.target} stroke={t['--text-muted']} strokeDasharray="4 4" />}
              {series.map((s, i) => <Bar key={s} dataKey={s} fill={color(s, i)} stackId={stacked ? 'a' : undefined} radius={stacked ? 0 : [4, 4, 0, 0]} maxBarSize={stacked ? 26 : 18} stroke={stacked ? t['--surface-1'] : undefined} strokeWidth={stacked ? 1 : 0} isAnimationActive={false} style={{ cursor: onPick ? 'pointer' : undefined }} onClick={(d) => pickBar(s, series, d)}>
                {running >= 0 && data.map((d, j) => <Mark key={String(d._m)} fillOpacity={j === running ? 0.5 : 1} />)}
              </Bar>)}
            </BarChart>
          )}
        </ResponsiveContainer>
        {series.length > 1 && <div className="mt-2"><Legend items={series.map((s, i) => ({ color: color(s, i), label: s }))} /></div>}
        {running >= 0 && <p className="mt-1.5 text-[11.5px] text-muted">{monthLabel(m.partialMonth!)} עוד לא הסתיים, ולכן הוא {m.show === 'line' ? 'מקווקו' : 'בהיר יותר'}.</p>}
      </div>
    );
  }
  const rows = m.rows.filter((r) => r.value !== null).map((r) => ({ name: nameOf(m, r), key: r.key, value: Math.round(r.value! * 100) / 100 }));
  // Days of the week have an order of their own.
  if (m.by === 'weekday') rows.sort((a, b) => Number(a.key) - Number(b.key));
  if (m.show === 'pie') {
    const slices = pieSlices(rows, (r, i) => entityColor(r.key, i, r.name), t['--text-muted']);
    return <Donut slices={slices} fmt={fmt} onPick={(x) => onPick?.(x.key, null, { keys: x.keys ?? [x.key], label: x.title ?? x.label })} />;
  }
  if (m.show === 'heatmap' && m.by === 'date') {
    const dates = rows.map((r) => String(r.key ?? r.name).slice(0, 10)).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
    // The whole month, from its first day, also when nothing was spent on it.
    const start = m.range?.start ?? dates[0]!, end = m.range?.end ?? dates.at(-1)!;
    return <CalendarHeat start={start} end={end} today={isoDay()} values={new Map(rows.map((r) => [String(r.key ?? r.name).slice(0, 10), r.value]))} onPick={onPick ? (d) => { const key = rows.find((r) => String(r.key ?? r.name).slice(0, 10) === d)?.key ?? d; onPick(key, null, { keys: [key], label: date(d) }); } : undefined} />;
  }
  // A list with bars: the name, the amount and the size together, also without a tap on the bar.
  const max = Math.max(...rows.map((r) => Math.abs(r.value))) || 1;
  const thick = m.show === 'bar';
  return (
    <div>
      {rows.map((r, i) => (
        <button key={String(r.key) + r.name} type="button" className="grid w-full grid-cols-[1fr_auto] items-center gap-x-3 border-b hairline py-2 text-start text-[13.5px] last:border-0 hover:text-primary" onClick={() => onPick?.(r.key, null, { keys: [r.key], label: r.name })}>
          <span className="truncate">{m.by === 'date' ? date(r.name) : r.name}</span><span className="money font-semibold">{fmt(r.value)}</span>
          <span className={`col-span-2 mt-1 overflow-hidden rounded-full surface-3 ${thick ? 'h-2' : 'h-1'}`}><span className="block h-full rounded-full" style={{ width: `${(Math.abs(r.value) / max) * 100}%`, background: r.value < 0 ? t['--s3'] : m.by === 'parent_category' ? entityColor(r.key, i, r.name) : t['--s1'] }} /></span>
        </button>
      ))}
    </div>
  );
}

/** "איך חושב": plain-language explanation + the exact ledger rows that produced the number (clickable). */
export function ExplainModal({ source, metricIndex = 0, keys, month, asOf = null, onClose }: { source: string; metricIndex?: number; keys?: (string | null)[] | null; month?: string | null; asOf?: string | null; onClose: () => void }) {
  const name = /metric\s+"([^"]+)"/.exec(source)?.[1];
  return <SliceSheet explain title={`איך חושב${name ? `: ${name}` : ''}`} source={source} metricIndex={metricIndex} keys={keys} month={month} asOf={asOf} onClose={onClose} />;
}
