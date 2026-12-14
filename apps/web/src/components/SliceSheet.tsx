/**
 * The transactions behind one number (a pie slice, a bar, a category row, a whole widget) – opened ON the same
 * screen, so the page underneath keeps its place. Rows come from the same ledger query that produced the number,
 * so the list always adds up to it. Tapping a row opens the full transaction drawer inside the same panel.
 * With `explain` it is also the "איך חושב" view: the calculation with the real numbers (CalcView), then the
 * rows, and the raw formula + an independent re-check for those who want it.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { post } from '../lib/api.ts';
import { date } from '../lib/format.ts';
import { useMutationTick } from '../lib/hooks.ts';
import { useSeen } from '../lib/seen.ts';
import { Badge, Drawer, Empty, Money, Spinner } from './ui.tsx';
import { Icon } from './icons.tsx';
import { TxnNav, TxnView } from './TxnDrawer.tsx';
import { CalcView, type Calc } from './CalcView.tsx';

interface Row { txnId: string | null; date: string; amount: number; spend?: number; earn?: number; merchant: string | null; reason?: string }

interface Totals { count: number; transactions: number; spend: number; earn: number; amount: number }

function Rows({ collapsed, count, children }: { collapsed: boolean; count: number; children: ReactNode }) {
  if (!collapsed) return <>{children}</>;
  return <details className="mt-4"><summary className="cursor-pointer rounded-xl surface-2 px-3 py-2.5 text-[13.5px] font-semibold">התנועות עצמן ({count})</summary><div className="pt-3">{children}</div></details>;
}

/** `keys` = exactly the groups to list (null = the group with no value). Without it: everything behind the metric. */
export function SliceSheet({ title, source, keys, asOf, month, metricIndex = 0, explain = false, onClose, onChanged }: { title: string; source: string; keys?: (string | null)[] | null; asOf?: string | null; month?: string | null; metricIndex?: number; explain?: boolean; onClose: () => void; onChanged?: () => void }) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [calc, setCalc] = useState<Calc | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [verify, setVerify] = useState<null | { verified: boolean | null; differences: string[] }>(null);
  const tick = useMutationTick();
  useSeen('details', { text: title });
  useEffect(() => {
    let live = true;
    post<{ ok: boolean; rows: Row[]; totals: Totals; calc: Calc; issues?: { message: string }[] }>('/api/finql/explain', { source, metricIndex, ...(keys ? { keys } : {}), month: month ?? null, asOf: asOf ?? null })
      .then((r) => { if (!live) return; if (r.ok === false) setErr(r.issues?.[0]?.message ?? 'שגיאה'); else { setRows(r.rows.slice().sort((a, b) => (a.date < b.date ? 1 : -1))); setTotals(r.totals); setCalc(r.calc); } })
      .catch((e: Error) => live && setErr(e.message));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, metricIndex, JSON.stringify(keys ?? null), asOf, month, tick]);
  // Expense rows carry `spend`, income rows `earn` (the other is 0); other sources only have `amount`.
  const value = (r: Row) => (r.spend ? r.spend : r.earn ? r.earn : r.amount);
  // Totals come from the server over ALL rows (the list itself is capped); income and spending are never added up.
  const mixed = !!totals && totals.spend !== 0 && totals.earn !== 0;
  const total = !totals ? 0 : totals.spend || totals.earn || totals.amount;
  const ids = [...new Set((rows ?? []).map((r) => r.txnId).filter((x): x is string => !!x))];
  return (
    <Drawer open onClose={onClose} title={open ? <button className="inline-flex items-center gap-1 text-[13px] text-[var(--brand-a)]" onClick={() => setOpen(null)}>→ חזרה לרשימה: {title}</button> : title}
      header={open ? <div className="px-5 pb-1"><TxnNav ids={ids} cur={open} onGo={setOpen} /></div> : undefined}>
      {open ? <TxnView id={open} onClose={() => setOpen(null)} onOpen={setOpen} onChanged={onChanged} />
        : err ? <Empty icon="alert">{err}</Empty>
        : !rows ? <Spinner />
        : (
          <div>
            {explain && calc && <CalcView calc={calc} />}
            {/* In "איך חושב" the calculation comes first; the rows behind it are one tap away. */}
            <Rows collapsed={explain} count={totals?.transactions ?? ids.length}>
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 border-b hairline pb-3">
              <span className="text-sm text-secondary">{totals?.transactions ?? ids.length} תנועות · נספרות בדיוק כמו בסטטיסטיקה{totals && totals.count > rows.length ? ` · מוצגות ${rows.length} השורות האחרונות` : ''}</span>
              {mixed ? <span className="text-[13px]">הכנסות <Money value={totals!.earn} className="text-[17px] font-bold" /> · הוצאות <Money value={totals!.spend} className="text-[17px] font-bold" /></span> : <Money value={total} className="text-[20px] font-bold" />}
            </div>
            {!rows.length ? <Empty icon="list">אין תנועות</Empty> : (
              <div className="divide-y divide-[var(--line)]">
                {rows.map((r, i) => (
                  <button key={`${r.txnId}-${i}`} className="flex w-full items-center gap-3 py-2.5 text-start hover:surface-2 disabled:cursor-default" disabled={!r.txnId} onClick={() => setOpen(r.txnId)}>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{r.merchant ?? 'תנועה'}</div>
                      <div className="truncate text-xs text-muted">{date(r.date)}{r.reason ? ` · ${r.reason}` : ''}</div>
                    </div>
                    <Money value={value(r)} className="font-semibold" />
                    <Icon name="chevron" size={14} className="text-muted" />
                  </button>
                ))}
              </div>
            )}
            </Rows>
            {explain && (
              <details className="mt-4 text-[12.5px]">
                <summary className="cursor-pointer text-muted">הנוסחה המדויקת (למתקדמים)</summary>
                <pre className="mt-2 overflow-auto whitespace-pre-wrap rounded-xl border hairline surface-2 p-3 text-xs" dir="ltr">{source}</pre>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button className="btn-outline !py-1 text-xs" onClick={async () => { const r = await post<{ ok: boolean; metrics: { verified: boolean | null; differences: string[] }[] }>('/api/finql/run', { source, verify: true, asOf: asOf ?? null }); setVerify(r.metrics?.[metricIndex] ?? null); }}>בדיקה בחישוב בלתי תלוי</button>
                  {verify && (verify.verified ? <Badge tone="green" icon="check">שני החישובים זהים</Badge> : <Badge tone="red">פער: {verify.differences.join(', ')}</Badge>)}
                </div>
              </details>
            )}
          </div>
        )}
    </Drawer>
  );
}
