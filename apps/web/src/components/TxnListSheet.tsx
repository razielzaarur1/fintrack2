/**
 * A side panel (sheet on phones) listing a set of transactions – a sub-category, a finding, a review group,
 * a recurring charge. Tapping a row opens the full transaction drawer inside the same panel, with back + next.
 * `header` holds context and actions for the set (e.g. the finding's explanation and its buttons).
 */
import { useState, type ReactNode } from 'react';
import { date } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { useSeen } from '../lib/seen.ts';
import { Drawer, Empty, Money, Spinner } from './ui.tsx';
import { Icon } from './icons.tsx';
import { CategoryIcon, CategoryTag } from './CategoryPicker.tsx';
import { TxnNav, TxnView, txnTitle, type TxnRow } from './TxnDrawer.tsx';

const SORTS = [['date_desc', 'חדשות קודם'], ['date_asc', 'ישנות קודם'], ['amount_desc', 'סכום גבוה קודם'], ['amount_asc', 'סכום נמוך קודם']] as const;

export function TxnListSheet({ title, query, header, headerFor, byMonth: monthly = false, sortable = false, onClose, onChanged }: { title: ReactNode; query: string; header?: ReactNode; headerFor?: (items: TxnRow[]) => ReactNode; byMonth?: boolean; sortable?: boolean; onClose: () => void; onChanged?: () => void }) {
  const [sort, setSort] = useState<string>('date_desc');
  useSeen('details', typeof title === 'string' ? { text: title } : null);
  // Month headings only make sense while the list is in date order.
  const byMonth = monthly && sort.startsWith('date');
  const list = useApi<{ total: number; sum: number; items: TxnRow[] }>(`/api/transactions?${query}${query ? '&' : ''}limit=1000${sortable ? `&sort=${sort}` : ''}`);
  const [open, setOpen] = useState<string | null>(null);
  const items = list.data?.items ?? [];
  const ids = items.map((t) => t.id);
  const groups = new Map<string, TxnRow[]>();
  for (const t of items) { const k = byMonth ? String(t.date).slice(0, 7) : ''; groups.set(k, [...(groups.get(k) ?? []), t]); }
  return (
    <Drawer open onClose={onClose} title={open ? <button className="inline-flex items-center gap-1 text-[13px] text-[var(--brand-a)]" onClick={() => setOpen(null)}>→ חזרה לרשימה</button> : title}
      header={open ? <div className="px-5 pb-1"><TxnNav ids={ids} cur={open} onGo={setOpen} /></div> : undefined}>
      {open ? <TxnView id={open} onClose={() => setOpen(null)} onOpen={setOpen} onChanged={onChanged} /> : (
        <div>
          {header}
          {headerFor && list.data && headerFor(items)}
          {sortable && <label className="mb-2 flex items-center gap-2 text-[13px]"><span className="text-muted">סדר</span><select className="input !w-auto !py-1" value={sort} onChange={(e) => setSort(e.target.value)}>{SORTS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></label>}
          {!list.data ? <Spinner /> : !items.length ? <Empty icon="list">אין תנועות</Empty> : (
            <>
              <div className="mb-2 flex items-baseline justify-between border-b hairline pb-2.5"><span className="text-sm text-secondary">{list.data.total.toLocaleString('he-IL')} תנועות</span><Money value={list.data.sum} className="text-[19px] font-bold" /></div>
              {[...groups.entries()].map(([k, rows]) => (
                <div key={k || 'all'}>
                  {byMonth && <div className="flex justify-between pb-1 pt-3 text-[12.5px] font-semibold text-muted"><span>{new Date(`${k}-15`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' })}</span><Money value={rows.reduce((a, r) => a + r.amount, 0)} /></div>}
                  {rows.map((t) => (
                    <button key={t.id} className="flex w-full items-center gap-3 rounded-xl px-1.5 py-2 text-start hover:surface-2" onClick={() => setOpen(t.id)}>
                      <CategoryIcon id={t.categoryId} size={34} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[14px] font-medium">{txnTitle(t)}</div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-muted"><span>{date(t.date)}</span><span>· {t.accountName}</span><CategoryTag id={t.categoryId} /></div>
                      </div>
                      <Money value={t.amount} currency={t.currency} colored signed pending={t.status === 'pending'} className="font-semibold" />
                      <Icon name="chevron" size={14} className="text-muted" />
                    </button>
                  ))}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </Drawer>
  );
}
