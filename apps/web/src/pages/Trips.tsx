import { useMemo, useState } from 'react';
import { del, post, put } from '../lib/api.ts';
import { date } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { Badge, Card, Drawer, Empty, Field, Modal, Money, Spinner, Tabs, Toggle } from '../components/ui.tsx';
import { CategoryIcon, CategoryName } from '../components/CategoryPicker.tsx';
import { Icon } from '../components/icons.tsx';
import { TxnView } from '../components/TxnDrawer.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { TxnListSheet } from '../components/TxnListSheet.tsx';

interface Trip { id: string; name: string; destination: string | null; start_date: string; end_date: string; auto_tag_foreign: boolean; count: number; spent: number | null; fx_cost: number | null; fx_foreign: number; fx_rated: number; fx_missing: string[] | null }
interface Item {
  id: string; date: string; amount: number; currency: string; originalAmount: number | null; originalCurrency: string | null; merchant: string | null; categoryId: string | null; accountName: string;
  installment: { number: number; total: number } | null; selected: boolean; otherTrip: string | null; when: 'before' | 'during' | 'after'; suggestion: 'strong' | 'likely' | null; reason: string | null;
}
interface Detail { trip: { id: string; name: string }; from: string; to: string; days: number; spent: number; byCategory: { categoryId: string | null; amount: number }[]; items: Item[] }

const WHEN_HE = { before: 'לפני הטיול', during: 'במהלך הטיול', after: 'אחרי הטיול' } as const;

/** Why a trip has no conversion cost, or only part of one. */
function FxNote({ foreign, rated, missing }: { foreign: number; rated: number; missing: string[] | null }) {
  const text = !foreign ? 'עלות המרה: לא חושבה, כי באף תנועה בטיול לא נשמר סכום במטבע זר.'
    : rated < foreign ? `עלות המרה חושבה ל-${rated} מתוך ${foreign} תנועות במט"ח.${missing?.length ? ` אין עדיין שער יציג עבור: ${missing.join(', ')}.` : ''}`
    : null;
  return text ? <p className="mt-1 text-xs text-muted">{text}</p> : null;
}

export function TripsPage() {
  const t = useApi<Trip[]>('/api/trips');
  const [open, setOpen] = useState<string | null>(null);
  const [edit, setEdit] = useState<Trip | 'new' | null>(null);
  const fb = useFeedback();
  if (!t.data) return <Spinner />;
  return (
    <div className="space-y-3">
      <PageTitle sub="טיול אוסף את כל מה שהוצאת עליו: גם טיסות ומלון שהוזמנו חודשים מראש, בשקלים או במטבע זר." actions={!MEMBER && <button className="btn-primary" onClick={() => setEdit('new')}><Icon name="plus" size={16} />טיול חדש</button>}>טיולים</PageTitle>
      {!t.data.length && <Empty icon="list">עדיין אין טיולים</Empty>}
      <div className="grid gap-3 md:grid-cols-2">{t.data.map((x) => (
        <Card key={x.id} title={`${x.name}${x.destination ? ` · ${x.destination}` : ''}`} actions={!MEMBER && <><button className="btn-ghost text-xs" onClick={() => setEdit(x)}>ערוך</button><button className="btn-ghost text-xs" onClick={async () => { if (!(await fb.confirm(`למחוק את הטיול "${x.name}"? התנועות עצמן לא נמחקות.`))) return; await del(`/api/trips/${x.id}`); t.reload(); }}>מחק</button></>}>
          <div className="text-sm text-muted">{date(x.start_date)}–{date(x.end_date)} · {x.count} תנועות</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-4 text-sm"><span>הוצאות: <Money value={x.spent ?? 0} className="text-[20px] font-bold" /></span>{x.fx_rated > 0 && x.fx_cost !== null && <span className="text-muted">מתוכן עלות המרה: <Money value={x.fx_cost} /></span>}</div>
          <FxNote foreign={x.fx_foreign} rated={x.fx_rated} missing={x.fx_missing} />
          <button className="btn-primary mt-2.5 w-full" onClick={() => setOpen(x.id)}>{MEMBER ? 'התנועות של הטיול' : 'התנועות של הטיול – בדיקה, הוספה והסרה'}</button>
        </Card>
      ))}</div>
      {!MEMBER && edit && <TripForm trip={edit === 'new' ? null : edit} onClose={() => setEdit(null)} onSaved={(id) => { setEdit(null); t.reload(); if (id) setOpen(id); }} />}
      {open && (MEMBER
        ? <TxnListSheet title={t.data.find((x) => x.id === open)?.name ?? 'טיול'} query={`trip=${open}`} byMonth onClose={() => setOpen(null)} />
        : <TripSheet id={open} onClose={() => { setOpen(null); t.reload(); }} />)}
    </div>
  );
}

function TripForm({ trip, onClose, onSaved }: { trip: Trip | null; onClose: () => void; onSaved: (newId: string | null) => void }) {
  const [f, setF] = useState({ name: trip?.name ?? '', destination: trip?.destination ?? '', startDate: trip?.start_date ?? '', endDate: trip?.end_date ?? '', autoTagForeign: trip?.auto_tag_foreign ?? true });
  const ready = f.name.trim() && f.startDate && f.endDate && f.endDate >= f.startDate;
  return (
    <Modal open onClose={onClose} title={trip ? 'עריכת טיול' : 'טיול חדש'}>
      <div className="space-y-3">
        <Field label="שם"><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="יעד (לא חובה)"><input className="input" value={f.destination} onChange={(e) => setF({ ...f, destination: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="יציאה"><input type="date" className="input" value={f.startDate} onChange={(e) => setF({ ...f, startDate: e.target.value, endDate: f.endDate || e.target.value })} /></Field>
          <Field label="חזרה"><input type="date" className="input" value={f.endDate} onChange={(e) => setF({ ...f, endDate: e.target.value })} /></Field>
        </div>
        <div><Toggle checked={f.autoTagForeign} onChange={(v) => setF({ ...f, autoTagForeign: v })} label="להוסיף לבד קניות במטבע זר שבתאריכי הטיול" /><p className="mt-1 text-xs text-muted">כל השאר מוצע לך, ונוסף רק כשאתה מאשר.</p></div>
        <button className="btn-primary w-full" disabled={!ready} onClick={async () => {
          const body = { ...f, destination: f.destination || null };
          if (trip) { await put(`/api/trips/${trip.id}`, body); onSaved(null); }
          else onSaved((await post<{ id: string }>('/api/trips', body)).id);
        }}>שמור</button>
      </div>
    </Modal>
  );
}

function TripSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const [lookback, setLookback] = useState(90);
  const d = useApi<Detail>(`/api/trips/${id}/transactions?lookback=${lookback}`);
  const [tab, setTab] = useState<'suggested' | 'in' | 'all' | null>(null);
  const [q, setQ] = useState('');
  const [txn, setTxn] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const data = d.data;
  const lists = useMemo(() => {
    const items = data?.items ?? [];
    return { suggested: items.filter((x) => x.suggestion), in: items.filter((x) => x.selected), all: items.filter((x) => !q.trim() || `${x.merchant ?? ''} ${Math.abs(x.amount)}`.toLowerCase().includes(q.trim().toLowerCase())) };
  }, [data, q]);
  const change = async (body: { add?: string[]; remove?: string[] }) => { setBusy(true); try { await put(`/api/trips/${id}/transactions`, body); d.reload(); } finally { setBusy(false); } };
  // Start where there is something to do.
  const current = tab ?? (lists.suggested.length ? 'suggested' : lists.in.length ? 'in' : 'all');
  const shown = lists[current];
  return (
    <Drawer open onClose={onClose} title={txn ? <button className="inline-flex items-center gap-1 text-[13px] text-[var(--brand-a)]" onClick={() => setTxn(null)}>→ חזרה לטיול</button> : data?.trip.name ?? 'טיול'}>
      {txn ? <TxnView id={txn} onClose={() => setTxn(null)} onOpen={setTxn} onChanged={d.reload} />
        : !data ? (d.error ? <Empty icon="alert">{d.error}</Empty> : <Spinner />) : (
          <div>
            <div className="grid grid-cols-3 gap-2">
              {([['סה״כ הוצאות', <Money key="s" value={data.spent} />], [`ליום (${data.days} ימים)`, <Money key="d" value={Math.round(data.spent / data.days)} />], ['תנועות בטיול', lists.in.length]] as const).map(([label, v]) => <div key={label} className="card-flat !p-2.5"><div className="text-[11.5px] text-muted">{label}</div><div className="money text-[17px] font-bold">{v}</div></div>)}
            </div>
            {data.byCategory.length > 0 && (
              <details className="mt-2 text-[13px]"><summary className="cursor-pointer text-muted">לפי קטגוריה</summary>
                {data.byCategory.map((c) => <div key={c.categoryId ?? 'none'} className="flex justify-between gap-3 py-1"><CategoryName id={c.categoryId} /><Money value={c.amount} className="font-semibold" /></div>)}
              </details>
            )}
            <label className="mt-3 flex flex-wrap items-center gap-2 text-[13px]"><span className="text-muted">לחפש הזמנות מראש עד</span>
              <select className="input !w-auto !py-1" value={lookback} onChange={(e) => setLookback(Number(e.target.value))}>{[[30, 'חודש'], [60, 'חודשיים'], [90, '3 חודשים'], [180, 'חצי שנה'], [365, 'שנה'], [730, 'שנתיים']].map(([v, l]) => <option key={v} value={v}>{l} לפני הטיול</option>)}</select>
              <span className="text-xs text-muted">{date(data.from)}–{date(data.to)}</span>
            </label>
            <Tabs dense className="mt-3" value={current} onChange={setTab} tabs={[{ id: 'suggested', label: `הצעות · ${lists.suggested.length}` }, { id: 'in', label: `בטיול · ${lists.in.length}` }, { id: 'all', label: `כל התנועות בטווח · ${data.items.length}` }]} />
            {current === 'suggested' && lists.suggested.length > 0 && <button className="btn-primary mb-2 w-full" disabled={busy} onClick={() => void change({ add: lists.suggested.map((x) => x.id) })}>הוסף את כל {lists.suggested.length} ההצעות (אפשר להסיר אחר כך)</button>}
            {current === 'all' && <input className="input mb-2" value={q} onChange={(e) => setQ(e.target.value)} placeholder="חיפוש לפי שם עסק או סכום" />}
            {!shown.length ? <Empty icon="list">{current === 'suggested' ? 'אין עוד הצעות. בלשונית "כל התנועות" אפשר להוסיף ידנית.' : current === 'in' ? 'עדיין אין תנועות בטיול' : 'אין תנועות'}</Empty> : (['after', 'during', 'before'] as const).map((when) => {
              const rows = shown.filter((x) => x.when === when);
              if (!rows.length) return null;
              return (
                <section key={when}>
                  <h4 className="pb-1 pt-3 text-[12.5px] font-semibold text-muted">{WHEN_HE[when]} · {rows.length}</h4>
                  {rows.map((x) => (
                    <div key={x.id} className="flex items-center gap-2.5 border-b hairline py-2 last:border-0">
                      <button type="button" className="grid size-9 shrink-0 place-items-center rounded-xl border hairline" style={x.selected ? { background: 'var(--brand-a)', color: 'white', borderColor: 'var(--brand-a)' } : undefined} disabled={busy} aria-pressed={x.selected} aria-label={x.selected ? 'הסר מהטיול' : 'הוסף לטיול'} title={x.selected ? 'הסר מהטיול' : 'הוסף לטיול'} onClick={() => void change(x.selected ? { remove: [x.id] } : { add: [x.id] })}>
                        <Icon name={x.selected ? 'check' : 'plus'} size={17} />
                      </button>
                      <button type="button" className="flex min-w-0 flex-1 items-center gap-2.5 text-start" onClick={() => setTxn(x.id)}>
                        <CategoryIcon id={x.categoryId} size={32} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate font-medium">{x.merchant ?? 'תנועה'}</span>
                          <span className="block truncate text-xs text-muted">{date(x.date)} · {x.accountName}{x.installment ? ` · תשלום ${x.installment.number}/${x.installment.total} (כל התשלומים יחד)` : ''}</span>
                          {current === 'suggested' && x.reason && <span className="mt-0.5 block"><Badge tone={x.suggestion === 'strong' ? 'violet' : 'slate'}>{x.reason}</Badge></span>}
                          {x.otherTrip && <span className="block text-xs text-[var(--warning-ink)]">שייכת לטיול "{x.otherTrip}" – הוספה תעביר אותה לכאן</span>}
                        </span>
                        <span className="shrink-0 text-end">
                          <Money value={x.amount} currency={x.currency} colored signed className="block font-semibold" />
                          {x.originalCurrency && x.originalCurrency !== x.currency && <span className="block text-[11px] text-muted"><Money value={x.originalAmount} currency={x.originalCurrency} /></span>}
                        </span>
                      </button>
                    </div>
                  ))}
                </section>
              );
            })}
          </div>
        )}
    </Drawer>
  );
}
