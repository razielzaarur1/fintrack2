import { useState } from 'react';
import { post } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Empty, Spinner, Tabs } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { TxnListSheet } from '../components/TxnListSheet.tsx';

interface Finding { id: string; check_key: string; severity: string; title: string; body: string | null; txn_ids: string[]; data: { sources?: { title: string; uri: string }[] }; suggestion: { label: string } | null; source: string; status: string; created_at: string }

const STATUS_HE: Record<string, string> = { open: 'פתוחים', resolved: 'טופלו', accepted: 'אושרו', rejected: 'נדחו', muted: 'הושתקו' };
const sevTone = (s: string) => (s === 'critical' ? 'red' : s === 'warning' || s === 'high' || s === 'medium' ? 'amber' : 'slate') as 'red' | 'amber' | 'slate';
const sevHe = (s: string) => (s === 'critical' ? 'קריטי' : s === 'warning' || s === 'high' || s === 'medium' ? 'אזהרה' : 'מידע');

export function FindingsPage() {
  const [status, setStatus] = useState('open');
  const f = useApi<Finding[]>(`/api/findings?status=${status}`);
  const [open, setOpen] = useState<Finding | null>(null);
  const fb = useFeedback();
  const decide = async (x: Finding, d: string) => {
    await post(`/api/findings/${x.id}/${d}`);
    setOpen(null);
    if (d === 'reopen') { fb.toast('הממצא חזר לפתוחים'); return; }
    fb.undoable(d === 'accept' ? 'ההצעה הוחלה' : d === 'resolve' ? 'סומן כטופל' : d === 'mute' ? 'הושתק – לא יופיע שוב' : 'סומן כלא נכון – לא יופיע שוב', async () => { await post(`/api/findings/${x.id}/reopen`); });
  };
  const Actions = ({ x }: { x: Finding }) => x.status === 'open' ? (
    <div className="flex flex-wrap gap-1.5">
      {x.suggestion && <button className="btn-primary !py-1.5 text-xs" onClick={() => decide(x, 'accept')}>{x.suggestion.label}</button>}
      <button className="btn-outline !py-1.5 text-xs" onClick={() => decide(x, 'resolve')}><Icon name="check" size={14} />טופל</button>
      <button className="btn-ghost !py-1.5 text-xs" onClick={() => decide(x, 'reject')}>לא נכון</button>
      <button className="btn-ghost !py-1.5 text-xs" onClick={() => decide(x, 'mute')}>השתק</button>
    </div>
  ) : <button className="btn-outline !py-1.5 text-xs" onClick={() => decide(x, 'reopen')}><Icon name="undo" size={14} />בטל את ההחלטה (החזר לפתוחים)</button>;
  return (
    <div>
      <PageTitle>ממצאים</PageTitle>
      <p className="mb-3 text-sm text-muted">בדיקות אוטומטיות (יתרות, עמלות, סכומים, תאריכים, זמניות תקועות, כפילויות) וביקורת AI תקופתית. ממצא אף פעם לא משנה נתונים לבד. לחץ על ממצא כדי לראות את כל התנועות שלו.</p>
      <Tabs value={status} onChange={setStatus} tabs={Object.entries(STATUS_HE).map(([id, label]) => ({ id, label }))} />
      {!f.data ? <Spinner /> : !f.data.length ? <Empty>אין ממצאים</Empty> : (
        <div className="space-y-2">{f.data.map((x) => (
          <Card key={x.id} className="cursor-pointer transition hover:-translate-y-0.5">
            <div role="button" tabIndex={0} onClick={() => setOpen(x)} onKeyDown={(e) => e.key === 'Enter' && setOpen(x)}>
              <div className="flex flex-wrap items-center gap-2"><Badge tone={sevTone(x.severity)}>{sevHe(x.severity)}</Badge><Badge tone={x.source === 'ai' ? 'violet' : 'blue'}>{x.source === 'ai' ? 'ביקורת AI' : 'בדיקה'}</Badge><b>{x.title}</b></div>
              {x.body && <p className="mt-1 text-sm">{x.body}</p>}
              <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-muted"><span>{dateTime(x.created_at)}</span>{x.txn_ids.length > 0 && <span className="text-[var(--brand-a)]">{x.txn_ids.length} תנועות · הצג ›</span>}</div>
            </div>
            <div className="mt-2.5 border-t hairline pt-2.5" onClick={(e) => e.stopPropagation()}><Actions x={x} /></div>
          </Card>
        ))}</div>
      )}
      {open && (
        <TxnListSheet title={open.title} query={open.txn_ids.length ? `ids=${open.txn_ids.join(',')}&status=active` : 'ids=00000000-0000-0000-0000-000000000000'} onClose={() => setOpen(null)} header={
          <div className="mb-4 space-y-2.5 rounded-2xl border hairline p-3.5" style={{ background: 'color-mix(in oklab, var(--brand-a) 6%, var(--surface-1))' }}>
            <div className="flex flex-wrap items-center gap-2"><Badge tone={sevTone(open.severity)}>{sevHe(open.severity)}</Badge><Badge>{STATUS_HE[open.status] ?? open.status}</Badge><span className="text-xs text-muted">{dateTime(open.created_at)}</span></div>
            {open.body && <p className="text-sm leading-relaxed">{open.body}</p>}
            {open.data.sources?.length ? <div className="text-xs">מקורות: {open.data.sources.map((s, i) => <a key={i} href={s.uri} target="_blank" rel="noopener noreferrer" className="me-2 text-[var(--brand-a)] underline">{s.title || 'קישור'}</a>)}</div> : null}
            <Actions x={open} />
          </div>
        } />
      )}
    </div>
  );
}
