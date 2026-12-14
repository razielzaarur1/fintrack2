import { useState } from 'react';
import { useMedia } from '../lib/hooks.ts';
import { balanceColumns } from '../lib/columns.ts';
import { del, patch, post, put } from '../lib/api.ts';
import { useApi, useCategories, type Category } from '../lib/hooks.ts';
import { Badge, Card, Field, Modal, Spinner, Tabs, Toggle } from '../components/ui.tsx';
import { CategoryName, CategoryPicker } from '../components/CategoryPicker.tsx';
import { artFor, CategoryArt } from '../components/CategoryArt.tsx';
import { IconField } from '../components/IconField.tsx';
import { TxnListSheet } from '../components/TxnListSheet.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';

export function CategoriesPage() {
  const [tab, setTab] = useState<'tree' | 'rules' | 'directory' | 'lists' | 'reclassify'>('tree');
  return (
    <div>
      <PageTitle>קטגוריות וכללים</PageTitle>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'tree', label: 'עץ קטגוריות' }, { id: 'rules', label: 'כללים' }, { id: 'directory', label: 'מאגר עסקים' }, { id: 'lists', label: 'רשימות' }, { id: 'reclassify', label: 'סיווג מחדש' }]} />
      {tab === 'tree' && <Tree />}
      {tab === 'rules' && <Rules />}
      {tab === 'directory' && <Directory />}
      {tab === 'lists' && <Lists />}
      {tab === 'reclassify' && <Reclassify />}
    </div>
  );
}

const ESS: Record<string, string> = { essential: 'הכרחי', important: 'חשוב', flexible: 'גמיש' };
const BEH: Record<string, string> = { expense: 'הוצאה', income: 'הכנסה', exclude: 'לא נספר' };

function Tree() {
  const { cats, reload } = useCategories();
  const [edit, setEdit] = useState<Partial<Category> | null>(null);
  const [show, setShow] = useState<Category | null>(null);
  const [sorting, setSorting] = useState<string | null>(null); // parent whose sub-categories are being reordered
  /** The order on screen while the server catches up, so quick taps build on each other. */
  const [order, setOrder] = useState<Record<string, string[]>>({});
  const kidsOf = (rootId: string) => {
    const kids = cats.filter((c) => c.parent_id === rootId && !c.archived_at);
    const mine = order[rootId];
    return mine ? [...kids].sort((a, b) => mine.indexOf(a.id) - mine.indexOf(b.id)) : kids;
  };
  const move = async (rootId: string, id: string, by: -1 | 1) => {
    const ids = kidsOf(rootId).map((c) => c.id);
    const i = ids.indexOf(id);
    if (i < 0 || !ids[i + by]) return;
    [ids[i], ids[i + by]] = [ids[i + by]!, ids[i]!];
    setOrder((o) => ({ ...o, [rootId]: ids }));
    await post('/api/categories/reorder', { parentId: rootId, ids });
  };
  const roots = cats.filter((c) => !c.parent_id && !c.archived_at);
  const medium = useMedia('(min-width: 768px)');
  const huge = useMedia('(min-width: 1536px)');
  const columnCount = huge ? 3 : medium ? 2 : 1;
  return (
    <>
      <div className="mb-3"><button className="btn-primary" onClick={() => setEdit({ name: '', parent_id: null })}>+ קטגוריה</button></div>
      {/* Cards of different heights pack without holes. Real columns, not CSS `columns`: iPad Safari painted those cut off. */}
      <div className="flex items-start gap-3">{balanceColumns(roots, columnCount, (r) => 2 + cats.filter((c) => c.parent_id === r.id && !c.archived_at).length).map((column, i) => (
        <div key={i} className="flex min-w-0 flex-1 flex-col gap-3">{column.map((r) => (
        <div key={r.id}>
          <Card title={<span className="flex items-center gap-2.5"><CategoryArt art={artFor(r)} color={r.color} size={34} />{r.name} <Badge>{BEH[r.stats_behavior]}</Badge></span>} actions={<><button className={`btn-ghost text-xs ${sorting === r.id ? 'tint-brand' : ''}`} onClick={() => setSorting(sorting === r.id ? null : r.id)}>{sorting === r.id ? 'סיום' : 'סדר'}</button><button className="btn-ghost text-xs" onClick={() => setEdit({ parent_id: r.id, name: '' })}>+ תת</button><button className="btn-ghost text-xs" onClick={() => setEdit(r)}>ערוך</button></>}>
            <ul className="space-y-0.5 text-sm">{kidsOf(r.id).map((c, position, all) => (
              <li key={c.id} className="flex items-center gap-2 rounded-xl px-1.5 py-1 hover:surface-2">
                <button className="flex min-w-0 flex-1 items-center gap-2.5 text-start" onClick={() => setShow(c)} title="הצג את התנועות">
                  <CategoryArt art={artFor(c)} color={r.color} size={30} />
                  <span className="truncate">{c.name}</span>
                  <span className="num rounded-full px-1.5 text-[11.5px]" style={{ background: c.txn_count ? 'color-mix(in oklab, var(--brand-a) 13%, transparent)' : 'var(--surface-2)', color: c.txn_count ? 'var(--brand-a)' : 'var(--text-muted)' }}>{c.txn_count ?? 0}</span>
                </button>
                {sorting === r.id ? (
                  <span className="flex shrink-0 gap-1">
                    <button className="btn-outline size-9 !p-0" disabled={position === 0} onClick={() => void move(r.id, c.id, -1)} aria-label={`העלה את ${c.name}`}>▲</button>
                    <button className="btn-outline size-9 !p-0" disabled={position === all.length - 1} onClick={() => void move(r.id, c.id, 1)} aria-label={`הורד את ${c.name}`}>▼</button>
                  </span>
                ) : <span className="flex shrink-0 items-center gap-1">{c.default_fixed && <Badge tone="blue">קבוע</Badge>}{c.is_savings && <Badge tone="green">חיסכון</Badge>}<Badge tone={c.essentiality === 'essential' ? 'red' : c.essentiality === 'important' ? 'amber' : 'slate'}>{ESS[c.essentiality]}</Badge><button className="px-1 text-xs text-[var(--brand-a)]" onClick={() => setEdit(c)}>ערוך</button></span>}
              </li>
            ))}</ul>
          </Card>
        </div>
        ))}</div>
      ))}</div>
      {edit && <CatModal c={edit} onClose={() => { setEdit(null); reload(); }} />}
      {show && <TxnListSheet title={<span className="inline-flex items-center gap-2"><CategoryArt art={artFor(show)} color={cats.find((x) => x.id === show.parent_id)?.color ?? show.color} size={24} />{show.name} · כל התנועות</span>} query={`categories=${show.id}&categoryTree=false`} byMonth onClose={() => setShow(null)} />}
    </>
  );
}

function CatModal({ c, onClose }: { c: Partial<Category>; onClose: () => void }) {
  const [f, setF] = useState({ name: c.name ?? '', parentId: c.parent_id ?? null, statsBehavior: c.stats_behavior ?? 'expense', essentiality: c.essentiality ?? 'flexible', defaultFixed: !!c.default_fixed, isSavings: !!c.is_savings, color: c.color ?? '#3987e5', icon: c.icon?.startsWith('art:') ? c.icon : 'tag' });
  const { byId } = useCategories();
  const par = f.parentId ? byId.get(f.parentId) : null;
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const fb = useFeedback();
  return (
    <Modal open onClose={onClose} title={c.id ? `עריכה – ${c.name}` : 'קטגוריה חדשה'}>
      <div className="space-y-3">
        <Field label="שם" help="שינוי שם לא שובר כלום – הכל מקושר לפי מזהה."><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="קטגוריית אב"><CategoryPicker value={f.parentId} onPick={(p) => setF({ ...f, parentId: p })} compact /></Field>
        <div className="grid grid-cols-2 gap-2">
          <Field label="התנהגות בסטטיסטיקה"><select className="input" value={f.statsBehavior} onChange={(e) => setF({ ...f, statsBehavior: e.target.value as Category['stats_behavior'] })}>{Object.entries(BEH).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
          <Field label="רמת הכרחיות" help="המאמן מציע לצמצם רק בגמיש"><select className="input" value={f.essentiality} onChange={(e) => setF({ ...f, essentiality: e.target.value as Category['essentiality'] })}>{Object.entries(ESS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        </div>
        <div className="flex flex-wrap gap-4"><Toggle checked={f.defaultFixed} onChange={(v) => setF({ ...f, defaultFixed: v })} label="הוצאה קבועה" /><Toggle checked={f.isSavings} onChange={(v) => setF({ ...f, isSavings: v })} label="חיסכון/פנסיה (נספר כהוצאה קבועה, מסומן)" /></div>
        <IconField name={f.name} parentName={par?.name ?? null} color={par?.color ?? f.color} value={f.icon} onChange={(icon) => setF((x) => ({ ...x, icon }))} />
        {!f.parentId && <Field label="צבע"><input type="color" value={f.color} onChange={(e) => setF({ ...f, color: e.target.value })} /></Field>}
        <button className="btn-primary w-full" onClick={async () => { if (c.id) await patch(`/api/categories/${c.id}`, f); else await post('/api/categories', f); fb.toast('נשמר'); onClose(); }}>שמור</button>
        {c.id && !c.system_key && (
          <div className="rounded-xl surface-2 p-3">
            <div className="label">העבר לארכיון – כל התנועות, הכללים והתקציבים יעברו לקטגוריה:</div>
            <div className="flex gap-2"><div className="flex-1"><CategoryPicker value={moveTo} onPick={setMoveTo} compact /></div><button className="btn-danger" disabled={!moveTo} onClick={async () => { await post(`/api/categories/${c.id}/archive`, { moveTo }); onClose(); }}>העבר</button></div>
          </div>
        )}
      </div>
    </Modal>
  );
}

interface Rule { id: string; name: string | null; conditions: { signature?: { op: string; value: string }; direction?: string; amountMin?: number; amountMax?: number; memoContains?: string }; category_id: string; priority: number; is_active: boolean; hits_count: number; last_hit_at: string | null; conflict: boolean; dead: boolean }

function Rules() {
  const r = useApi<Rule[]>('/api/rules');
  const [f, setF] = useState({ op: 'contains', value: '', direction: '', categoryId: null as string | null, priority: 0 });
  const fb = useFeedback();
  if (!r.data) return <Spinner />;
  return (
    <div className="space-y-3">
      <Card title="כלל חדש">
        <div className="grid gap-2 md:grid-cols-5">
          <select className="input" value={f.op} onChange={(e) => setF({ ...f, op: e.target.value })}><option value="exact">שם מדויק</option><option value="contains">מכיל</option><option value="regex">regex</option></select>
          <input className="input md:col-span-2" placeholder="שם העסק / ביטוי" value={f.value} onChange={(e) => setF({ ...f, value: e.target.value })} />
          <select className="input" value={f.direction} onChange={(e) => setF({ ...f, direction: e.target.value })}><option value="">כל כיוון</option><option value="debit">רק חיוב</option><option value="credit">רק זיכוי</option></select>
          <CategoryPicker value={f.categoryId} onPick={(c) => setF({ ...f, categoryId: c })} compact />
        </div>
        <button className="btn-primary mt-2" disabled={!f.value || !f.categoryId} onClick={async () => { await post('/api/rules', { conditions: { signature: { op: f.op, value: f.value }, ...(f.direction ? { direction: f.direction } : {}) }, categoryId: f.categoryId, priority: f.priority }); fb.toast('נוצר. הרץ "סיווג מחדש" כדי להחיל על תנועות קיימות.'); r.reload(); }}>צור כלל</button>
      </Card>
      <Card title={`כללים (${r.data.length})`}>
        <table className="data"><thead><tr><th>תנאי</th><th>קטגוריה</th><th>פגיעות</th><th>סטטוס</th><th /></tr></thead>
          <tbody>{r.data.map((x) => (
            <tr key={x.id}>
              <td>{x.conditions.signature ? `${({ exact: '=', contains: 'מכיל', regex: '~' } as Record<string, string>)[x.conditions.signature.op]} "${x.conditions.signature.value}"` : '—'}{x.conditions.direction && <span className="text-xs text-muted"> · {x.conditions.direction === 'debit' ? 'חיוב' : 'זיכוי'}</span>}</td>
              <td><CategoryName id={x.category_id} /></td><td>{x.hits_count}</td>
              <td className="space-x-1">{x.conflict && <Badge tone="red">מתנגש</Badge>}{x.dead && <Badge>לא תפס 6 חודשים</Badge>}</td>
              <td className="whitespace-nowrap"><Toggle checked={x.is_active} onChange={async (v) => { await put(`/api/rules/${x.id}`, { name: x.name, conditions: x.conditions, categoryId: x.category_id, priority: x.priority, isActive: v }); r.reload(); }} /><button className="btn-ghost text-xs" onClick={async () => { await del(`/api/rules/${x.id}`); r.reload(); }}>מחק</button></td>
            </tr>
          ))}</tbody></table>
      </Card>
    </div>
  );
}

function Directory() {
  const d = useApi<{ id: string; pattern: string; match_type: string; category_id: string; ambiguous: boolean; is_active: boolean; source: string }[]>('/api/lists/directory');
  const [f, setF] = useState({ pattern: '', categoryId: null as string | null, ambiguous: false });
  const [q, setQ] = useState('');
  if (!d.data) return <Spinner />;
  return (
    <div className="space-y-3">
      <Card title="הוסף עסק למאגר">
        <div className="grid gap-2 md:grid-cols-4"><input className="input md:col-span-2" placeholder="שם העסק" value={f.pattern} onChange={(e) => setF({ ...f, pattern: e.target.value })} /><CategoryPicker value={f.categoryId} onPick={(c) => setF({ ...f, categoryId: c })} compact /><Toggle checked={f.ambiguous} onChange={(v) => setF({ ...f, ambiguous: v })} label="עסק רב-תחומי" /></div>
        <button className="btn-primary mt-2" disabled={!f.pattern || !f.categoryId} onClick={async () => { await post('/api/lists/directory', { pattern: f.pattern, categoryId: f.categoryId, ambiguous: f.ambiguous }); d.reload(); }}>הוסף</button>
      </Card>
      <Card title={`מאגר עסקים (${d.data.length})`} actions={<input className="input w-40" placeholder="חיפוש" value={q} onChange={(e) => setQ(e.target.value)} />}>
        <p className="mb-2 text-xs text-muted">נבדק עם גבולות מילה; ההתאמה הארוכה ביותר מנצחת (פזגז לפני פז). הסיווגים הידניים שלך גוברים על המאגר.</p>
        <table className="data"><tbody>{d.data.filter((x) => !q || x.pattern.includes(q)).slice(0, 300).map((x) => (
          <tr key={x.id} className={x.is_active ? '' : 'opacity-40'}><td>{x.pattern}</td><td><CategoryName id={x.category_id} /></td><td>{x.ambiguous && <Badge tone="amber">רב-תחומי</Badge>}{x.source !== 'seed' && <Badge tone="blue">שלי</Badge>}</td>
            <td><Toggle checked={x.is_active} onChange={async (v) => { await patch(`/api/lists/directory/${x.id}`, { isActive: v }); d.reload(); }} /></td></tr>
        ))}</tbody></table>
      </Card>
    </div>
  );
}

const LISTS: Record<string, string> = { card_settlement: 'תבניות חיוב כרטיס בעו"ש', generic_name: 'שמות גנריים (לא לומדים מהם)', refund_word: 'מילות זיכוי', salary_word: 'מילות משכורת', savings_word: 'מילות חיסכון/פנסיה', securities_word: 'מילות קניית ניירות ערך', transfer_word: 'מילות העברה', cash_word: 'מילות מזומן', fee_word: 'מילות עמלה', loan_word: 'מילות הלוואה', credit_line_word: 'מילות מסגרת', noise_token: 'מילות רעש', city: 'ערים (מוסרות מהשם)', intermediary: 'מתווכי תשלום' };

function Lists() {
  const t = useApi<{ id: string; list: string; term: string; is_active: boolean }[]>('/api/lists/terms');
  const [list, setList] = useState('card_settlement');
  const [term, setTerm] = useState('');
  if (!t.data) return <Spinner />;
  return (
    <Card title="רשימות עסקיות (הכל ניתן לעריכה, שום דבר לא קבוע בקוד)">
      <div className="mb-3 flex gap-2"><select className="input" value={list} onChange={(e) => setList(e.target.value)}>{Object.entries(LISTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select><input className="input" value={term} onChange={(e) => setTerm(e.target.value)} placeholder="ערך חדש" /><button className="btn-primary" disabled={!term} onClick={async () => { await post('/api/lists/terms', { list, term }); setTerm(''); t.reload(); }}>הוסף</button></div>
      <div className="flex flex-wrap gap-1">{t.data.filter((x) => x.list === list).map((x) => <button key={x.id} className={`chip ${x.is_active ? 'surface-2' : 'text-muted line-through opacity-70'}`} onClick={async () => { await patch(`/api/lists/terms/${x.id}`, { isActive: !x.is_active }); t.reload(); }}>{x.term}</button>)}</div>
    </Card>
  );
}

function Reclassify() {
  const [scope, setScope] = useState<'unreviewed' | 'all'>('unreviewed');
  const [p, setP] = useState<null | { total: number; changes: unknown[]; grouped: { from: string | null; to: string; count: number; amount: number }[]; monthlyImpact: { month: string; incomeBefore: number; incomeAfter: number; expenseBefore: number; expenseAfter: number; warning: boolean }[]; token: string }>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();
  return (
    <Card title="סיווג מחדש – תצוגה מקדימה, החלה, ביטול">
      <p className="mb-2 text-sm text-muted">סיווגים ידניים לעולם לא משתנים. קודם רואים בדיוק מה ישתנה ואיך זה משפיע על כל חודש, ורק אז מחילים. כל ריצה ניתנת לביטול מלא.</p>
      <div className="mb-3 flex gap-2"><select className="input w-48" value={scope} onChange={(e) => setScope(e.target.value as 'all')}><option value="unreviewed">רק לא נבדקו</option><option value="all">הכל (חוץ מידני)</option></select><button className="btn-outline" disabled={busy} onClick={async () => { setBusy(true); try { setP(await post('/api/reclassify/preview', { scope })); } finally { setBusy(false); } }}>תצוגה מקדימה</button></div>
      {busy && <Spinner />}
      {p && (
        <div className="space-y-3 text-sm">
          <div>נבדקו {p.total} תנועות · ישתנו <b>{p.changes.length}</b></div>
          <table className="data"><thead><tr><th>מ-</th><th>אל</th><th>כמות</th></tr></thead><tbody>{p.grouped.slice(0, 40).map((g, i) => <tr key={i}><td><CategoryName id={g.from} /></td><td><CategoryName id={g.to} /></td><td>{g.count}</td></tr>)}</tbody></table>
          {p.monthlyImpact.some((m) => m.incomeAfter !== m.incomeBefore || m.expenseAfter !== m.expenseBefore) && (
            <table className="data"><thead><tr><th>חודש</th><th>הכנסה לפני→אחרי</th><th>הוצאה לפני→אחרי</th></tr></thead>
              <tbody>{p.monthlyImpact.filter((m) => m.incomeAfter !== m.incomeBefore || m.expenseAfter !== m.expenseBefore).map((m) => <tr key={m.month} className={m.warning ? 'alert-critical' : ''}><td>{m.month}{m.warning && ' ⚠️ שינוי מעל 20%'}</td><td>{(m.incomeBefore / 100).toFixed(0)} → {(m.incomeAfter / 100).toFixed(0)}</td><td>{(m.expenseBefore / 100).toFixed(0)} → {(m.expenseAfter / 100).toFixed(0)}</td></tr>)}</tbody></table>
          )}
          <p className="text-xs text-muted">"החל" מעדכן גם את הניקוד וההסבר של תנועות שהקטגוריה שלהן לא משתנה.</p>
          <button className="btn-primary" disabled={!p.total} onClick={async () => { const r = await post<{ batchId: string; changed: number }>('/api/reclassify/apply', { scope, token: p.token }); fb.undoable(`עודכנו ${r.changed} תנועות`, async () => { await post('/api/undo', { batchId: r.batchId }); }); setP(null); }}>החל</button>
        </div>
      )}
    </Card>
  );
}
