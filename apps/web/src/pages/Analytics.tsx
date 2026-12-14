/**
 * Analytics: dashboard widgets (FinQL definitions) + a FinQL "workspace" (like a small MATLAB):
 * write, run, see errors with hints, verify, save – or ask Gemini in Hebrew and get FinQL back.
 */
import { useState } from 'react';
import { useSearchParams } from 'react-router';
import { del, post, put } from '../lib/api.ts';
import { useApi } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { Badge, Card, Spinner, Tabs } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { ExplainModal, FinqlChart, type MetricResult } from '../components/FinqlView.tsx';
import { PaceCard } from '../components/PaceCard.tsx';
import { YearView } from '../components/YearView.tsx';
import { MonthPicker, Widget } from './Home.tsx';

interface Def { id: string; name: string; source_text: string; author: string; placement: { visible?: boolean; order?: number } | null }
type RunResult = { ok: true; source: string; metrics: MetricResult[] } | { ok: false; source: string | null; parseError?: { message: string; line: number; col: number; hint?: string }; issues?: { path: string; message: string; hint?: string }[] };

const EXAMPLES = [
  'metric "אוכל בחופשה" where bucket = expense and category in tree("אוכלים בחוץ") and trip = "שם הטיול" value sum(spend) by category period all',
  'metric "יציאות מול הכנסה" value sum(spend where category in tree("אוכלים בחוץ")) / sum(earn) * 100 period last 6 full months by month show line',
  'metric "עלות המרה" from transactions value sum(fx_cost) period last 12 months by month show bar',
  'metric "הוצאות גמישות" where bucket = expense and essentiality = flexible value sum(spend) by category period this month show bar limit 10',
];

export function AnalyticsPage() {
  const [tab, setTab] = useState<'dash' | 'year' | 'lab'>('dash');
  const [empty, setEmpty] = useState<Set<string>>(new Set());
  const defs = useApi<Def[]>('/api/finql/definitions');
  const [explain, setExplain] = useState<string | null>(null);
  const fb = useFeedback();
  const [sp, setSp] = useSearchParams();
  const asOf = /^\d{4}-\d{2}$/.test(sp.get('m') ?? '') ? sp.get('m') : null;
  const setMonth = (m: string | null) => { const n = new URLSearchParams(sp); if (m) n.set('m', m); else n.delete('m'); setSp(n, { replace: true }); };
  const cur = useApi<{ month: string; range: { start: string; end: string } }>('/api/stats/overview');
  const sel = useApi<{ month: string; range: { start: string; end: string } }>(asOf ? `/api/stats/overview?month=${asOf}` : null);
  const shown = asOf ? sel.data : cur.data;
  return (
    <div>
      <PageTitle sub={tab === 'year' ? 'השנה נספרת עד החודש שנבחר.' : '"החודש" ו"6 חודשים אחרונים" בכל הגרפים נספרים לפי החודש שנבחר.'} actions={tab !== 'lab' && shown && <MonthPicker month={shown.month} current={cur.data?.month ?? null} range={shown.range} onChange={setMonth} />}>ניתוח</PageTitle>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'dash', label: 'לוח' }, { id: 'year', label: 'השנה' }, ...(MEMBER ? [] : [{ id: 'lab' as const, label: 'מעבדת FinQL / שאל את ה-AI' }])]} />
      {tab === 'year' && <YearView month={asOf} />}
      {tab === 'dash' && (
        !defs.data ? <Spinner /> : (
          <div className="gap-3 lg:columns-2">
            <div className="mb-3 break-inside-avoid"><PaceCard month={asOf} /></div>
            {defs.data.filter((d) => d.placement?.visible !== false).map((d) => (
              <div key={d.id} className={empty.has(d.id) ? 'hidden' : 'mb-3 break-inside-avoid'}>
                <Widget def={d} asOf={asOf} onEmpty={(e) => setEmpty((s) => { if (s.has(d.id) === e) return s; const n = new Set(s); if (e) n.add(d.id); else n.delete(d.id); return n; })} onExplain={() => setExplain(d.source_text)} actions={!MEMBER && <>
                  <button className="shrink-0 text-xs text-muted hover:text-secondary" title="הסתר" onClick={async () => { await put(`/api/finql/definitions/${d.id}`, { placement: { ...(d.placement ?? {}), visible: false } }); defs.reload(); }}>הסתר</button>
                  {d.author !== 'system' && <button className="shrink-0 text-xs text-muted hover:text-[var(--critical-ink)]" onClick={async () => { if (await fb.confirm('למחוק את הווידג\'ט?')) { await del(`/api/finql/definitions/${d.id}`); defs.reload(); } }}>מחק</button>}
                </>} />
              </div>
            ))}
            {empty.size > 0 && <p className="mb-3 break-inside-avoid px-1 text-[12.5px] text-muted">בלי נתונים בתקופה הזו, ולכן לא מוצגים: {defs.data.filter((d) => empty.has(d.id) && d.placement?.visible !== false).map((d) => d.name).join(' · ')}</p>}
            {!MEMBER && defs.data.some((d) => d.placement?.visible === false) && (
              <Card title="ווידג'טים מוסתרים">{defs.data.filter((d) => d.placement?.visible === false).map((d) => <button key={d.id} className="chip me-2 surface-2" onClick={async () => { await put(`/api/finql/definitions/${d.id}`, { placement: { ...(d.placement ?? {}), visible: true } }); defs.reload(); }}>+ {d.name}</button>)}</Card>
            )}
          </div>
        )
      )}
      {!MEMBER && tab === 'lab' && <Lab onSaved={() => { defs.reload(); setTab('dash'); }} />}
      {explain && <ExplainModal asOf={asOf} source={explain} onClose={() => setExplain(null)} />}
    </div>
  );
}

function Lab({ onSaved }: { onSaved: () => void }) {
  const [src, setSrc] = useState(EXAMPLES[0]!);
  const [ask, setAsk] = useState('');
  const [res, setRes] = useState<RunResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [aiInfo, setAiInfo] = useState<{ ok: boolean; text: string } | null>(null);
  const [asking, setAsking] = useState(false);
  const askAi = async () => {
    if (ask.trim().length < 3 || asking) return;
    setAsking(true); setBusy(true); setAiInfo(null); setRes(null);
    try {
      const r = await post<{ ok: boolean; source: string | null; attempts: number; explanation: string | null; issues: { message: string }[]; result?: RunResult }>('/api/finql/ai', { request: ask });
      if (r.ok && r.source) { setSrc(r.source); setRes(r.result ?? null); setAiInfo({ ok: true, text: r.explanation ?? 'הסטטיסטיקה נכתבה ונבדקה.' }); }
      else setAiInfo({ ok: false, text: r.explanation ?? `לא הצלחתי להפוך את השאלה לחישוב: ${r.issues.map((i) => i.message).join('; ')}` });
    } catch (e) { setAiInfo({ ok: false, text: (e as Error).message }); } finally { setAsking(false); setBusy(false); }
  };
  const [explain, setExplain] = useState<{ i: number; keys?: (string | null)[] | null; month?: string | null } | null>(null);
  const catalog = useApi<{ sources: Record<string, { he: string; fields: Record<string, { type: string; he: string; values?: string[] }> }>; categories: string[]; accounts: string[]; trips: string[]; groups: string[] }>('/api/finql/catalog');
  const fb = useFeedback();
  const run = async (s = src) => { setAiInfo(null); setBusy(true); try { setRes(await post<RunResult>('/api/finql/run', { source: s, verify: true })); } finally { setBusy(false); } };
  return (
    <div className="grid gap-3 lg:grid-cols-3">
      <div className="space-y-3 lg:col-span-2">
        <Card title="🤖 שאל בעברית – Gemini בונה את החישוב, והמערכת מריצה אותו על הנתונים שלך">
          <div className="flex gap-2"><input className="input" value={ask} onChange={(e) => setAsk(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void askAi()} placeholder="למשל: כמה הוצאתי על אוכל בחוץ ב-3 החודשים האחרונים?" />
            <button className="btn-primary shrink-0" disabled={asking || ask.trim().length < 3} onClick={() => void askAi()}>{asking ? 'חושב…' : 'שאל'}</button></div>
          <p className="mt-1.5 text-xs text-muted">אל Gemini נשלחים רק השאלה ושמות הקטגוריות, החשבונות והטיולים. סכומים ותנועות לא נשלחים: את החישוב עושה המערכת.</p>
          {asking && <Spinner label="Gemini בונה את החישוב… זה לוקח עד דקה" />}
          {aiInfo && <div className={`mt-2 rounded-xl p-2.5 text-sm ${aiInfo.ok ? 'surface-2' : 'alert-critical text-[var(--critical-ink)]'}`}>{aiInfo.text}</div>}
          {aiInfo?.ok && res?.ok && <div className="mt-2 space-y-3">{res.metrics.map((m, i) => (
            <div key={i} className="card-flat !p-3">
              <div className="mb-1 flex items-center justify-between gap-2"><b className="text-sm">{m.name}</b><button className="btn-ghost text-xs" onClick={() => setExplain({ i })}>איך חושב?</button></div>
              <FinqlChart m={m} onPick={(_key, month, x) => setExplain({ i, keys: x?.keys ?? null, month })} />
            </div>
          ))}</div>}
        </Card>
        <Card title="עורך FinQL" actions={<><button className="btn-outline" disabled={busy} onClick={() => run()}>▶ הרץ ואמת</button><button className="btn-primary" disabled={!res?.ok} onClick={async () => { const name = await fb.ask('שם לווידג\'ט'); if (!name) return; await post('/api/finql/definitions', { name, source: src }); fb.toast('נשמר ללוח'); onSaved(); }}>שמור ללוח</button></>}>
          <textarea className="input h-40 font-mono text-xs" dir="ltr" value={src} onChange={(e) => setSrc(e.target.value)} spellCheck={false} />
          <div className="mt-2 flex flex-wrap gap-1">{EXAMPLES.map((e, i) => <button key={i} className="chip surface-2" onClick={() => { setSrc(e); void run(e); }}>דוגמה {i + 1}</button>)}</div>
        </Card>
        {busy && !asking && <Spinner label="מריץ…" />}
        {res && !res.ok && (
          <Card title="❌ ההגדרה לא עברה בדיקה (לא הורץ כלום)">
            {res.parseError && <div className="text-sm">שורה {res.parseError.line}, עמודה {res.parseError.col}: {res.parseError.message}{res.parseError.hint && <div className="text-muted">{res.parseError.hint}</div>}</div>}
            <ul className="text-sm">{res.issues?.map((i, k) => <li key={k}>• {i.message}{i.hint && <span className="text-muted"> – {i.hint}</span>}</li>)}</ul>
          </Card>
        )}
        {!aiInfo?.ok && res?.ok && res.metrics.map((m, i) => (
          <Card key={i} title={m.name} actions={<>{m.verified === true ? <Badge tone="green">✓ אומת</Badge> : m.verified === false ? <Badge tone="red">פער באימות</Badge> : null}<button className="btn-ghost text-xs" onClick={() => setExplain({ i })}>איך חושב?</button></>}>
            <FinqlChart m={m} onPick={(_key, month, x) => setExplain({ i, keys: x?.keys ?? null, month })} />
            <details className="mt-2 text-xs text-muted"><summary>SQL שנוצר (פרמטרי, קריאה בלבד)</summary><pre dir="ltr" className="overflow-auto">{m.sql}</pre></details>
          </Card>
        ))}
      </div>
      <Card title="מה מותר בשפה">
        {!catalog.data ? <Spinner /> : (
          <div className="space-y-3 text-xs">
            {Object.entries(catalog.data.sources).map(([k, s]) => (
              <details key={k}><summary className="cursor-pointer font-semibold">{k} – {s.he}</summary>
                <ul className="mt-1 space-y-0.5">{Object.entries(s.fields).map(([f, d]) => <li key={f}><code dir="ltr">{f}</code> – {d.he}{d.values ? ` (${d.values.join(' / ')})` : ''}</li>)}</ul></details>
            ))}
            <div><b>יתרות:</b> <span dir="ltr">from balances value last(balance) by account</span></div>
            <div><b>קיבוץ (by):</b> <span dir="ltr">{catalog.data.groups.join(', ')}</span></div>
            <div><b>תקופה:</b> <span dir="ltr">this month · last month · last N [full] months [by month] · range "YYYY-MM-DD" "YYYY-MM-DD" · all</span></div>
            <details><summary className="cursor-pointer">קטגוריות ({catalog.data.categories.length})</summary><div>{catalog.data.categories.join(' · ')}</div></details>
            <details><summary className="cursor-pointer">טיולים</summary><div>{catalog.data.trips.join(' · ') || 'אין'}</div></details>
          </div>
        )}
      </Card>
      {explain && <ExplainModal source={src} metricIndex={explain.i} keys={explain.keys} month={explain.month} onClose={() => setExplain(null)} />}
    </div>
  );
}
