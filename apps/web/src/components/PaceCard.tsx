/** How the month fills up, day by day, against how it usually does, and where it is heading. */
import { CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { ils } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Card } from './ui.tsx';
import { Legend, TipBox, useTheme } from './charts.tsx';

interface Pace { month: string; start: string; today: string | null; daysTotal: number; daysElapsed: number; actual: (number | null)[]; usual: (number | null)[]; projected: (number | null)[]; usualByNow: number | null; end: number | null; spent: number; months: number }

const dayOf = (start: string, i: number) => { const d = new Date(`${start}T12:00:00`); d.setDate(d.getDate() + i); return d; };

export function PaceCard({ month }: { month: string | null }) {
  const t = useTheme();
  const p = useApi<Pace>(`/api/stats/pace${month ? `?month=${month}` : ''}`).data;
  if (!p || (!p.spent && p.usualByNow === null)) return null;
  const data = p.actual.map((actual, i) => ({ i, actual, usual: p.usual[i], projected: p.projected[i] }));
  const label = (i: number) => dayOf(p.start, i).toLocaleDateString('he-IL', { day: 'numeric', month: 'numeric' });
  const diff = p.usualByNow === null ? null : p.spent - p.usualByNow;
  return (
    <Card title={p.today ? 'קצב ההוצאות החודש' : 'קצב ההוצאות בחודש הזה'}>
      <p className="-mt-1 mb-2 text-[13.5px] leading-relaxed text-secondary">
        {p.today ? 'עד היום' : 'בסך הכול'} הוצאת <b className="money text-primary">{ils(p.spent)}</b>
        {diff !== null && <>, {Math.abs(diff) < 50 ? 'כמו בדרך כלל' : <><b className="money text-primary">{ils(Math.abs(diff))}</b> {diff > 0 ? 'יותר' : 'פחות'} מהרגיל{p.today ? ' ליום הזה בחודש' : ''}</>}</>}.
        {p.today && p.end !== null && <> צפי לסוף החודש: <b className="money text-primary">{ils(p.end)}</b>.</>}
      </p>
      <ResponsiveContainer width="100%" height={230}>
        <ComposedChart data={data} margin={{ top: 8, right: 8, bottom: 0, left: 0 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="i" tickFormatter={label} tickLine={false} axisLine={false} minTickGap={26} />
          <YAxis tickFormatter={(v) => ils(v)} width={72} tickLine={false} axisLine={false} />
          <Tooltip cursor={{ stroke: t['--text-muted'], strokeOpacity: 0.5 }} content={({ active, payload }) => {
            const d = active ? (payload?.[0]?.payload as (typeof data)[number] | undefined) : undefined;
            if (!d) return null;
            return <TipBox title={dayOf(p.start, d.i).toLocaleDateString('he-IL', { weekday: 'short', day: 'numeric', month: 'numeric' })} rows={[
              ...(d.actual !== null ? [{ color: t['--s2'], label: 'הוצאת עד היום הזה', value: ils(d.actual) }] : d.projected !== null && d.projected !== undefined ? [{ color: t['--s2'], label: 'צפי', value: ils(d.projected) }] : []),
              ...(d.usual !== null && d.usual !== undefined ? [{ color: t['--text-muted'], label: 'בדרך כלל', value: ils(d.usual) }] : [])]} />;
          }} />
          <Line dataKey="usual" stroke={t['--text-muted']} strokeWidth={2} dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
          <Line dataKey="projected" stroke={t['--s2']} strokeWidth={2} strokeDasharray="4 4" dot={false} activeDot={{ r: 4 }} isAnimationActive={false} />
          <Line dataKey="actual" stroke={t['--s2']} strokeWidth={2.5} dot={false} activeDot={{ r: 5, stroke: t['--surface-1'], strokeWidth: 2 }} isAnimationActive={false} />
        </ComposedChart>
      </ResponsiveContainer>
      <div className="mt-2"><Legend items={[{ color: t['--s2'], label: 'בפועל' }, ...(p.today && p.end !== null ? [{ color: t['--s2'], label: 'צפי', dashed: true }] : []), ...(p.months ? [{ color: t['--text-muted'], label: `בדרך כלל (${p.months} חודשים קודמים)` }] : [])]} /></div>
      {p.today && p.end !== null && <p className="mt-1.5 text-[11.5px] text-muted">הצפי: מה שהוצאת עד היום, ועוד מה שבדרך כלל יורד מהיום הזה ועד סוף החודש (כולל חיובים קבועים שעוד לא ירדו).</p>}
    </Card>
  );
}
