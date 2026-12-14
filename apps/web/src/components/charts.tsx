/**
 * Chart kit. Colors come from the validated palette tokens (re-read when the theme flips),
 * categorical hues are assigned in fixed order, status colors are reserved, every chart has a hover layer.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Area, AreaChart, CartesianGrid, ReferenceDot, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ils, isoDay } from '../lib/format.ts';
import { pieTotals } from '../lib/pie.ts';

const VARS = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8', '--seq-1', '--seq-2', '--seq-3', '--seq-4', '--seq-5', '--seq-6', '--good', '--warning', '--serious', '--critical', '--surface-1', '--surface-2', '--surface-3', '--text-primary', '--text-secondary', '--text-muted', '--line', '--line-2', '--brand-a', '--brand-b'] as const;
export type Theme = Record<(typeof VARS)[number], string> & { series: string[]; seq: string[]; dark: boolean };

function readTheme(): Theme {
  const cs = getComputedStyle(document.documentElement);
  const t = Object.fromEntries(VARS.map((v) => [v, cs.getPropertyValue(v).trim()])) as unknown as Theme;
  t.series = ['--s1', '--s2', '--s3', '--s4', '--s5', '--s6', '--s7', '--s8'].map((k) => t[k as '--s1']);
  t.seq = ['--seq-1', '--seq-2', '--seq-3', '--seq-4', '--seq-5', '--seq-6'].map((k) => t[k as '--seq-1']);
  t.dark = document.documentElement.classList.contains('dark');
  return t;
}

/** Resolved token colors; re-renders when the light/dark class changes. */
export function useTheme(): Theme {
  const [t, setT] = useState<Theme>(readTheme);
  useEffect(() => {
    const mo = new MutationObserver(() => setT(readTheme()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => mo.disconnect();
  }, []);
  return t;
}

/** Categorical color for the i-th entity (fixed order, folds past 8 into the last slot = "אחר"). */
export const seriesVar = (i: number): string => `var(--s${Math.min(8, i + 1)})`;

export function TipBox({ title, rows, extra }: { title?: ReactNode; rows: { color?: string; label: ReactNode; value: ReactNode }[]; extra?: ReactNode }) {
  return (
    <div className="min-w-[150px] rounded-xl border px-3 py-2 text-[12.5px] shadow-2xl" style={{ background: 'var(--surface-3)', borderColor: 'var(--line-2)', color: 'var(--text-primary)' }}>
      {title && <div className="mb-1 text-[11.5px] text-muted">{title}</div>}
      {rows.map((r, i) => <div key={i} className="flex justify-between gap-4"><span className="flex items-center gap-1.5">{r.color && <i className="inline-block size-2 rounded-[2px]" style={{ background: r.color }} />}{r.label}</span><b className="money">{r.value}</b></div>)}
      {extra}
    </div>
  );
}

/** The dashed part of a line (the month still running) is a series of its own, named like the solid one plus this. */
export const PARTIAL = '\u0000running';

/** Recharts tooltip content in the design system. */
export function ChartTip({ active, payload, label, fmt = (v: number) => ils(v), labelFmt }: { active?: boolean; payload?: { name?: string; dataKey?: unknown; value?: number; color?: string; payload?: Record<string, unknown> }[]; label?: unknown; fmt?: (v: number) => string; labelFmt?: (l: unknown) => ReactNode }) {
  if (!active || !payload?.length) return null;
  return <TipBox title={labelFmt ? labelFmt(label) : (label as ReactNode)} rows={payload.filter((p) => p.value !== undefined && p.value !== null && !(String(p.dataKey).endsWith(PARTIAL) && payload.some((x) => x.value !== null && x.value !== undefined && `${x.dataKey}${PARTIAL}` === p.dataKey))).map((p) => ({ color: p.color, label: p.name, value: fmt(Number(p.value)) }))} />;
}

/**
 * Touch vs mouse: with a mouse, hover shows the preview and a click opens. On a touch screen (no hover) the
 * first tap shows the preview and a second tap on the same mark opens it.
 */
export function useTapArm() {
  const [armed, setArmed] = useState<string | null>(null);
  const touch = () => typeof window !== 'undefined' && !!window.matchMedia?.('(hover: none)').matches;
  return (id: string, preview: () => void, open: () => void) => {
    if (touch() && armed !== id) { setArmed(id); preview(); return; }
    setArmed(null);
    open();
  };
}

/** Floating HTML tooltip for hand-made SVG marks. */
export function useFloatTip() {
  const [tip, setTip] = useState<{ x: number; y: number; node: ReactNode } | null>(null);
  const el = tip ? <div className="pointer-events-none fixed z-[70]" style={{ left: tip.x, top: tip.y, transform: 'translate(-50%, calc(-100% - 12px))' }}>{tip.node}</div> : null;
  return { el, show: (e: { clientX: number; clientY: number }, node: ReactNode) => setTip({ x: e.clientX, y: e.clientY, node }), hide: () => setTip(null) };
}

export function Sparkline({ data, color, height = 34 }: { data: number[]; color: string; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(200);
  useEffect(() => { const ro = new ResizeObserver((e) => setW(e[0]!.contentRect.width || 200)); if (ref.current) ro.observe(ref.current); return () => ro.disconnect(); }, []);
  if (data.length < 2) return <div ref={ref} style={{ height }} />;
  const mn = Math.min(...data), mx = Math.max(...data);
  const x = (i: number) => (i / (data.length - 1)) * w;
  const y = (v: number) => 3 + (1 - (v - mn) / (mx - mn || 1)) * (height - 6);
  const d = data.map((v, i) => `${i ? 'L' : 'M'}${x(i)},${y(v)}`).join('');
  return (
    <div ref={ref} className="mt-2" style={{ height }}>
      <svg className="chart" width={w} height={height} viewBox={`0 0 ${w} ${height}`}>
        <path d={`${d}L${w},${height}L0,${height}Z`} fill={color} fillOpacity={0.12} />
        <path d={d} fill="none" stroke={color} strokeWidth={2} strokeLinejoin="round" />
        <circle cx={x(data.length - 1)} cy={y(data.at(-1)!)} r={3.5} fill={color} stroke="var(--surface-1)" strokeWidth={2} />
      </svg>
    </div>
  );
}

export interface DonutSlice { key: string | null; label: string; value: number; color: string; keys?: (string | null)[]; title?: string }

/** Donut with a 2px surface gap between segments, center total, legend table beside it. */
export function Donut({ slices, size = 170, centerLabel = 'סה״כ', fmt = (v: number) => ils(v), onPick }: { fmt?: (v: number) => string; slices: DonutSlice[]; size?: number; centerLabel?: string; onPick?: (slice: DonutSlice) => void }) {
  const tip = useFloatTip();
  const tap = useTapArm();
  const [hover, setHover] = useState<number | null>(null);
  const { net, gross: tot } = pieTotals(slices.map((x) => x.value));
  const hasCredit = slices.some((x) => x.value < 0);
  const c = size / 2, R = size / 2 - 6, r = R * 0.69;
  let a0 = -Math.PI / 2;
  const p = (rad: number, a: number) => `${c + rad * Math.cos(a)},${c + rad * Math.sin(a)}`;
  return (
    <div className="grid items-center gap-5 sm:grid-cols-[auto_1fr]">
      <svg className="chart mx-auto" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label="פילוח">
        {tot > 0 && slices.map((s, i) => {
          if (s.value <= 0) return null; // a credit has no slice – it is listed below and lowers the total
          const frac = Math.max(0, s.value) / tot;
          const a1 = a0 + frac * Math.PI * 2 - (frac >= 1 ? 0.0001 : 0);
          const large = a1 - a0 > Math.PI ? 1 : 0;
          const d = `M${p(R, a0)}A${R},${R} 0 ${large} 1 ${p(R, a1)}L${p(r, a1)}A${r},${r} 0 ${large} 0 ${p(r, a0)}Z`;
          a0 = a1;
          return <path key={i} d={d} fill={s.color} stroke="var(--surface-1)" strokeWidth={2} strokeLinejoin="round" style={{ transform: hover === i ? 'scale(1.035)' : undefined, transformOrigin: `${c}px ${c}px`, transition: 'transform .15s', cursor: onPick ? 'pointer' : undefined }}
            onMouseMove={(e) => { setHover(i); tip.show(e, <TipBox rows={[{ color: s.color, label: s.label, value: fmt(s.value) }]} extra={<div className="text-[11.5px] text-muted">{Math.round(frac * 100)}% מהסה״כ{onPick ? ' · לחץ לתנועות' : ''}</div>} />); }}
            onMouseLeave={() => { setHover(null); tip.hide(); }}
            onClick={(e) => tap(`s${i}`, () => { setHover(i); tip.show(e, <TipBox rows={[{ color: s.color, label: s.label, value: fmt(s.value) }]} extra={<div className="text-[11.5px] text-muted">{Math.round(frac * 100)}% · הקש שוב לתנועות</div>} />); }, () => { tip.hide(); onPick?.(s); })} />;
        })}
        <text x={c} y={c - 2} textAnchor="middle" fill="var(--text-primary)" fontSize={size * 0.11} fontWeight={700} fontFamily="Rubik Variable, Rubik">{fmt(net)}</text>
        <text x={c} y={c + size * 0.1} textAnchor="middle" fill="var(--text-muted)" fontSize={11}>{hasCredit ? 'נטו, אחרי זיכויים' : centerLabel}</text>
      </svg>
      <div>
        {slices.map((s, i) => (
          <button key={i} type="button" onClick={() => onPick?.(s)} onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)} className={`grid w-full grid-cols-[12px_1fr_auto_auto] items-center gap-2.5 border-b hairline py-[7px] text-start text-[13.5px] last:border-0 ${hover === i ? 'text-primary' : ''}`}>
            <i className="size-2.5 rounded-[3px]" style={{ background: s.color }} /><span className="truncate">{s.label}</span>
            <span className="num w-9 text-start text-[12px] text-muted">{s.value < 0 ? 'זיכוי' : `${tot ? Math.round((s.value / tot) * 100) : 0}%`}</span><b className="money" style={s.value < 0 ? { color: 'var(--good-ink)' } : undefined}>{fmt(s.value)}</b>
          </button>
        ))}
      </div>
      {tip.el}
    </div>
  );
}

/** Calendar heatmap (single sequential hue, log-scaled) for one financial month. */
export function CalendarHeat({ start, end, values, today, onPick }: { start: string; end: string; values: Map<string, number>; today: string; onPick?: (date: string) => void }) {
  const tip = useFloatTip();
  const tap = useTapArm();
  const t = useTheme();
  const days: string[] = [];
  for (let d = new Date(`${start}T12:00:00`); d <= new Date(`${end}T12:00:00`); d.setDate(d.getDate() + 1)) days.push(isoDay(d));
  const lead = new Date(`${start}T12:00:00`).getDay();
  const max = Math.max(1, ...values.values());
  const step = (v: number) => Math.min(5, Math.floor((Math.log10(v + 1) / Math.log10(max + 1)) * 6));
  return (
    <div>
      <div className="grid grid-cols-7 gap-[5px]">
        {['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'].map((d) => <div key={d} className="text-center text-[11px] text-muted">{d}</div>)}
        {Array.from({ length: lead }, (_, i) => <div key={`l${i}`} />)}
        {days.map((d) => {
          const v = values.get(d) ?? 0;
          const future = d > today;
          const box = (hint: string) => <TipBox title={`${d.slice(8)}.${d.slice(5, 7)}`} rows={[{ label: v < 0 ? 'זיכוי נטו' : 'הוצאה', value: future ? '—' : ils(v) }]} extra={v && onPick ? <div className="text-[11px] text-muted">{hint}</div> : undefined} />;
          return <div key={d} role={onPick && v ? 'button' : undefined} className={`aspect-square rounded-[7px] ${onPick && v ? 'cursor-pointer transition hover:scale-[1.08]' : ''}`} style={{ background: v > 0 ? t.seq[step(v)] : v < 0 ? 'color-mix(in oklab, var(--good) 35%, var(--surface-3))' : 'var(--surface-3)', opacity: future ? 0.35 : 1, outline: d === today ? '2px solid var(--brand-a)' : undefined, outlineOffset: 1 }}
            onMouseMove={(e) => tip.show(e, box('לחץ לתנועות של היום'))} onMouseLeave={tip.hide}
            onClick={(e) => { if (!onPick || !v) return; tap(d, () => tip.show(e, box('הקש שוב לתנועות')), () => { tip.hide(); onPick(d); }); }} />;
        })}
      </div>
      <div className="mt-3 flex items-center justify-between text-[12px] text-muted"><span>פחות</span><span className="flex gap-1">{t.seq.map((c) => <i key={c} className="inline-block size-3.5 rounded" style={{ background: c }} />)}</span><span>יותר</span></div>
      {tip.el}
    </div>
  );
}

export interface ForecastDay { date: string; balance: number; events: { date: string; amount: number; label: string; source: string }[] }

/** Step-area balance forecast: danger zone under 0, overdraft line, event markers, low point ring. */
export function ForecastChart({ days, height = 230, overdraft, compact = false }: { days: ForecastDay[]; height?: number; overdraft?: number; compact?: boolean }) {
  const t = useTheme();
  const data = useMemo(() => days.map((d) => ({ x: d.date, balance: d.balance / 100, events: d.events })), [days]);
  if (!data.length) return null;
  const vals = data.map((d) => d.balance);
  const min = Math.min(...vals, 0), max = Math.max(...vals, 0);
  const zeroOff = max === min ? 0 : Math.max(0, Math.min(1, max / (max - min)));
  const low = data.reduce((a, b) => (b.balance < a.balance ? b : a), data[0]!);
  const gid = compact ? 'fcm' : 'fc';
  const evColor = (src: string) => (src === 'income' || src === 'income_estimate' || src === 'avg_income' ? t['--s3'] : src === 'card' || src === 'card_estimate' ? t['--s2'] : t['--text-muted']);
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={compact ? { top: 6, right: 4, bottom: 0, left: 4 } : { top: 14, right: 8, bottom: 0, left: 0 }}>
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={t['--s1']} stopOpacity={0.38} />
            <stop offset={`${zeroOff * 100}%`} stopColor={t['--s1']} stopOpacity={0.06} />
            <stop offset={`${zeroOff * 100}%`} stopColor={t['--critical']} stopOpacity={0.28} />
            <stop offset="100%" stopColor={t['--critical']} stopOpacity={0.32} />
          </linearGradient>
        </defs>
        {!compact && <CartesianGrid vertical={false} />}
        <XAxis dataKey="x" hide={compact} tickFormatter={(v: string) => `${Number(v.slice(8))}.${Number(v.slice(5, 7))}`} tickLine={false} axisLine={false} minTickGap={28} />
        <YAxis hide={compact} tickFormatter={(v) => ils(v)} width={72} tickLine={false} axisLine={false} domain={[(dmin: number) => Math.min(dmin, overdraft ? -overdraft : 0) * 1.08 - 200, 'auto']} />
        <Tooltip cursor={{ stroke: t['--text-muted'], strokeOpacity: 0.6 }} content={({ active, payload }) => {
          if (!active || !payload?.length) return null;
          const p = payload[0]!.payload as (typeof data)[number];
          return <TipBox title={new Date(`${p.x}T12:00:00`).toLocaleDateString('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric' })} rows={[{ color: t['--s1'], label: 'יתרה צפויה', value: ils(p.balance) }, ...p.events.map((e) => ({ label: <span className="text-secondary">{e.label}</span>, value: ils(e.amount / 100) }))]} />;
        }} />
        <ReferenceLine y={0} stroke={t['--critical']} strokeDasharray="5 5" strokeWidth={1.5} />
        {overdraft ? <ReferenceLine y={-overdraft} stroke={t['--critical']} strokeOpacity={0.6} label={compact ? undefined : { value: 'סוף המסגרת', position: 'insideBottomLeft', fill: t['--text-muted'], fontSize: 11 }} /> : null}
        <Area dataKey="balance" type="stepAfter" stroke={t['--s1']} strokeWidth={2} fill={`url(#${gid}-fill)`} isAnimationActive={false}
          dot={(props: { cx?: number; cy?: number; payload?: (typeof data)[number]; index?: number }) => {
            const ev = props.payload?.events ?? [];
            if (!ev.length || props.cx === undefined || props.cy === undefined) return <g key={props.index} />;
            const main = ev.reduce((a, b) => (Math.abs(b.amount) > Math.abs(a.amount) ? b : a), ev[0]!);
            return <circle key={props.index} cx={props.cx} cy={props.cy} r={compact ? 3.5 : 5} fill={evColor(main.source)} stroke={t['--surface-1']} strokeWidth={2} />;
          }} />
        <ReferenceDot x={low.x} y={low.balance} r={compact ? 5 : 7} fill="none" stroke={low.balance < 0 ? t['--critical'] : t['--text-muted']} strokeWidth={2}
          label={compact ? undefined : { value: `שפל ${ils(low.balance)}`, position: 'bottom', fill: low.balance < 0 ? t['--critical'] : t['--text-secondary'], fontSize: 12, fontWeight: 600 }} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

export function Legend({ items }: { items: { color: string; label: ReactNode; dashed?: boolean }[] }) {
  return <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-[12.5px] text-secondary">{items.map((i, k) => <span key={k} className="inline-flex items-center gap-1.5"><i className="inline-block size-2.5 rounded-[3px]" style={i.dashed ? { border: `1.5px dashed ${i.color}` } : { background: i.color }} />{i.label}</span>)}</div>;
}
