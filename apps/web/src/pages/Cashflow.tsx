import { useState } from 'react';
import { patch, post } from '../lib/api.ts';
import { date, ils } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { Badge, Card, Empty, Field, Modal, Money, Segmented, Spinner, Tabs } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { ForecastChart, Legend } from '../components/charts.tsx';
import { Icon } from '../components/icons.tsx';
import { TxnListSheet } from '../components/TxnListSheet.tsx';

interface Forecast { accountId: string; days: { date: string; balance: number; events: { date: string; amount: number; label: string; source: string }[] }[]; lowest: { date: string; balance: number; causes: { label: string; amount: number }[] }; alerts: { type: string; message: string; daysUntil: number }[]; stale: boolean }
interface Rec { id: string; name: string | null; kind: string; direction: string; day_of_month: number; amount_typical: string; amount_min: string | null; amount_max: string | null; status: string; source: string; account_name: string | null; includedInCard: boolean; paidThisMonth: { date: string; amount: string } | null; history: { date: string; amount: string }[] | null; alert_days_before: number | null }
interface Inc { id: string; name: string | null; day_from: number; day_to: number; amount_typical: string; confidence: string; status: string; last_seen_date: string | null }

export function CashflowPage() {
  const [tab, setTab] = useState<'forecast' | 'recurring' | 'income'>('forecast');
  return (
    <div>
      <PageTitle>תזרים וחיובים קבועים</PageTitle>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'forecast', label: 'תחזית' }, { id: 'recurring', label: 'חיובים קבועים' }, { id: 'income', label: 'הכנסות צפויות' }]} />
      {tab === 'forecast' && <ForecastTab />}
      {tab === 'recurring' && <RecurringTab />}
      {tab === 'income' && <IncomeTab />}
    </div>
  );
}

function ForecastTab() {
  // Same horizon as the home screen (remembered).
  const [horizon, setHorizon] = useState<string>(() => localStorage.getItem('ft_horizon') ?? '30');
  const f = useApi<Forecast[]>(`/api/forecast?days=${horizon}`);
  const accounts = useApi<{ id: string; displayName: string; overdraftLimit: number; lowBalanceThreshold: number | null }[]>('/api/accounts');
  if (!f.data) return <Spinner />;
  if (!f.data.length) return <Empty>אין עדיין חשבון עו"ש עם יתרה. אחרי הסריקה הראשונה תופיע כאן תחזית.</Empty>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm font-semibold">טווח התחזית</span><Segmented value={horizon} onChange={(v) => { setHorizon(v); localStorage.setItem('ft_horizon', v); }} options={[{ id: '7', label: '7 ימים' }, { id: '30', label: '30 ימים' }, { id: '60', label: '60 ימים' }, { id: '90', label: '90 ימים' }, { id: '180', label: 'חצי שנה' }]} /></div>
      <p className="text-sm text-muted">התחזית שמרנית: חיובים בתאריך המוקדם, הכנסה (משכורת) בתאריך המאוחר הרגיל שלה. חיוב אשראי מכוסה במשכורת רק אם היא אמורה להיכנס לפניו. הכל על היתרה האמיתית (בלי מסגרת). הקו כולל גם הערכות לפי ממוצע. האזהרות האדומות מתעלמות מהוצאות משוערות, ולכן אף פעם אינן חמורות מהקו.</p>
      {f.data.map((fc) => {
        const acc = accounts.data?.find((a) => a.id === fc.accountId);
                return (
          <Card key={fc.accountId} title={acc?.displayName ?? 'עו"ש'} actions={fc.stale ? <Badge tone="amber">יתרה מהסריקה האחרונה</Badge> : null}>
            {fc.alerts.map((a, i) => <div key={i} className="alert-critical mb-2 flex items-center gap-2 p-2.5 text-sm"><Icon name="alert" size={16} style={{ color: 'var(--critical)' }} />{a.message}</div>)}
            <ForecastChart days={fc.days} overdraft={acc?.overdraftLimit || undefined} height={260} />
            <div className="mt-1"><Legend items={[{ color: 'var(--s1)', label: 'יתרה צפויה' }, { color: 'var(--critical)', label: 'קו אפס', dashed: true }, { color: 'var(--s3)', label: 'הכנסה צפויה' }, { color: 'var(--s2)', label: 'חיוב כרטיס' }, { color: 'var(--text-muted)', label: 'קבוע / תשלום / הוצאה ממוצעת' }]} /></div>
            <div className="mt-2 text-sm">שפל צפוי: <Money value={fc.lowest.balance / 100} colored /> ב-{date(fc.lowest.date)}{fc.lowest.causes.length > 0 && <span className="text-muted"> · בגלל: {fc.lowest.causes.map((c) => `${c.label} ${ils(c.amount / 100)}`).join(', ')}</span>}</div>
            <details className="mt-2 text-sm"><summary className="cursor-pointer text-muted">כל האירועים הצפויים</summary>
              <table className="data mt-2"><tbody>{fc.days.flatMap((d) => d.events).map((e, i) => <tr key={i}><td>{date(e.date)}</td><td>{e.label}</td><td><Badge>{({ card: 'כרטיס', installment: 'תשלום', recurring: 'קבוע', income: 'הכנסה', check: 'צ\'ק', manual: 'ידני', card_estimate: 'הערכה', income_estimate: 'הכנסה (הערכה)', avg_income: 'הכנסה (ממוצע)', avg_expense: 'הוצאה (ממוצע)' } as Record<string, string>)[e.source]}</Badge></td><td><Money value={e.amount / 100} colored /></td></tr>)}</tbody></table>
            </details>
          </Card>
        );
      })}
    </div>
  );
}

function RecurringTab() {
  const r = useApi<Rec[]>('/api/recurring');
  const [add, setAdd] = useState(false);
  const [show, setShow] = useState<Rec | null>(null);
  const fb = useFeedback();
  const setStatus = async (id: string, status: string) => { await patch(`/api/recurring/${id}`, { status }); r.reload(); };
  if (!r.data) return <Spinner />;
  const active = r.data.filter((x) => x.status === 'active');
  const total = active.filter((x) => x.direction === 'debit').reduce((s, x) => s + Number(x.amount_typical), 0);
  const paid = active.filter((x) => x.direction === 'debit' && x.paidThisMonth).reduce((s, x) => s + Math.abs(Number(x.paidThisMonth!.amount)), 0);
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Card><div className="text-xs text-muted">קבועים לחודש</div><div className="text-xl font-semibold"><Money value={total} /></div></Card>
        <Card><div className="text-xs text-muted">ירדו כבר</div><div className="text-xl font-semibold"><Money value={paid} /></div></Card>
        <Card><div className="text-xs text-muted">נשארו החודש</div><div className="text-xl font-semibold"><Money value={Math.max(0, total - paid)} /></div></Card>
        <Card><div className="text-xs text-muted">ממתינים לאישור</div><div className="text-xl font-semibold">{r.data.filter((x) => x.status === 'pending').length}</div></Card>
      </div>
      <Card title="חיובים קבועים" actions={!MEMBER && <button className="btn-primary" onClick={() => setAdd(true)}>+ ידני (צ'ק, הו"ק, הלוואה)</button>}>
        <p className="mb-2 text-xs text-muted">{MEMBER ? 'לחיצה על שורה מציגה את כל התנועות לפי חודש ואת השינויים במחיר.' : 'לחץ על שורה לכל התנועות לפי חודש, ההתראות והשינויים במחיר. מתריע על: עליית מחיר, חיוב שלא ירד, סכום חריג, "אולי הסתיים".'} מנויים בכרטיס מסומנים "כלול בכרטיס" ולא נספרים שוב בתחזית.</p>
        <div className="overflow-auto">
          <table className="data">
            <thead><tr><th>שם</th><th>חשבון</th><th>יום</th><th>סכום</th><th>החודש</th><th>6 חודשים</th><th>סטטוס</th>{!MEMBER && <th />}</tr></thead>
            <tbody>{r.data.map((x) => (
              <tr key={x.id} className="cursor-pointer hover:surface-2" onClick={(e) => { if ((e.target as HTMLElement).closest('button')) return; setShow(x); }}>
                <td><span className="font-medium text-[var(--brand-a)]">{x.name ?? '—'}</span> {x.includedInCard && <Badge tone="blue">כלול בכרטיס</Badge>} {x.source === 'manual' && <Badge>ידני</Badge>}</td>
                <td className="text-xs">{x.account_name}</td><td>{x.day_of_month}</td>
                <td><Money value={Number(x.amount_typical)} />{x.amount_min && x.amount_max && x.amount_min !== x.amount_max && <div className="text-xs text-muted">{ils(Number(x.amount_min))}–{ils(Number(x.amount_max))}</div>}</td>
                <td>{x.paidThisMonth ? <span className="text-[var(--good-ink)]">✓ {ils(Math.abs(Number(x.paidThisMonth.amount)))}</span> : <span className="text-muted">ממתין</span>}</td>
                <td className="text-xs text-muted">{(x.history ?? []).map((h) => ils(Math.abs(Number(h.amount)))).join(' · ')}</td>
                <td><Badge tone={x.status === 'active' ? 'green' : x.status === 'pending' ? 'amber' : 'slate'}>{({ active: 'פעיל', pending: 'לאישור', ended: 'הסתיים', muted: 'מושתק', ignored: 'לא קבוע' } as Record<string, string>)[x.status]}</Badge></td>
                {!MEMBER && <td className="whitespace-nowrap">
                  {x.status !== 'active' && <button className="btn-ghost text-xs" onClick={() => setStatus(x.id, 'active')}>אשר</button>}
                  {x.status !== 'ignored' && <button className="btn-ghost text-xs" onClick={() => setStatus(x.id, 'ignored')}>לא קבוע</button>}
                  {x.status === 'active' && <button className="btn-ghost text-xs" onClick={() => setStatus(x.id, 'ended')}>הסתיים</button>}
                  <button className="btn-ghost text-xs" onClick={async () => { const v = await fb.ask('להתריע כמה ימים לפני? (ריק = לפי ההגדרות)', { numeric: true }); if (v === null) return; await patch(`/api/recurring/${x.id}`, { alertDaysBefore: v === '' ? null : Number(v) }); r.reload(); }}>התראה</button>
                </td>}
              </tr>
            ))}</tbody>
          </table>
        </div>
      </Card>
      {!MEMBER && <AddRecurring open={add} onClose={() => { setAdd(false); r.reload(); }} />}
      {show && <RecurringSheet rec={show} onClose={() => setShow(null)} />}
    </div>
  );
}

const ALERT_HE: Record<string, string> = { recurring_price_up: 'עליית מחיר', recurring_missing: 'לא ירד', recurring_amount_off: 'סכום חריג', recurring_maybe_ended: 'אולי הסתיים', salary_missing: 'לא נכנס', salary_amount_off: 'סכום חריג' };

/** One recurring charge: its transactions month by month, the price history with every change, and its alerts. */
function RecurringSheet({ rec, onClose }: { rec: Rec; onClose: () => void }) {
  const alerts = useApi<{ type: string; title: string; body: string; created_at: string }[]>(MEMBER ? null : `/api/recurring/${rec.id}/alerts`);
  return (
    <TxnListSheet title={rec.name ?? 'חיוב קבוע'} query={`recurring=${rec.id}`} byMonth onClose={onClose} headerFor={(items) => {
      const byMonth = new Map<string, number>();
      for (const t of [...items].reverse()) byMonth.set(String(t.date).slice(0, 7), (byMonth.get(String(t.date).slice(0, 7)) ?? 0) + Math.abs(t.amount));
      const months = [...byMonth.entries()];
      const max = Math.max(1, ...months.map(([, v]) => v));
      const changes: { month: string; from: number; to: number }[] = [];
      for (let i = 1; i < months.length; i++) { const [m, v] = months[i]!; const prev = months[i - 1]![1]; if (Math.abs(v - prev) >= 1) changes.push({ month: m, from: prev, to: v }); }
      return (
        <div className="mb-4 space-y-3">
          <div className="grid grid-cols-3 gap-2 text-center text-[12.5px]">
            <div className="rounded-xl surface-2 p-2"><div className="text-muted">סכום רגיל</div><b className="money"><Money value={Number(rec.amount_typical)} /></b></div>
            <div className="rounded-xl surface-2 p-2"><div className="text-muted">יום בחודש</div><b>{rec.day_of_month}</b></div>
            <div className="rounded-xl surface-2 p-2"><div className="text-muted">החודש</div><b>{rec.paidThisMonth ? `ירד ${ils(Math.abs(Number(rec.paidThisMonth.amount)))}` : 'ממתין'}</b></div>
          </div>
          {months.length > 1 && (
            <div>
              <div className="mb-1 text-[12.5px] font-semibold text-muted">סכום לפי חודש</div>
              <div className="flex h-24 items-end gap-1">{months.slice(-18).map(([m, v]) => <div key={m} className="group relative flex-1" title={`${m}: ${ils(v)}`}><div className="rounded-t-[4px]" style={{ height: `${Math.max(4, (v / max) * 88)}px`, background: changes.some((c) => c.month === m && c.to > c.from) ? 'var(--critical)' : 'var(--s1)' }} /><div className="mt-0.5 text-center text-[9px] text-muted">{m.slice(5)}</div></div>)}</div>
            </div>
          )}
          <div>
            <div className="mb-1 text-[12.5px] font-semibold text-muted">שינויים במחיר</div>
            {!changes.length ? <div className="text-[13px] text-muted">לא היו שינויים – אותו סכום בכל החודשים.</div> : changes.slice(-8).reverse().map((c) => (
              <div key={c.month} className="flex items-center justify-between border-b hairline py-1.5 text-[13px] last:border-0">
                <span>{new Date(`${c.month}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' })}</span>
                <span className="num" style={{ color: c.to > c.from ? 'var(--critical-ink)' : 'var(--good-ink)' }}>{ils(c.from)} → {ils(c.to)} ({c.to > c.from ? '▲' : '▼'} {Math.round(((c.to - c.from) / (c.from || 1)) * 100)}%)</span>
              </div>
            ))}
          </div>
          {!MEMBER && <div>
            <div className="mb-1 text-[12.5px] font-semibold text-muted">התראות</div>
            {!alerts.data ? <Spinner /> : !alerts.data.length ? <div className="text-[13px] text-muted">לא היו התראות על החיוב הזה.</div> : alerts.data.map((a, i) => (
              <div key={i} className="flex items-start gap-2 border-b hairline py-1.5 text-[13px] last:border-0"><Badge tone={a.type.includes('up') || a.type.includes('missing') ? 'red' : 'amber'}>{ALERT_HE[a.type] ?? a.title}</Badge><span className="min-w-0 flex-1">{a.body}</span><span className="shrink-0 text-xs text-muted">{date(String(a.created_at).slice(0, 10))}</span></div>
            ))}
          </div>}
        </div>
      );
    }} />
  );
}

function AddRecurring({ open, onClose }: { open: boolean; onClose: () => void }) {
  const accounts = useApi<{ id: string; displayName: string; kind: string }[]>(open ? '/api/accounts' : null);
  const [f, setF] = useState({ accountId: '', name: '', kind: 'check', dayOfMonth: 10, amount: '', endDate: '', remainingCount: '' });
  return (
    <Modal open={open} onClose={onClose} title="חיוב קבוע ידני">
      <form className="space-y-3" onSubmit={async (e) => { e.preventDefault(); await post('/api/recurring', { accountId: f.accountId, name: f.name, kind: f.kind, dayOfMonth: f.dayOfMonth, amount: Number(f.amount), endDate: f.endDate || null, remainingCount: f.remainingCount ? Number(f.remainingCount) : null }); onClose(); }}>
        <Field label="חשבון"><select className="input" required value={f.accountId} onChange={(e) => setF({ ...f, accountId: e.target.value })}><option value="" />{accounts.data?.map((a) => <option key={a.id} value={a.id}>{a.displayName}</option>)}</select></Field>
        <Field label="שם"><input className="input" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <div className="grid grid-cols-3 gap-2">
          <Field label="סוג"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="check">צ'ק</option><option value="standing_order">הוראת קבע</option><option value="loan">הלוואה</option><option value="insurance">ביטוח</option><option value="subscription">מנוי</option><option value="other">אחר</option></select></Field>
          <Field label="יום בחודש"><input type="number" min={1} max={31} className="input" value={f.dayOfMonth} onChange={(e) => setF({ ...f, dayOfMonth: Number(e.target.value) })} /></Field>
          <Field label="סכום"><input className="input" dir="ltr" required value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Field label="תאריך סיום (לא חובה)"><input type="date" className="input" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></Field>
          <Field label="או מספר תשלומים שנותרו"><input type="number" className="input" value={f.remainingCount} onChange={(e) => setF({ ...f, remainingCount: e.target.value })} /></Field>
        </div>
        <button className="btn-primary w-full">שמור</button>
      </form>
    </Modal>
  );
}

function IncomeTab() {
  const r = useApi<Inc[]>('/api/expected-income');
  if (!r.data) return <Spinner />;
  return (
    <Card title="הכנסות צפויות (משכורת, קצבאות)">
      <p className="mb-2 text-xs text-muted">מזוהות מהחודשים הקודמים. נכנסות לתחזית רק אחרי אישור.{!MEMBER && ' אם המשכורת לא נכנסת עד סוף החלון – תקבל התראה, והתחזית תחושב בלעדיה.'}</p>
      {!r.data.length ? <Empty>עדיין לא זוהו</Empty> : (
        <table className="data"><thead><tr><th>שם</th><th>ימים</th><th>סכום</th><th>ביטחון</th><th>אחרון</th><th>סטטוס</th>{!MEMBER && <th />}</tr></thead>
          <tbody>{r.data.map((x) => (
            <tr key={x.id}><td>{x.name}</td><td>{x.day_from}–{x.day_to}</td><td><Money value={Number(x.amount_typical)} /></td><td>{Math.round(Number(x.confidence) * 100)}%</td><td>{date(x.last_seen_date)}</td>
              <td><Badge tone={x.status === 'active' ? 'green' : 'amber'}>{x.status === 'active' ? 'בתחזית' : x.status === 'pending' ? 'לאישור' : 'מושבת'}</Badge></td>
              {!MEMBER && <td>{x.status !== 'active' ? <button className="btn-ghost text-xs" onClick={async () => { await patch(`/api/expected-income/${x.id}`, { status: 'active' }); r.reload(); }}>אשר</button> : <button className="btn-ghost text-xs" onClick={async () => { await patch(`/api/expected-income/${x.id}`, { status: 'ignored' }); r.reload(); }}>השבת</button>}</td>}</tr>
          ))}</tbody></table>
      )}
    </Card>
  );
}
