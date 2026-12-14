/** Everything the additional users did on their site: when they opened it, what they looked at and what they changed. */
import { useEffect, useMemo, useState } from 'react';
import { get } from '../lib/api.ts';
import { useApi } from '../lib/hooks.ts';
import { visitsOf, type Activity, type Visit } from '../lib/visits.ts';
import { Card, Empty, Segmented, Spinner } from '../components/ui.tsx';
import { Icon, type IconName } from '../components/icons.tsx';
import { TxnDrawer } from '../components/TxnDrawer.tsx';

type Cursor = { at: string; id: string };
type Page = { items: Activity[]; next: Cursor | null };
type Group = 'all' | Activity['group'];

const ICON: Record<string, IconName> = {
  seen_open: 'home', seen_push_open: 'bolt', seen_page: 'grid', seen_tab: 'layers', seen_txn: 'eye', seen_receipt: 'receipt', seen_details: 'chart', seen_search: 'search', push_on: 'bolt', push_off: 'bolt',
  txn_category: 'tag', txn_text: 'note', txn_marks: 'flag', txn_split: 'split', txn_excluded: 'x',
};
const iconOf = (a: Activity): IconName => ICON[a.kind] ?? (a.group === 'changes' ? 'cal' : 'lock');
const time = (d: string) => new Date(d).toLocaleTimeString('he-IL', { hour: '2-digit', minute: '2-digit' });
const dayName = (d: string) => new Date(d).toLocaleDateString('he-IL', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

export function UserActivity() {
  const users = useApi<{ id: string; name: string }[]>('/api/members');
  const [member, setMember] = useState('');
  const [group, setGroup] = useState<Group>('all');
  const query = `/api/members/activity?${new URLSearchParams({ ...(member ? { member } : {}), ...(group === 'all' ? {} : { group }) })}`;
  const first = useApi<Page>(query);
  /** Older pages, for the list they belong to. */
  const [older, setOlder] = useState<{ query: string; items: Activity[]; next: Cursor | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [txn, setTxn] = useState<string | null>(null);
  useEffect(() => setOlder(null), [query]);
  const more = older?.query === query ? older : null;
  const next = more ? more.next : first.data?.next ?? null;
  const visits = useMemo(() => {
    // After a refresh the first page can reach into the older ones.
    const all = new Map([...(first.data?.items ?? []), ...(more?.items ?? [])].map((a) => [a.id, a]));
    return visitsOf([...all.values()]);
  }, [first.data, more]);
  const loadMore = async () => {
    if (!next || busy) return;
    setBusy(true);
    try {
      const p = await get<Page>(`${query}&${new URLSearchParams({ at: next.at, id: next.id })}`);
      setOlder({ query, items: [...(more?.items ?? first.data?.items ?? []), ...p.items], next: p.next });
    } finally { setBusy(false); }
  };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {(users.data?.length ?? 0) > 1 && <select className="input !w-auto" aria-label="משתמש" value={member} onChange={(e) => setMember(e.target.value)}><option value="">כל המשתמשים</option>{users.data!.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select>}
        <Segmented<Group> value={group} onChange={setGroup} options={[{ id: 'all', label: 'הכול' }, { id: 'views', label: 'צפייה' }, { id: 'changes', label: 'שינויים' }, { id: 'access', label: 'כניסות' }]} />
        <button className="btn-ghost ms-auto text-xs" onClick={() => { setOlder(null); first.reload(); }}>רענן</button>
      </div>
      {first.error ? <Empty icon="alert">{first.error}</Empty> : !first.data ? <Spinner /> : !visits.length ? <Card><Empty icon="history">עוד אין פעילות להצגה</Empty></Card>
        : visits.map((v, i) => (
          <div key={v.key}>
            {(!i || dayName(visits[i - 1]!.to) !== dayName(v.to)) && <h3 className="px-1 pb-2 pt-3 text-[13px] font-semibold text-secondary">{dayName(v.to)}</h3>}
            <VisitCard v={v} onTxn={setTxn} />
          </div>
        ))}
      {next && <button className="btn-outline w-full" disabled={busy} onClick={() => void loadMore()}>{busy ? 'טוען…' : 'הצג פעילות ישנה יותר'}</button>}
      {txn && <TxnDrawer id={txn} onClose={() => setTxn(null)} />}
    </div>
  );
}

function VisitCard({ v, onTxn }: { v: Visit; onTxn: (id: string) => void }) {
  const changes = v.items.filter((a) => a.group === 'changes').length;
  const from = time(v.from), to = time(v.to);
  return (
    <Card className="!p-0">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-b hairline px-4 py-3">
        <b className="text-[15px]">{v.member}</b>
        <bdi dir="ltr" className="num text-[13.5px] text-secondary">{from === to ? from : `${from} – ${to}`}</bdi>
        {v.devices.length > 0 && <span className="text-[12.5px] text-muted">{v.devices.join(', ')}</span>}
        {changes > 0 && <span className="ms-auto text-[12.5px] font-semibold" style={{ color: 'var(--warning-ink)' }}>{changes === 1 ? 'שינוי אחד' : `${changes} שינויים`}</span>}
      </header>
      {/* Inside a visit: in the order things happened. */}
      <ol className="px-4 py-1">{v.items.slice().reverse().map((a) => {
        const row = (
          <>
            <bdi dir="ltr" className="num w-11 shrink-0 pt-0.5 text-[12.5px] text-muted">{time(a.at)}</bdi>
            <Icon name={iconOf(a)} size={16} className="mt-0.5 shrink-0" style={{ color: a.group === 'changes' ? 'var(--warning-ink)' : 'var(--text-muted)' }} />
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              <span className={`text-[13.5px] ${a.group === 'changes' ? 'font-semibold' : ''}`}>{a.label}</span>
              {a.lines.length > 0 && <span className="block text-[12.5px] text-secondary">{a.lines.join(' · ')}</span>}
            </span>
            {a.txnId && <Icon name="chevron" size={15} className="mt-0.5 shrink-0 text-muted" />}
          </>
        );
        const cls = 'flex w-full items-start gap-2.5 py-2 text-start';
        return <li key={a.id} className="border-b hairline last:border-0">{a.txnId ? <button type="button" className={`${cls} hover:text-primary`} onClick={() => onTxn(a.txnId!)}>{row}</button> : <div className={cls}>{row}</div>}</li>;
      })}</ol>
    </Card>
  );
}
