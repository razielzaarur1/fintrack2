/** "איך חושב": the calculation with the real numbers, step by step. */
import { ils, inUnit, type Unit } from '../lib/format.ts';

export interface Calc {
  filter: string | null; rowsInPeriod: number; rowsMatched: number; result: number | null; unit: Unit; selected: boolean; partsBy: string | null; groupBy: string | null;
  months: string[] | null; from: string | null; to: string | null;
  formula: ({ t: 'step'; i: number } | { t: 'num'; v: number } | { t: 'op'; v: string })[];
  steps: { letter: string; title: string; condition: string | null; fn: string; money: boolean; value: number | null; rows: number; plus: { sum: number; count: number }; minus: { sum: number; count: number };
    parts: { key: string | null; label: string | null; value: number; count: number }[]; otherParts: { count: number; value: number } | null; average: { sum: number; count: number } | null }[];
  groups: { label: string | null; month: string | null; values: (number | null)[]; result: number | null }[];
}

const monthName = (m: string) => new Date(`${m}-15`).toLocaleDateString('he-IL', { month: 'short', year: 'numeric' });
const plain = (v: number) => v.toLocaleString('he-IL', { maximumFractionDigits: 2 });
const show = (v: number | null, money: boolean) => (v === null ? 'אין ערך' : money ? ils(v) : plain(v));
const OPS: Record<string, string> = { '/': '÷', '*': '×', '-': '−', '+': '+' };
const PARTS_HE: Record<string, string> = { category: 'לפי קטגוריה', merchant: 'לפי בית עסק', account: 'לפי חשבון' };
const GROUP_HE: Record<string, string> = { category: 'קטגוריה', parent_category: 'קטגוריה ראשית', merchant: 'בית עסק', account: 'חשבון', month: 'חודש', date: 'יום', weekday: 'יום בשבוע', trip: 'טיול', essentiality: 'הכרחיות', bucket: 'סוג', is_fixed: 'קבוע', is_savings: 'חיסכון' };

function Num({ children }: { children: string }) { return <bdi dir="ltr" className="num">{children}</bdi>; }

function Title({ n, children }: { n: number; children: string }) {
  return <h4 className="mb-1.5 mt-4 flex items-center gap-2 text-[13.5px] font-semibold"><span className="grid size-5 shrink-0 place-items-center rounded-full tint-brand text-[11px]">{n}</span>{children}</h4>;
}

export function CalcView({ calc }: { calc: Calc }) {
  const symbols = calc.steps.length > 1 || calc.formula.length > 1;
  const written = (values: boolean) => calc.formula.map((t) => (t.t === 'op' ? OPS[t.v] ?? t.v : t.t === 'num' ? plain(t.v) : values ? show(calc.steps[t.i]!.value, calc.steps[t.i]!.money) : calc.steps[t.i]!.letter)).join(' ');
  const period = calc.months?.length ? (calc.months.length === 1 ? monthName(calc.months[0]!) : `${calc.months.length} חודשים: ${monthName([...calc.months].sort()[0]!)} עד ${monthName([...calc.months].sort().at(-1)!)}`)
    : calc.from || calc.to ? `${calc.from ?? 'ההתחלה'} עד ${calc.to ?? 'היום'}` : 'כל ההיסטוריה';
  return (
    <div className="text-[13px]">
      <Title n={1}>מה נכנס לחישוב</Title>
      <div className="space-y-0.5 text-secondary">
        <div>תקופה: {period}{calc.selected ? ' · רק הקבוצה שלחצת עליה' : ''}</div>
        {calc.filter && <div>סינון: {calc.filter}</div>}
        <div>{calc.rowsMatched.toLocaleString('he-IL')} שורות נכנסו{calc.rowsInPeriod > calc.rowsMatched ? ` מתוך ${calc.rowsInPeriod.toLocaleString('he-IL')} בתקופה (השאר לא עברו את הסינון)` : ''}</div>
      </div>

      <Title n={2}>{calc.steps.length > 1 ? 'כל רכיב בנפרד' : 'החישוב'}</Title>
      <div className="space-y-2">{calc.steps.map((s) => {
        const top = Math.max(1, ...s.parts.map((p) => Math.abs(p.value)));
        return (
          <div key={s.letter} className="rounded-2xl border hairline p-3">
            <div className="flex items-baseline justify-between gap-2"><span className="font-semibold">{symbols ? `${s.letter} = ` : ''}{s.title}</span><span className="text-[17px] font-bold"><Num>{show(s.value, s.money)}</Num></span></div>
            {s.condition && <div className="text-xs text-muted">רק: {s.condition}</div>}
            {s.fn === 'sum' && s.minus.count > 0 && s.plus.count > 0 && (
              <div className="mt-1.5 rounded-xl surface-2 p-2">
                <div className="flex justify-between gap-2"><span>{s.plus.count} שורות שמוסיפות</span><Num>{show(s.plus.sum, s.money)}</Num></div>
                <div className="flex justify-between gap-2"><span>{s.minus.count} שורות שמקטינות (זיכויים, החזרים)</span><Num>{show(s.minus.sum, s.money)}</Num></div>
                <div className="mt-1 flex justify-between gap-2 border-t hairline pt-1 font-semibold"><span>יחד</span><Num>{show(s.value, s.money)}</Num></div>
              </div>
            )}
            {s.fn === 'sum' && !(s.minus.count > 0 && s.plus.count > 0) && <div className="text-xs text-muted">חיבור של {s.rows} שורות</div>}
            {s.average && <div className="mt-1">סה״כ <Num>{show(s.average.sum, s.money)}</Num> חלקי {s.average.count} = <Num>{show(s.value, s.money)}</Num></div>}
            {(s.fn === 'median' || s.fn === 'min' || s.fn === 'max') && <div className="text-xs text-muted">{s.fn === 'median' ? `הערך האמצעי מתוך ${s.rows} שורות מסודרות לפי גודל` : `מתוך ${s.rows} שורות`}</div>}
            {s.parts.length > 1 && (
              <div className="mt-2">
                <div className="mb-0.5 text-xs text-muted">מאיפה זה מגיע ({PARTS_HE[calc.partsBy ?? ''] ?? ''})</div>
                {s.parts.map((p) => (
                  <div key={p.key ?? 'none'} className="py-0.5">
                    <div className="flex justify-between gap-3"><span className="truncate">{p.label ?? 'ללא'} <span className="text-muted">· {p.count}</span></span><Num>{show(p.value, s.money)}</Num></div>
                    <div className="h-1 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${(Math.abs(p.value) / top) * 100}%`, background: p.value < 0 ? 'var(--good)' : 'var(--brand-a)' }} /></div>
                  </div>
                ))}
                {s.otherParts && <div className="flex justify-between gap-3 py-0.5 text-muted"><span>עוד {s.otherParts.count} קטנים יותר</span><Num>{show(s.otherParts.value, s.money)}</Num></div>}
              </div>
            )}
          </div>
        );
      })}</div>

      {symbols && (
        <>
          <Title n={3}>הנוסחה עם המספרים שלך</Title>
          <div className="space-y-1 rounded-2xl p-3" style={{ background: 'color-mix(in oklab, var(--brand-a) 8%, var(--surface-1))' }}>
            <div dir="ltr" className="text-start font-semibold">{written(false)}</div>
            <div dir="ltr" className="break-words text-start">= {written(true)}</div>
            <div dir="ltr" className="text-start text-[18px] font-bold">= {calc.result === null ? 'אין ערך' : inUnit(calc.result, calc.unit)}</div>
            {calc.result === null && <div className="text-xs text-muted">אין תוצאה: אחד הרכיבים ריק, או שמחלקים באפס.</div>}
          </div>
        </>
      )}

      {calc.groups.length > 1 && (
        <>
          <Title n={symbols ? 4 : 3}>{`לפי ${[calc.groupBy ? GROUP_HE[calc.groupBy] ?? '' : '', calc.groups.some((g) => g.month) ? 'חודש' : ''].filter(Boolean).join(' ו')} – כל שורה מחושבת בנפרד`}</Title>
          <div className="max-h-80 overflow-auto rounded-2xl border hairline">
            <table className="data !text-[12.5px]">
              <thead><tr><th />{symbols && calc.steps.map((s) => <th key={s.letter}>{s.letter}</th>)}<th>תוצאה</th></tr></thead>
              <tbody>{calc.groups.map((g, i) => (
                <tr key={i}><td>{[g.label ?? (calc.groupBy ? 'ללא' : ''), g.month ? monthName(g.month) : ''].filter(Boolean).join(' · ')}</td>{symbols && g.values.map((v, j) => <td key={j}><Num>{show(v, calc.steps[j]!.money)}</Num></td>)}<td className="font-semibold"><Num>{g.result === null ? 'אין ערך' : inUnit(g.result, calc.unit)}</Num></td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
