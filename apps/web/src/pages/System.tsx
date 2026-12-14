import { useState } from 'react';
import { del, post, withConfirm } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Empty, Spinner, Tabs } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { AdditionalUsers } from './AdditionalUsers.tsx';
import { UserActivity } from './UserActivity.tsx';

const JOB_HE: Record<string, string> = { 'ai.audit': 'ביקורת AI', 'ai.coach': 'מאמן חודשי', 'checks.daily': 'בדיקות חריגה יומיות', 'fx.fetch': 'שערי מטבע', 'ledger.nightly': 'רענון ספר חשבונות', 'pending.autovoid': 'ניקוי זמניות ישנות', 'planning.daily': 'תחזית וקבועים' };

export function SystemPage() {
  const [tab, setTab] = useState<'status' | 'audit' | 'mcp' | 'devices' | 'member' | 'activity'>('status');
  return (
    <div>
      <PageTitle>מצב מערכת ויומנים</PageTitle>
      <Tabs value={tab} onChange={setTab} tabs={[{ id: 'status', label: 'מצב' }, { id: 'audit', label: 'יומן פעולות' }, { id: 'mcp', label: 'Claude / MCP' }, { id: 'devices', label: 'מכשירים' }, { id: 'member', label: 'משתמשים נוספים' }, { id: 'activity', label: 'פעילות משתמשים' }]} />
      {tab === 'status' && <Status />}
      {tab === 'audit' && <Audit />}
      {tab === 'mcp' && <Mcp />}
      {tab === 'devices' && <Devices />}
      {tab === 'member' && <AdditionalUsers />}
      {tab === 'activity' && <UserActivity />}
    </div>
  );
}

/** One watchdog event in words. The raw record is long and has no spaces, which stretched the page on phones. */
function Watch({ w }: { w: { ts: string; action: string; after: unknown } }) {
  const a = (w.after ?? {}) as { container?: string; image?: string | null; service?: string | null; dataAccess?: boolean };
  const kind = w.action.split(':')[0]!.trim();
  const what = kind === 'volume_mount' ? 'קונטיינר חובר לנפח הנתונים' : kind.startsWith('exec') ? 'הורצה פקודה בקונטיינר' : kind === 'attach' ? (a.service ? 'התחברות לקונטיינר' : 'הופעל קונטיינר חדש') : w.action;
  return (
    <div className="border-b hairline py-2 text-xs last:border-0 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap items-center gap-x-2"><b>{dateTime(w.ts)}</b><span>{what}</span>{a.dataAccess && <Badge tone="red">גישה לנתונים</Badge>}</div>
      <div className="text-muted"><bdi dir="ltr">{[a.service ?? a.container, a.image].filter(Boolean).join(' · ')}</bdi></div>
      {w.action.includes(':') && <div className="text-muted"><bdi dir="ltr">{w.action.slice(w.action.indexOf(':') + 1).trim()}</bdi></div>}
    </div>
  );
}

function Status() {
  const s = useApi<{ logins: { display_name: string; hours_since_success: string | null; stopped_reason: string | null; last_error_class: string | null }[]; jobs: { job: string; started_at: string; status: string; details: unknown }[]; openFindings: { severity: string; n: number }[]; review: { kind: string; n: number }[]; ledgerInvariant: { title: string }[]; aiCost30d: string; watchdog: { ts: string; action: string; after: unknown }[]; outboxFailures: { type: string; error: string }[]; keyProtection: string }>('/api/system/status');
  if (!s.data) return <Spinner />;
  const d = s.data;
  return (
    <div className="grid gap-3 lg:grid-cols-2">
      <Card title="סריקות">{d.logins.map((l, i) => <div key={i} className="flex justify-between text-sm"><span>{l.display_name}</span><span>{l.stopped_reason ? <Badge tone="red">{({ bad_credentials: 'פרטים שגויים', account_blocked: 'חשבון חסום', otp_required: 'נדרש קוד' } as Record<string, string>)[l.stopped_reason] ?? l.stopped_reason}</Badge> : l.hours_since_success === null ? <Badge>טרם</Badge> : Number(l.hours_since_success) > 26 ? <Badge tone="amber">לפני {Math.round(Number(l.hours_since_success))} שעות</Badge> : <Badge tone="green">לפני {Math.round(Number(l.hours_since_success))} שעות</Badge>}</span></div>)}</Card>
      <Card title="משימות רקע">{!d.jobs.length && <Empty icon="history">עוד לא רצו משימות רקע</Empty>}{d.jobs.map((j) => <div key={j.job} className="flex justify-between text-sm"><span>{JOB_HE[j.job] ?? j.job}</span><span><Badge tone={j.status === 'ok' ? 'green' : j.status === 'error' ? 'red' : 'amber'}>{({ ok: 'הצליח', error: 'נכשל', running: 'רץ' } as Record<string, string>)[j.status] ?? j.status}</Badge> <span className="text-xs text-muted">{dateTime(j.started_at)}</span></span></div>)}</Card>
      <Card title="תקינות">
        <ul className="space-y-1 text-sm">
          <li>ספר חשבונות: {d.ledgerInvariant.length ? <Badge tone="red">{d.ledgerInvariant[0]!.title}</Badge> : <Badge tone="green">תקין – כל שקל נספר פעם אחת</Badge>}</li>
          <li>ממצאים פתוחים: {d.openFindings.map((f) => `${({ info: 'מידע', warning: 'אזהרה', critical: 'קריטי' } as Record<string, string>)[f.severity] ?? f.severity}: ${f.n}`).join(' · ') || 'אין'}</li>
          <li>תור בדיקה: {d.review.map((r) => `${({ link_choice: 'באיזה מהם מדובר', uncategorized: 'ללא סיווג', income_unclassified: 'הכנסה לא מסווגת', low_confidence: 'ביטחון נמוך', pending_match: 'התאמת זמנית', balance_limit: 'יתרה ומסגרת', pending_old: 'זמנית ישנה', duplicate: 'כפילות' } as Record<string, string>)[r.kind] ?? r.kind}: ${r.n}`).join(' · ') || 'ריק'}</li>
          <li>עלות AI ב-30 יום: ${Number(d.aiCost30d).toFixed(3)}</li>
          <li>הגנת מפתחות: <Badge tone={d.keyProtection.startsWith('tpm') ? 'green' : 'amber'}>{({ tpm2: 'TPM 2.0', tpm12: 'TPM 1.2 (TrouSerS)', file: 'קובץ (הגנה חלשה)', unknown: 'לא ידוע (סביבת פיתוח)' } as Record<string, string>)[d.keyProtection] ?? d.keyProtection}</Badge></li>
        </ul>
        {d.outboxFailures.length > 0 && <div className="mt-2 text-xs text-[var(--critical-ink)] [overflow-wrap:anywhere]">התראות שנכשלו: {d.outboxFailures.map((o) => `${o.type} (${o.error})`).join(' · ')}</div>}
      </Card>
      <Card title="ניטור גישה לשרת (watchdog)">{!d.watchdog.length ? <Empty>לא זוהתה גישה לקונטיינרים</Empty> : d.watchdog.map((w, i) => <Watch key={i} w={w} />)}</Card>
    </div>
  );
}

function Audit() {
  const a = useApi<{ id: number; ts: string; actor: string; action: string; entity: string; entity_id: string | null; before: unknown; after: unknown; batch_id: string | null; undone_at: string | null }[]>('/api/audit?limit=200');
  const batches = useApi<{ id: string; kind: string; description: string; created_at: string; undone_at: string | null }[]>('/api/batches');
  const fb = useFeedback();
  return (
    <div className="space-y-3">
      <Card title="ריצות שאפשר לבטל כיחידה">{batches.data?.length ? batches.data.map((b) => <div key={b.id} className="flex items-center justify-between text-sm"><span>{dateTime(b.created_at)} · {b.description}</span>{b.undone_at ? <Badge>בוטל</Badge> : <button className="btn-ghost text-xs" onClick={async () => { const r = await post<{ restored: number; skipped: string[] }>('/api/undo', { batchId: b.id }); fb.toast(`שוחזרו ${r.restored}${r.skipped.length ? `, דולגו ${r.skipped.length} ששונו שוב` : ''}`); batches.reload(); a.reload(); }}>בטל ריצה</button>}</div>) : <Empty>אין</Empty>}</Card>
      <Card title="כל הפעולות">
        {!a.data ? <Spinner /> : (
          <table className="data text-xs"><thead><tr><th>מתי</th><th>מי</th><th>פעולה</th><th>מה</th><th>שינוי</th><th /></tr></thead>
            <tbody>{a.data.map((x) => <tr key={x.id} className={x.undone_at ? 'opacity-40' : ''}><td>{dateTime(x.ts)}</td><td>{x.actor}</td><td>{x.action}</td><td>{x.entity}</td><td dir="ltr" className="max-w-xs truncate">{JSON.stringify(x.after)}</td>
              <td>{!x.undone_at && ['transaction', 'link'].includes(x.entity) && x.before !== null && <button className="text-[var(--brand-a)]" onClick={async () => { await post('/api/undo', { auditId: x.id }); fb.toast('בוטל'); a.reload(); }}>בטל</button>}</td></tr>)}</tbody></table>
        )}
      </Card>
    </div>
  );
}

function Mcp() {
  const tokens = useApi<{ id: string; name: string; created_at: string; expires_at: string | null; revoked_at: string | null; last_used_at: string | null }[]>('/api/mcp-tokens');
  const log = useApi<{ id: number; ts: string; tool: string; kind: string; params: unknown; scope_summary: string; viewed_ids: string[]; viewed_fields: string[]; affected_ids: string[]; status: string; error: string | null; duration_ms: number }[]>('/api/mcp-log?limit=200');
  const [newToken, setNewToken] = useState<string | null>(null);
  const fb = useFeedback();
  return (
    <div className="space-y-3">
      <Card title="חיבור Claude (Claude Code / Claude Desktop דרך Tailscale)">
        <p className="mb-2 text-sm text-muted">Claude רואה תנועות, סיווגים והסבר שלהם, קישורים וסטטיסטיקות – אף פעם לא פרטי התחברות לבנקים. ברירת מחדל: קריאה בלבד (משנים בהגדרות ← MCP). כל קריאה וכל פעולה נרשמות כאן, כולל אילו רשומות ושדות הוא ראה.</p>
        <button className="btn-primary" onClick={async () => { const name = await fb.ask('שם לטוקן (למשל: מחשב נייד)'); if (!name) return; const r = await withConfirm('mcp_token', { name }, (c) => post<{ token: string }>('/api/mcp-tokens', { name, ...c }), fb.ask); if (r) { setNewToken(r.token); tokens.reload(); } }}>צור טוקן</button>
        {newToken && <div className="mt-3 rounded-xl alert-warning p-3 text-sm"><b>שמור עכשיו – לא יוצג שוב:</b><pre dir="ltr" className="mt-1 overflow-auto text-xs">claude mcp add --transport http fintrack https://&lt;tailscale-host&gt;/mcp --header "Authorization: Bearer {newToken}"</pre></div>}
        <table className="data mt-3 text-sm"><tbody>{tokens.data?.map((t) => <tr key={t.id}><td>{t.name}</td><td className="text-xs">נוצר {dateTime(t.created_at)} · שימוש אחרון {dateTime(t.last_used_at)}</td><td>{t.revoked_at ? <Badge>בוטל</Badge> : <button className="btn-ghost text-xs" onClick={async () => { await del(`/api/mcp-tokens/${t.id}`); tokens.reload(); }}>בטל</button>}</td></tr>)}</tbody></table>
      </Card>
      <Card title="יומן MCP – כל מה ש-Claude קרא ועשה">
        {!log.data ? <Spinner /> : !log.data.length ? <Empty>עדיין אין שימוש</Empty> : (
          <table className="data text-xs"><thead><tr><th>מתי</th><th>כלי</th><th>סוג</th><th>מה</th><th>ראה</th><th>סטטוס</th></tr></thead>
            <tbody>{log.data.map((l) => (
              <tr key={l.id}><td>{dateTime(l.ts)}</td><td>{l.tool}</td><td><Badge tone={l.kind === 'write' ? 'amber' : 'slate'}>{l.kind === 'write' ? 'כתיבה' : 'קריאה'}</Badge></td>
                <td dir="ltr" className="max-w-xs truncate" title={JSON.stringify(l.params)}>{JSON.stringify(l.params)}</td>
                <td><details><summary>{l.viewed_ids.length} רשומות · {l.viewed_fields.length} שדות</summary><div dir="ltr" className="max-w-sm break-all">{l.viewed_fields.join(', ')}<br />{l.viewed_ids.slice(0, 100).join(' ')}</div></details>{l.affected_ids.length > 0 && <div>שינה: {l.affected_ids.length}</div>}</td>
                <td><Badge tone={l.status === 'ok' ? 'green' : 'red'}>{l.status}</Badge></td></tr>
            ))}</tbody></table>
        )}
      </Card>
    </div>
  );
}

function Devices() {
  const d = useApi<{ id: string; name: string; user_agent: string | null; created_at: string; last_seen_at: string | null; revoked_at: string | null; current: boolean }[]>('/api/devices');
  const [code, setCode] = useState<string | null>(null);
  const fb = useFeedback();
  return (
    <Card title="מכשירים מחוברים" actions={<button className="btn-outline" onClick={async () => { const r = await withConfirm('pair_device', {}, (c) => post<{ code: string }>('/api/devices/pairing-code', c), fb.ask); if (r) setCode(r.code); }}>חבר מכשיר נוסף</button>}>
      {code && <div className="mb-3 rounded-xl border tint-brand p-3 text-center">קוד חיבור (15 דקות): <b dir="ltr" className="text-xl tracking-widest">{code}</b></div>}
      <table className="data text-sm"><tbody>{d.data?.map((x) => <tr key={x.id} className={x.revoked_at ? 'opacity-40' : ''}><td>{x.name} {x.current && <Badge tone="green">המכשיר הזה</Badge>}</td><td className="text-xs">נראה {dateTime(x.last_seen_at)}</td><td>{!x.revoked_at && !x.current && <button className="btn-ghost text-xs" onClick={async () => { await del(`/api/devices/${x.id}`); d.reload(); }}>נתק</button>}</td></tr>)}</tbody></table>
    </Card>
  );
}
