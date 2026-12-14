import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { patch, post, put, del, withConfirm } from '../lib/api.ts';
import { ACCOUNT_KIND_HE, date, dateTime, ils } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Empty, Field, Modal, Money, Spinner, Toggle } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { Icon } from '../components/icons.tsx';
import { PageTitle } from '../components/Shell.tsx';
import { ScrapeProgress, type ScrapeStep } from '../components/ScrapeProgress.tsx';

interface Login { id: string; institution_kind: 'bank' | 'credit_card' | 'other'; institution_code: string; name_he: string; display_name: string; is_active: boolean; otp_status: string; otp_pending_since: string | null; consecutive_failures: number; stopped_reason: string | null; last_success_at: string | null; last_error_class: string | null; next_run_at: string | null; runs: { started: string; finished: string | null; result: string | null; new: number; updated: number; error: string | null; screen?: string | null; steps?: ScrapeStep[] | null }[] | null }
interface Account { openingBalance: number; openingBalanceDate: string | null; id: string; kind: string; displayName: string; last4: string | null; currency: string; loginId: string | null; institution: string | null; fundingAccountId: string | null; overdraftLimit: number; scrapedBalanceIncludesLimit: boolean | null; lowBalanceThreshold: number | null; includeInStats: boolean; showBalance: boolean; isActive: boolean; billingDay: number | null; prepaid: { countMode: string; discountPct: number; balanceSource: string; loadRule: { textContains?: string[] } | null } | null; balance: { balance_raw: string; balance_actual: string; available_credit: string | null; as_of: string } | null }
interface Institution { code: string; name_he: string; kind: string; login_fields: string[] }

const ERR_HE: Record<string, string> = { otp_needed: 'מחכה לקוד', bad_credentials: 'פרטים שגויים', account_blocked: 'חשבון חסום', bot_blocked: 'האתר חסם כרובוט', site_changed: 'המסך הצפוי לא הופיע', timeout: 'פג זמן', network: 'רשת', error: 'שגיאה' };
const LOGIN_GROUPS = [['bank', 'בנקים'], ['credit_card', 'כרטיסי אשראי'], ['other', 'אחר']] as const;
const FIELD_HE: Record<string, string> = { username: 'שם משתמש', password: 'סיסמה', userCode: 'קוד משתמש', id: 'תעודת זהות', num: 'קוד מזהה', card6Digits: '6 ספרות אחרונות של הכרטיס', nationalID: 'תעודת זהות', email: 'אימייל', phoneNumber: 'טלפון' };

/** Banks, then the card companies, each company's accounts next to each other; what was added by hand comes last. */
const byCompany = (a: Account, b: Account) => {
  const rank = (x: Account) => (!x.institution ? 2 : x.kind === 'checking' || x.kind === 'savings' ? 0 : 1);
  return rank(a) - rank(b) || (a.institution ?? '').localeCompare(b.institution ?? '') || a.displayName.localeCompare(b.displayName, 'he');
};

export function AccountsPage() {
  const logins = useApi<Login[]>('/api/logins');
  const handoffs = useApi<{ id: string; kind: string; login: string }[]>('/api/handoffs');
  const accounts = useApi<(Account & { nextBill?: string | null; upcoming?: { date: string; amount: number; count: number; installments: number; pending: number }[] })[]>('/api/accounts');
  const listed = [...(accounts.data ?? [])].sort(byCompany);
  const forecast = useApi<{ cards?: { accountId: string; chargeDate: string; projected: number; remaining: number; explanation: string }[] }[]>('/api/forecast');
  const projOf = (id: string) => forecast.data?.flatMap((f) => f.cards ?? []).find((c) => c.accountId === id);
  const NextCharge = ({ a }: { a: { id: string; kind: string; nextBill?: string | null; upcoming?: { date: string; amount: number; count: number; installments: number; pending: number }[] } }) => {
    if (a.kind !== 'credit_card') return null;
    // "The next bill" is the one on the card's billing day; anything dated otherwise is shown as its own line.
    const u = a.upcoming?.find((x) => x.date === a.nextBill);
    const offDay = a.upcoming?.filter((x) => x !== u && (!u || x.date < u.date)) ?? [];
    const later = u ? a.upcoming?.filter((x) => x.date > u.date) ?? [] : [];
    const p = projOf(a.id);
    if (!u && !offDay.length && !p) return <div className="text-xs text-muted">אין חיוב רשום כרגע</div>;
    return (
      <div className="mt-0.5 text-xs">
        {u && <div>חיוב הבא {date(u.date)}: <b className="money">{ils(u.amount)}</b> <span className="text-muted">({u.count} עסקאות{u.installments ? `, מתוכן תשלומים ${ils(u.installments)}` : ''}{u.pending ? `, זמניות ${ils(u.pending)}` : ''}) · כפי שמופיע בחברת האשראי</span></div>}
        {p && p.remaining > 0 && <div className="text-muted" title={p.explanation}>צפי סופי לפי הקצב: <span className="money rounded px-1" style={{ border: '1px dashed var(--s2)' }}>{ils(p.projected / 100)}</span></div>}
        {offDay.map((x) => <div key={x.date} className="text-muted">מחוץ למועד החיוב, {date(x.date)}: {x.amount < 0 ? 'זיכוי' : 'חיוב'} <span className="money">{ils(Math.abs(x.amount))}</span> ({x.count} עסקאות)</div>)}
        {later.length > 0 && <div className="text-muted">אחריו: {later.slice(0, 2).map((x) => `${date(x.date)} ${ils(x.amount)}`).join(' · ')}</div>}
      </div>
    );
  };
  const [add, setAdd] = useState(false);
  const [credsOf, setCredsOf] = useState<Login | null>(null);
  const [edit, setEdit] = useState<Account | null>(null);
  const [newManual, setNewManual] = useState(false);
  const fb = useFeedback();
  const scrapeSettings = useApi<{ general: { timezone: string }; scrape: { enabled: boolean; allowedHours: { from: string; to: string } } }>('/api/settings');
  const runningName = logins.data?.find((l) => l.runs?.[0] && !l.runs[0].finished)?.display_name ?? null;
  const due = (l: Login) => l.is_active && !l.stopped_reason && !!l.next_run_at && new Date(l.next_run_at).getTime() <= Date.now() + 5_000;
  /** Why a requested scrape has not started yet (null = it is not waiting). */
  const waitingFor = (l: Login): string | null => {
    if (!due(l) || (l.runs?.[0] && !l.runs[0].finished)) return null;
    const c = scrapeSettings.data;
    if (c && !c.scrape.enabled) return 'לא תרוץ: "סריקה אוטומטית" כבויה בהגדרות ← סריקה. כל עוד היא כבויה גם "סרוק עכשיו" לא פועל.';
    if (c) {
      const hm = new Intl.DateTimeFormat('en-GB', { timeZone: c.general.timezone, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
      const { from, to } = c.scrape.allowedHours;
      if (!(from <= to ? hm >= from && hm <= to : hm >= from || hm <= to)) return `ממתינה: סריקות רצות רק בין ${from} ל-${to} (הגדרות ← סריקה). תתחיל ב-${from}.`;
    }
    return runningName ? `בתור: ממתינה שהסריקה של "${runningName}" תסתיים` : 'בתור: תתחיל תוך כדקה';
  };
  // Follow a running scrape closely and a queued one more slowly; both stop by themselves.
  const every = runningName ? 2000 : logins.data?.some(due) ? 5000 : 0;
  useEffect(() => { if (!every) return; const t = setInterval(logins.reload, every); return () => clearInterval(t); }, [every, logins.reload]);
  // When a scrape ends, balances and card bills have changed too.
  const wasRunning = useRef(false);
  const reloadAccounts = accounts.reload;
  useEffect(() => { if (wasRunning.current && !runningName) reloadAccounts(); wasRunning.current = !!runningName; }, [runningName, reloadAccounts]);
  const [picked, setPicked] = useState<Record<string, string | null>>({}); // login → the run opened from the history bars
  return (
    <div className="space-y-4">
      <PageTitle actions={<><button className="btn-outline" onClick={() => setNewManual(true)}>+ ארנק / נטען / ידני</button><button className="btn-primary" onClick={() => setAdd(true)}>+ חיבור בנק/כרטיס</button></>}>חשבונות</PageTitle>
      {!!handoffs.data?.length && (
        <Card title="נדרש אישור ידני">
          {handoffs.data.map((h) => (
            <Link key={h.id} className="btn-primary mb-2 block text-center" to={`/handoff/${h.id}`}>{h.login}: {h.kind === 'captcha' ? 'לאשר שאתה לא רובוט' : 'לעבור מסך שהסורק נתקע בו'}</Link>
          ))}
        </Card>
      )}
      <Card title="בריאות סריקה">
        <p className="mb-2 text-xs text-muted">הסריקה רצה לבד ולא מחכה לך. אם בנק מבקש קוד – החשבון מסומן "מחכה לקוד" והשאר ממשיכים; הזן את הקוד כאן והסריקה הבאה תשתמש בו. אחרי 2 כשלונות "סיסמה שגויה" הסריקה נעצרת כדי למנוע נעילה בבנק.</p>
        {!logins.data ? <Spinner /> : !logins.data.length ? <Empty>עדיין אין חיבורים</Empty> : (
          <div className="space-y-5">{LOGIN_GROUPS.map(([kind, title]) => {
            const group = logins.data!.filter((l) => l.institution_kind === kind)
              .sort((a, b) => a.institution_code.localeCompare(b.institution_code) || a.display_name.localeCompare(b.display_name, 'he'));
            return group.length > 0 && (
              <section key={kind} className="space-y-3">
                <h3 className="text-sm font-semibold">{title}</h3>
                {group.map((l) => (
                  <div key={l.id} className="rounded-xl p-3 border hairline">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div><b>{l.display_name}</b> <span className="text-xs text-muted">{l.name_he}</span>
                      <div className="mt-1 flex flex-wrap gap-1 text-xs">
                        <LoginStatus l={l} />
                        <Badge>OTP: {({ unknown: 'לא ידוע', never: 'לא מבקש', sometimes: 'לפעמים', always: 'תמיד' } as Record<string, string>)[l.otp_status]}</Badge>
                      </div>
                      <div className="mt-1 text-xs text-muted">הצלחה אחרונה: {l.last_success_at ? dateTime(l.last_success_at) : 'עדיין לא'} · הבאה: {!l.is_active ? 'מושהה' : l.stopped_reason ? 'עצורה' : l.next_run_at && new Date(l.next_run_at).getTime() <= Date.now() ? 'בדקה הקרובה' : dateTime(l.next_run_at)}</div>
                      {l.runs?.[0]?.finished && l.runs[0].result !== 'ok' && l.runs[0].error && <div className="mt-1.5 rounded-lg alert-warning px-2.5 py-1.5 text-xs" style={{ color: 'var(--warning-ink)' }}>סיבת הכישלון האחרון: <span dir="auto">{l.runs[0].error}</span></div>}
                      {l.runs?.[0]?.finished && l.runs[0].result !== 'ok' && (
                        <div className="mt-1.5 max-w-xl text-xs leading-relaxed text-secondary">
                          {l.runs[0].result === 'site_changed' && <p>הסורק לא זיהה את המסך שהבנק הציג. היכנס בעצמך לאתר הבנק ובדוק אם מחכים לך שם הודעה, אישור תנאים, החלפת סיסמה או קוד.</p>}
                          {l.runs[0].error?.includes('detached Frame') && <p>הדף של הבנק התחלף בזמן שהסורק קרא ממנו. "שלבי הסריקה" מראים באיזה שלב זה קרה.</p>}
                          {l.runs[0].screen && <details className="mt-1.5"><summary className="cursor-pointer font-semibold">מה הבנק הציג ומה קרה לפני הכישלון</summary><pre dir="auto" className="mt-1 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg surface-2 p-2 font-sans">{l.runs[0].screen}</pre></details>}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {(l.otp_pending_since || l.stopped_reason === 'otp_required') && <button className="btn-primary text-xs" onClick={async () => { const code = await fb.ask('קוד האימות שקיבלת מהבנק', { numeric: true }); if (!code) return; await post(`/api/logins/${l.id}/otp`, { code }); fb.toast('הקוד נשמר – הסריקה תתחיל בדקה הקרובה'); logins.reload(); }}>הזן קוד</button>}
                      <button className="btn-outline text-xs" disabled={!l.is_active || !!l.stopped_reason || !!(l.runs?.[0] && !l.runs[0].finished)} onClick={async () => { await post(`/api/logins/${l.id}/scrape-now`); fb.toast('הבקשה נקלטה – ההתקדמות תוצג כאן'); logins.reload(); }}>סרוק עכשיו</button>
                      {l.stopped_reason && <button className="btn-outline text-xs" onClick={async () => { await patch(`/api/logins/${l.id}`, { resume: true }); logins.reload(); }}>חדש סריקה</button>}
                      <button className="btn-ghost text-xs" title="סריקה חד-פעמית מתאריך מוקדם יותר. תנועות קיימות לא ישוכפלו." onClick={async () => { const m = await fb.ask('כמה חודשים אחורה למשוך? (עד 120; הבנק עצמו עשוי להגביל)', { placeholder: '36', numeric: true }); const n = Number(m); if (!m || !Number.isInteger(n) || n < 1 || n > 120) return; const r = await post<{ message: string }>(`/api/logins/${l.id}/backfill`, { months: n }); fb.toast(r.message); logins.reload(); }}>משוך היסטוריה</button>
                      <button className="btn-ghost text-xs" onClick={() => setCredsOf(l)}>עדכן סיסמה</button>
                      <button className="btn-ghost text-xs" style={{ color: 'var(--critical-ink)' }} onClick={async () => {
                        if (!(await fb.confirm(`למחוק את פרטי ההתחברות של "${l.display_name}"? התנועות שכבר נסרקו נשארות. דורש קוד מטלגרם.`))) return;
                        const r = await withConfirm('bank_credentials', { deleteLogin: l.id }, (c) => del<{ message: string }>(`/api/logins/${l.id}`, c), fb.ask);
                        if (r) { fb.toast(r.message); logins.reload(); }
                      }}>מחק חיבור</button>
                      <Toggle checked={l.is_active} label={l.is_active ? 'פעיל' : 'מושהה'} onChange={async (v) => { await patch(`/api/logins/${l.id}`, { isActive: v }); logins.reload(); }} />
                    </div>
                  </div>
                  {waitingFor(l) && <div className="mt-2 flex items-center gap-2 rounded-lg surface-2 px-2.5 py-2 text-[13px]"><Icon name="history" size={15} />{waitingFor(l)}</div>}
                  {(() => {
                    const latest = l.runs?.[0];
                    if (!latest) return null;
                    const running = !latest.finished;
                    const chosen = l.runs!.find((r) => r.started === picked[l.id]) ?? null;
                    const run = chosen ?? (running ? null : latest);
                    const trouble = !running && latest.steps?.some((x) => x.status === 'failed');
                    return (
                      <>
                        {running && <div className="mt-2 rounded-xl surface-2 p-3"><div className="mb-2 text-[13px] font-semibold">הסריקה רצה עכשיו</div><ScrapeProgress steps={latest.steps ?? []} finished={false} /></div>}
                        {/* The past scans stay closed until asked for. */}
                        <details className="mt-2" onToggle={(e) => { if (!(e.target as HTMLDetailsElement).open && chosen) setPicked((x) => ({ ...x, [l.id]: null })); }}>
                          <summary className="cursor-pointer py-1 text-[13px] font-medium">היסטוריית סריקות{trouble && <span style={{ color: 'var(--critical-ink)' }}> · יש שלב שנכשל</span>}</summary>
                          <div className="mt-1 flex flex-wrap items-center gap-x-0.5 gap-y-1" aria-label="30 הסריקות האחרונות">
                            {l.runs!.slice().reverse().map((r) => (
                              <button key={r.started} type="button" className="px-0.5 py-1" title={`${dateTime(r.started)} – ${r.result ?? '…'} (${r.new} חדשות)`} aria-label={`שלבי הסריקה מ-${dateTime(r.started)}`} onClick={() => setPicked((x) => ({ ...x, [l.id]: r.started }))}>
                                <span className="block h-4 w-2 rounded-sm" style={{ background: !r.finished ? 'var(--brand-a)' : r.result === 'ok' ? 'var(--good)' : r.result === 'otp_needed' ? 'var(--warning)' : r.result ? 'var(--critical)' : 'var(--surface-3)', outline: picked[l.id] === r.started ? '2px solid var(--text-primary)' : undefined }} />
                              </button>
                            ))}
                            <span className="ms-2 text-[11px] text-muted">לחץ על פס כדי לראות את שלבי אותה סריקה</span>
                          </div>
                          {run && (
                            <div className="mt-1 rounded-xl surface-2 p-3">
                              <div className="mb-2 text-xs text-muted">התחילה {dateTime(run.started)}{run.result === 'ok' ? ' · הצליחה' : run.error ? ` · ${run.error}` : ''}</div>
                              <ScrapeProgress steps={run.steps ?? []} finished={!!run.finished} />
                            </div>
                          )}
                        </details>
                      </>
                    );
                  })()}
                  </div>
                ))}
              </section>
            );
          })}</div>
        )}
      </Card>
      <Card title="חשבונות">
        {!accounts.data ? <Spinner /> : (<>
          {/* Phones: one card per account (the table hid the settings button off-screen). */}
          <div className="space-y-2 md:hidden">{listed.map((a) => (
            <button key={a.id} className={`flex w-full items-center justify-between gap-3 rounded-xl border hairline p-3 text-start ${a.isActive ? '' : 'opacity-50'}`} onClick={() => setEdit(a)}>
              <div className="min-w-0">
                <div className="truncate font-medium">{a.displayName}{a.last4 && <span className="text-xs text-muted"> ·{a.last4}</span>}</div>
                <div className="text-xs text-muted">{ACCOUNT_KIND_HE[a.kind]}{a.overdraftLimit ? ` · מסגרת ${ils(a.overdraftLimit)}` : ''}{a.includeInStats ? '' : ' · לא בסטטיסטיקה'}</div>
                <NextCharge a={a} />
              </div>
              <div className="flex shrink-0 items-center gap-2">{a.balance ? <Money value={Number(a.balance.balance_actual)} colored /> : <span className="text-muted">—</span>}<span className="text-xs text-[var(--brand-a)]">הגדרות</span></div>
            </button>
          ))}</div>
          <table className="data hidden md:table"><thead><tr><th>חשבון</th><th>סוג</th><th>יתרה / חיוב הבא</th><th>מסגרת</th><th>בסטטיסטיקה</th><th /></tr></thead>
            <tbody>{listed.map((a) => (
              <tr key={a.id} className={a.isActive ? '' : 'opacity-50'}>
                <td>{a.displayName}{a.last4 && <span className="text-xs text-muted"> ·{a.last4}</span>}</td>
                <td>{ACCOUNT_KIND_HE[a.kind]}{a.prepaid && <span className="text-xs text-muted"> ({a.prepaid.discountPct}% הנחה)</span>}</td>
                <td>{a.balance ? <><Money value={Number(a.balance.balance_actual)} colored />{a.balance.balance_raw !== a.balance.balance_actual && <div className="text-xs text-muted">הבנק מציג {ils(Number(a.balance.balance_raw))} (כולל מסגרת)</div>}</> : a.kind === 'credit_card' ? null : '—'}<NextCharge a={a} /></td>
                <td>{a.overdraftLimit ? ils(a.overdraftLimit) : '—'}{a.balance?.available_credit ? <div className="text-xs text-muted">פנוי {ils(Number(a.balance.available_credit))}</div> : null}</td>
                <td>{a.includeInStats ? '✓' : '✗'}</td>
                <td><button className="btn-ghost text-xs" onClick={() => setEdit(a)}>הגדרות</button></td>
              </tr>
            ))}</tbody></table>
        </>)}
      </Card>
      {credsOf && <UpdateCreds l={credsOf} onClose={() => { setCredsOf(null); logins.reload(); }} />}
      {add && <AddLogin onClose={() => { setAdd(false); logins.reload(); }} />}
      {edit && <AccountSettings a={edit} all={accounts.data ?? []} onClose={() => { setEdit(null); accounts.reload(); }} />}
      {newManual && <NewManual onClose={() => { setNewManual(false); accounts.reload(); }} />}
    </div>
  );
}

function LoginStatus({ l }: { l: Login }) {
  const last = l.runs?.[0];
  if (last && !last.finished) return <Badge tone="blue" icon="history">סורק עכשיו…</Badge>;
  if (l.stopped_reason) return <Badge tone="red" icon="alert">הופסק: {ERR_HE[l.stopped_reason] ?? l.stopped_reason}</Badge>;
  if (l.otp_pending_since) return <Badge tone="amber" icon="info">מחכה לקוד</Badge>;
  if (!l.is_active) return <Badge>מושהה</Badge>;
  if (!last) return <Badge icon="history">טרם נסרק</Badge>;
  if (last.result !== 'ok') return <Badge tone="amber" icon="alert">נכשל: {ERR_HE[last.result ?? ''] ?? last.result}</Badge>;
  return <Badge tone="green" icon="check">תקין · {last.new} חדשות</Badge>;
}

/** The phone's keyboard must not change what is typed: no capital first letter, no correction. */
function CredFields({ fields, creds, onChange }: { fields: string[]; creds: Record<string, string>; onChange: (c: Record<string, string>) => void }) {
  return <>{fields.map((f) => <Field key={f} label={FIELD_HE[f] ?? f}><input className="input" dir="ltr" type={f === 'password' ? 'password' : 'text'} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} value={creds[f] ?? ''} onChange={(e) => onChange({ ...creds, [f]: e.target.value })} /></Field>)}</>;
}

function UpdateCreds({ l, onClose }: { l: Login; onClose: () => void }) {
  const inst = useApi<Institution[]>('/api/institutions');
  const [creds, setCreds] = useState<Record<string, string>>({});
  const fb = useFeedback();
  const fields = inst.data?.find((i) => i.code === l.institution_code)?.login_fields;
  return (
    <Modal open onClose={onClose} title={`עדכון פרטי התחברות – ${l.display_name}`}>
      {!fields ? <Spinner /> : <div className="space-y-3">
        <p className="text-xs text-muted">יש להזין את כל השדות, בדיוק כמו בכניסה לאתר של {l.name_he}. נדרש קוד אישור מטלגרם, ואחריו מתחילה סריקה.</p>
        <CredFields fields={fields} creds={creds} onChange={setCreds} />
        <button className="btn-primary w-full" disabled={fields.some((f) => !creds[f])} onClick={async () => {
          const r = await withConfirm('bank_credentials', { loginId: l.id }, (c) => put(`/api/logins/${l.id}/credentials`, { credentials: creds, ...c }), fb.ask);
          if (!r) { fb.toast('לא נשמר: לא הוזן קוד אישור', 'error'); return; }
          fb.toast('הפרטים עודכנו (מוצפנים – רק שירות הסריקה יכול לפתוח אותם)');
          onClose();
        }}>שמור והתחל סריקה</button>
      </div>}
    </Modal>
  );
}

function AddLogin({ onClose }: { onClose: () => void }) {
  const inst = useApi<Institution[]>('/api/institutions');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [creds, setCreds] = useState<Record<string, string>>({});
  const fb = useFeedback();
  const sel = inst.data?.find((i) => i.code === code);
  return (
    <Modal open onClose={onClose} title="חיבור בנק או כרטיס">
      <div className="space-y-3">
        <p className="text-xs text-muted">הפרטים מוצפנים בדפדפן-שרת עם מפתח ציבורי – רק שירות הסריקה יכול לפתוח אותם, ואף מסך לא מציג אותם שוב. נדרש קוד אישור מטלגרם.</p>
        <Field label="מוסד"><select className="input" value={code} onChange={(e) => { setCode(e.target.value); setName(inst.data?.find((i) => i.code === e.target.value)?.name_he ?? ''); setCreds({}); }}><option value="" />{inst.data?.map((i) => <option key={i.code} value={i.code}>{i.name_he}</option>)}</select></Field>
        {sel && <>
          <Field label="שם תצוגה"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          <CredFields fields={sel.login_fields} creds={creds} onChange={setCreds} />
          <button className="btn-primary w-full" onClick={async () => {
            const r = await withConfirm('bank_credentials', { institution: code, displayName: name }, (c) => post<{ message: string }>('/api/logins', { institution: code, displayName: name, credentials: creds, ...c }), fb.ask);
            if (r) { fb.toast(r.message); onClose(); }
          }}>שמור והתחל סריקת בדיקה</button>
        </>}
      </div>
    </Modal>
  );
}

function AccountSettings({ a, all, onClose }: { a: Account; all: Account[]; onClose: () => void }) {
  const [f, setF] = useState({ ...a, prepaidCountMode: a.prepaid?.countMode ?? 'purchase', prepaidDiscountPct: a.prepaid?.discountPct ?? 0, prepaidBalanceSource: a.prepaid?.balanceSource ?? 'computed', loadText: (a.prepaid?.loadRule?.textContains ?? []).join(', ') });
  const fb = useFeedback();
  return (
    <Modal open onClose={onClose} title={`הגדרות – ${a.displayName}`}>
      <div className="space-y-3">
        <Field label="שם"><input className="input" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></Field>
        <Field label="סוג"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{Object.entries(ACCOUNT_KIND_HE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        {f.kind === 'checking' && <>
          <Field label="מסגרת עו״ש (₪)" help="היתרה תמיד תוצג אמיתית – בלי המסגרת. המסגרת הפנויה מוצגת בנפרד."><input className="input" dir="ltr" value={f.overdraftLimit} onChange={(e) => setF({ ...f, overdraftLimit: Number(e.target.value) || 0 })} /></Field>
          <Field label="האם הבנק מציג יתרה שכוללת את המסגרת?" help="אם לא ידוע – המערכת תזהה ותשאל אותך בתור הבדיקה.">
            <select className="input" value={f.scrapedBalanceIncludesLimit === null ? '' : String(f.scrapedBalanceIncludesLimit)} onChange={(e) => setF({ ...f, scrapedBalanceIncludesLimit: e.target.value === '' ? null : e.target.value === 'true' })}><option value="">לא ידוע</option><option value="true">כן – להחסיר את המסגרת</option><option value="false">לא – היתרה כבר אמיתית</option></select>
          </Field>
          <Field label="סף התראה ליתרה נמוכה (₪, לא חובה)"><input className="input" dir="ltr" value={f.lowBalanceThreshold ?? ''} onChange={(e) => setF({ ...f, lowBalanceThreshold: e.target.value === '' ? null : Number(e.target.value) })} /></Field>
        </>}
        {f.kind === 'credit_card' && <>
          <Field label="מחויב מחשבון" help="התחזית תדע מאיזה עו״ש יורד החיוב ומתי."><select className="input" value={f.fundingAccountId ?? ''} onChange={(e) => setF({ ...f, fundingAccountId: e.target.value || null })}><option value="">לא מוגדר</option>{all.filter((x) => x.kind === 'checking').map((x) => <option key={x.id} value={x.id}>{x.displayName}</option>)}</select></Field>
          <Field label="יום חיוב רגיל" help="מידע בלבד – דפי חיוב נבנים לפי תאריך החיוב בפועל, כך שחיוב באמצע חודש או חיוב נדחה לא נחשב חוסר."><input type="number" min={1} max={31} className="input" value={f.billingDay ?? ''} onChange={(e) => setF({ ...f, billingDay: e.target.value ? Number(e.target.value) : null })} /></Field>
        </>}
        {f.kind === 'prepaid' && <>
          <Field label="מתי נספרת ההוצאה" help="בקנייה = מדויק, בקטגוריה האמיתית. בטעינה = כשאין פירוט קניות. אף פעם לא שניהם."><select className="input" value={f.prepaidCountMode} onChange={(e) => setF({ ...f, prepaidCountMode: e.target.value })}><option value="purchase">בכל קנייה (מומלץ)</option><option value="load">בטעינה</option></select></Field>
          <Field label="אחוז הנחה בטעינה" help="למשל משלם 90 על 100 → 10. הקניות ייספרו בעלות האפקטיבית."><input className="input" dir="ltr" value={f.prepaidDiscountPct} onChange={(e) => setF({ ...f, prepaidDiscountPct: Number(e.target.value) || 0 })} /></Field>
          <Field label="מקור יתרה" help="נסרקת = המספר שהאתר מחזיר. בחברת אשראי זה סכום החיוב הבא, לא מה שנשאר בכרטיס."><select className="input" value={f.prepaidBalanceSource} onChange={(e) => setF({ ...f, prepaidBalanceSource: e.target.value })}><option value="computed">מחושבת (סכום בכרטיס פחות הקניות)</option><option value="scraped">נסרקת</option></select></Field>
          {f.prepaidBalanceSource === 'computed' && <>
            <Field label="יתרה בכרטיס (₪)" help="מה שיש בכרטיס עכשיו. כל קנייה מכאן והלאה יורדת ממנה."><input type="number" inputMode="decimal" className="input" dir="ltr" value={f.openingBalance || ''} onChange={(e) => setF({ ...f, openingBalance: Number(e.target.value) || 0, openingBalanceDate: f.openingBalanceDate ?? new Date().toLocaleDateString('en-CA') })} /></Field>
            <Field label="נכון לתאריך" help="קניות מהתאריך הזה והלאה מופחתות. ריק = כל הקניות בכרטיס."><input type="date" className="input" dir="ltr" value={f.openingBalanceDate ?? ''} onChange={(e) => setF({ ...f, openingBalanceDate: e.target.value || null })} /></Field>
          </>}
          <Field label="איך לזהות את חיוב הטעינה באשראי" help="מילים שמופיעות בחיוב, מופרדות בפסיק (למשל: תו הזהב, BUYME)"><input className="input" value={f.loadText} onChange={(e) => setF({ ...f, loadText: e.target.value })} /></Field>
        </>}
        <div className="flex flex-wrap gap-4">
          <Toggle checked={f.includeInStats} onChange={(v) => setF({ ...f, includeInStats: v })} label="כלול בסטטיסטיקה" />
          <Toggle checked={f.showBalance} onChange={(v) => setF({ ...f, showBalance: v })} label="הצג יתרה" />
          <Toggle checked={f.isActive} onChange={(v) => setF({ ...f, isActive: v })} label="פעיל" />
        </div>
        <button className="btn-primary w-full" onClick={async () => {
          await patch(`/api/accounts/${a.id}`, {
            displayName: f.displayName, kind: f.kind, overdraftLimit: f.overdraftLimit, scrapedBalanceIncludesLimit: f.scrapedBalanceIncludesLimit, lowBalanceThreshold: f.lowBalanceThreshold,
            fundingAccountId: f.fundingAccountId, billingDay: f.billingDay, includeInStats: f.includeInStats, showBalance: f.showBalance, isActive: f.isActive,
            ...(f.kind === 'prepaid' ? { openingBalance: f.openingBalance, openingBalanceDate: f.openingBalanceDate, prepaidCountMode: f.prepaidCountMode, prepaidDiscountPct: f.prepaidDiscountPct, prepaidBalanceSource: f.prepaidBalanceSource, prepaidLoadRule: { textContains: f.loadText.split(',').map((s) => s.trim()).filter(Boolean) } } : {}),
          });
          fb.toast('נשמר – הסטטיסטיקה חושבה מחדש');
          onClose();
        }}>שמור</button>
      </div>
    </Modal>
  );
}

function NewManual({ onClose }: { onClose: () => void }) {
  const [f, setF] = useState({ kind: 'wallet', displayName: '', currency: 'ILS', openingBalance: '0' });
  return (
    <Modal open onClose={onClose} title="חשבון ידני">
      <div className="space-y-3">
        <Field label="סוג"><select className="input" value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}><option value="wallet">ארנק מזומן</option><option value="prepaid">כרטיס נטען / שובר</option><option value="manual">ידני (CSV)</option><option value="savings">חיסכון</option></select></Field>
        <Field label="שם"><input className="input" value={f.displayName} onChange={(e) => setF({ ...f, displayName: e.target.value })} /></Field>
        <div className="grid grid-cols-2 gap-2"><Field label="מטבע"><input className="input" dir="ltr" value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} /></Field><Field label="יתרת פתיחה"><input className="input" dir="ltr" value={f.openingBalance} onChange={(e) => setF({ ...f, openingBalance: e.target.value })} /></Field></div>
        <button className="btn-primary w-full" onClick={async () => { await post('/api/accounts', { ...f, openingBalance: Number(f.openingBalance) }); onClose(); }}>צור</button>
      </div>
    </Modal>
  );
}

export { del };
