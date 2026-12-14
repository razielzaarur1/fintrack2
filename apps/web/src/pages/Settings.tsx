/** Every setting in the system (plan §18), with a Hebrew label + explanation, PATCH-merge, history & revert. */
import { useEffect, useState } from 'react';
import { api, get, patch, post, put, withConfirm } from '../lib/api.ts';

/** The code that confirms a change of the Telegram bot or of the account it answers (sent through the bot in use now). */
const TG_CHANGE = { telegram: 'change' };
import { dateTime } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Field, Spinner, Tabs, Toggle } from '../components/ui.tsx';
import { LogoPicker } from '../components/LogoPicker.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { GROUP_INTRO, HELP, INACTIVE, SUB_HELP, UNSENT_NOTIFICATIONS } from '../lib/settings-help.ts';
import { PageTitle } from '../components/Shell.tsx';

type Settings = Record<string, Record<string, unknown>>;
interface Meta { label: string; help?: string; options?: Record<string, string> }

const GROUPS: Record<string, { title: string; fields: Record<string, Meta> }> = {
  general: { title: 'כללי', fields: {
    timezone: { label: 'אזור זמן' }, monthStartDay: { label: 'יום תחילת חודש', help: 'למשל 10 → החודש הוא 10 עד 9. 29–31 בחודש קצר → היום האחרון.' },
    monthStartMode: { label: 'החודש מתחיל', options: { fixed_day: 'ביום קבוע', salary_arrival: 'ביום כניסת המשכורת' } }, baseCurrency: { label: 'מטבע בסיס' },
    theme: { label: 'ערכת נושא', options: { system: 'לפי המכשיר', light: 'בהיר', dark: 'כהה' } }, lockAfterMinutes: { label: 'נעילה אחרי (דקות)' }, tmaBaseUrl: { label: 'כתובת Mini App (https)', help: 'הפורט החיצוני של ה-TMA, לכפתור "פתח" בטלגרם' },
  } },
  scrape: { title: 'סריקה', fields: {
    enabled: { label: 'סריקה אוטומטית' }, schedule: { label: 'מתי לסרוק', options: { twice_daily: 'פעם בבוקר ופעם בערב', interval: 'כל כמה שעות' } },
    morning: { label: 'חלון הבוקר' }, evening: { label: 'חלון הערב' }, intervalHours: { label: 'תדירות (שעות)' }, allowedHours: { label: 'שעות מותרות' }, jitterMinutes: { label: 'פיזור אקראי (דקות)', help: 'שהסריקה לא תרוץ בדיוק באותה דקה כל יום' },
    firstScrapeMonthsBack: { label: 'סריקה ראשונה – חודשים אחורה' }, overlapDays: { label: 'חפיפה בכל סריקה (ימים)' }, timeoutMinutes: { label: 'זמן מקסימלי לחשבון (דקות)' },
    concurrency: { label: 'סריקות במקביל' }, failuresBeforeStop: { label: 'כשלונות "סיסמה שגויה" עד עצירה', help: 'מונע נעילת חשבון בבנק' },
    otpBehavior: { label: 'כשבנק מבקש קוד', options: { skip_and_retry: 'לדלג ולנסות בחלון הבא', notify_once: 'להודיע פעם אחת ולדלג' } }, maxOtpRetries: { label: 'ניסיונות עם בקשת קוד עד עצירה' },
  } },
  ingest: { title: 'קליטה וזמניות', fields: {
    pendingMatchDays: { label: 'חלון התאמת זמנית→סופית (ימים)' }, pendingMatchAmountPct: { label: 'סטיית סכום מותרת (%)' }, pendingMaybeCancelledDays: { label: '"אולי בוטלה" אחרי (ימים)' },
    pendingFindingDays: { label: 'ממצא על זמנית תקועה אחרי (ימים)' }, pendingAutoVoidDays: { label: 'ביטול אוטומטי של זמנית אחרי (ימים, 0=לעולם לא)' },
    updateChangedAmounts: { label: 'לעדכן סכום שהבנק שינה (אם לא נערך ידנית)' }, memoAmountParsing: { label: 'פענוח סכום מתוך הפרטים כשהסכום 0' },
  } },
  stats: { title: 'סטטיסטיקה', fields: {
    installmentMode: { label: 'עסקאות תשלומים', options: { by_charge: 'לפי חיוב (כל תשלום בחודש שלו)', by_deal: 'לפי עסקה (כל הסכום בחודש הקנייה)' } },
    includePending: { label: 'לכלול תנועות זמניות' }, includeClosedAccounts: { label: 'לכלול חשבונות סגורים' },
    cashWithdrawal: { label: 'משיכת מזומן', options: { expense: 'הוצאה (מזומן לא מפורט)', transfer_to_wallet: 'העברה לארנק (ההוצאות נספרות מהארנק)' } },
    refundMonth: { label: 'זיכוי נספר ב', options: { refund_month: 'חודש הזיכוי', purchase_month: 'חודש הקנייה המקורית' } },
    separateFeesTo: { label: 'שורת עמלה נפרדת (מקושרת לקנייה)', options: { purchase_category: 'בקטגוריית הקנייה', fees_category: 'בקטגוריית עמלות' } },
    averageMonths: { label: 'חודשים לממוצע' }, averageIncludeCurrent: { label: 'לכלול חודש נוכחי בממוצע' }, averageType: { label: 'סוג ממוצע', options: { median: 'חציון', mean: 'ממוצע' } },
    excludeOutliers: { label: 'להחריג חריגים' }, employerBenefit: { label: 'הטבת מעסיק בכרטיס נטען', options: { income: 'כהכנסה', ignore: 'לא נספר' } },
  } },
  classify: { title: 'סיווג', fields: {
    tauAuto: { label: 'סף סיווג אוטומטי (0–1)', help: '0.75 = הקטגוריה צריכה לקבל 75 מתוך 100 הנקודות' }, tauSuggest: { label: 'סף הצעה + בדיקה', help: '0.35 = מ-35 נקודות הקטגוריה מוצעת ונכנסת לתור בדיקה' }, minMargin: { label: 'פער מינימלי מהמקום השני', help: '0.2 = 20 נקודות' }, historyHalfLifeDays: { label: 'חצי חיים להיסטוריה (ימים)', help: 'סיווגים ישנים שוקלים פחות' },
    learningMode: { label: 'למידה', options: { off: 'כבויה', after_n: 'אחרי N סיווגים עקביים', immediate: 'מיד' } }, learningN: { label: 'N' },
    useMerchantDirectory: { label: 'להשתמש במאגר עסקים' }, useCardSector: { label: 'להשתמש בקטגוריית חברת האשראי' }, aiForLeftovers: { label: 'Gemini לשאריות' }, aiMinConfidence: { label: 'ביטחון מינימלי ל-AI' },
    salaryMinAmount: { label: 'משכורת – סכום מינימלי (₪)' }, salaryMinMonths: { label: 'משכורת – חודשים לזיהוי' }, refundLookbackDays: { label: 'ימים אחורה לחיפוש קנייה של זיכוי' },
  } },
  links: { title: 'קישורים', fields: { auto: { label: 'קישור אוטומטי לפי סוג', options: { auto: 'אוטומטי', suggest: 'הצעה', off: 'כבוי' } }, minScore: { label: 'ציון מינימלי' }, minRunnerUpGap: { label: 'פער מינימלי מהמועמד השני', help: 'פחות מזה = "באיזה מהם מדובר?"' }, settlementBusinessDays: { label: 'חלון חיוב כרטיס (ימי עסקים)' }, transferDays: { label: 'חלון העברה עצמית (ימים)' } } },
  checks: { title: 'בדיקות חריגה', fields: { fxSpreadPctWarn: { label: 'התראה על מרווח המרה מעל (%)' }, duplicateWindowDays: { label: 'חלון כפילות (ימים)' }, disabled: { label: 'בדיקות כבויות (מופרדות בפסיק)' } } },
  aiAudit: { title: 'ביקורת AI תקופתית', fields: { enabled: { label: 'פעיל' }, everyDays: { label: 'כל כמה ימים' }, monthsBack: { label: 'חודשים אחורה' }, webSearch: { label: 'חיפוש ברשת לעסקים לא מוכרים' } } },
  recurring: { title: 'חיובים קבועים', fields: { minOccurrences: { label: 'הופעות מינימום' }, windowMonths: { label: 'מתוך חודשים' }, dayTolerance: { label: 'סטיית יום' }, amountTolerancePct: { label: 'סטיית סכום (%)' }, detectIncome: { label: 'לזהות גם הכנסות' }, requireApproval: { label: 'נדרש אישור לפני כניסה לתחזית' }, maybeEndedMonths: { label: '"אולי הסתיים" אחרי (חודשים)' } } },
  forecast: { title: 'תזרים', fields: { horizonDays: { label: 'טווח תחזית (ימים)' }, includeExpectedIncome: { label: 'לכלול הכנסות צפויות' }, estimateCardSpendUntilClose: { label: 'להעריך קניות עד סגירת הכרטיס' }, alertDaysBeforeCharge: { label: 'התראה כמה ימים לפני חיוב גדול מהיתרה' } } },
  budgets: { title: 'תקציבים', fields: { autoSuggest: { label: 'הצעות אוטומטיות' }, rollover: { label: 'גלגול יתרה כברירת מחדל' }, alertAtPct: { label: 'התראה באחוזים (מופרדים בפסיק)' }, monthlyCoach: { label: 'מאמן חודשי' }, planChecker: { label: 'בודק תוכנית' } } },
  ai: { title: 'Gemini', fields: { enabled: { label: 'AI פעיל' }, models: { label: 'מודל לכל שימוש', help: 'ריק = אוטומטי: מודל קל למשימות קטנות, חזק יותר לעבודה כבדה, ומעבר אוטומטי למודל הבא כשנגמרת מכסה. בחירה ידנית תנוסה ראשונה.' }, dailyCostCapUsd: { label: 'תקרה יומית ($)' }, monthlyCostCapUsd: { label: 'תקרה חודשית ($)' }, send: { label: 'מה נשלח (מספרי חשבון/כרטיס/ת"ז/טלפון לעולם לא נשלחים)' } } },
  mcp: { title: 'Claude / MCP', fields: { enabled: { label: 'MCP פעיל' }, readOnly: { label: 'קריאה בלבד' }, groups: { label: 'הרשאות' }, maxBulkRecords: { label: 'מקסימום רשומות לעדכון מרובה' }, showBalances: { label: 'Claude רואה יתרות' }, ratePerMinute: { label: 'קריאות לדקה' }, restrictToTailscaleLogins: { label: 'הגבלה למשתמשי Tailscale' }, logRetentionDays: { label: 'שמירת יומן (ימים, 0=לנצח)' } } },
  security: { title: 'אבטחה', fields: { telegramConfirmFor: { label: 'פעולות שדורשות קוד מטלגרם' }, watchdogAlerts: { label: 'התראת watchdog על גישה לקונטיינרים' } } },
  backup: { title: 'גיבוי', fields: { everyHours: { label: 'כל כמה שעות' }, keepDays: { label: 'שמירה (ימים)' }, restoreTestEveryDays: { label: 'בדיקת שחזור כל (ימים)' } } },
};

const SUB_HE: Record<string, string> = {
  bank: 'בנקים', credit_card: 'כרטיסים', prepaid: 'נטענים', from: 'מ', to: 'עד', classify: 'סיווג', audit: 'ביקורת', receipts: 'קבלות', finql: 'סטטיסטיקות', coach: 'מאמן',
  rawData: 'נתונים גולמיים', classificationTrace: 'הסבר סיווג', notes: 'הערות', balances: 'יתרות', readTransactions: 'קריאת תנועות', editTransactions: 'עריכת תנועות',
  bulkEdit: 'עריכה מרובה', categoriesRules: 'קטגוריות וכללים', settings: 'הגדרות', recurring: 'חיובים קבועים',
  settles_statement: 'חיוב כרטיס', transfer_pair: 'העברה עצמית', prepaid_load_pair: 'טעינת נטען', refund_of: 'זיכוי', installment_of: 'תשלומים', fee_of: 'עמלה',
};

interface RouterTask { task: string; label: string; purpose: string; manual: string; auto: string | null; next: string[] }
interface ModelState { model: string; tier: string | null; usedToday: number; limit: number | null; blockedUntil: string | null; reason: string | null }
/** Live view of the automatic model choice: per task what runs now, and every model's usage / block. */
interface ScanStatus { scanId: string; state: 'running' | 'done' | 'partial' | 'failed'; startedAt: string; finishedAt?: string; phase: string; total: number; done: number; requests: number; counts?: Record<string, number>; error?: string }
export const SCAN_KIND_HE: Record<string, string> = { newly_classified: 'היו בלי סיווג – סווגו', changed: 'הסיווג השתנה', ai_boosted: 'AI חיזק את הציון', manual_mismatch: 'סיווג ידני שלא מתאים לדעת AI', ai_disagrees: 'AI חולק (הסיווג נשאר)', still_unclassified: 'עדיין בלי סיווג' };

/** Full-history scan: every transaction is listed and answered on its own, then the engine re-weighs. Manual stays manual. */
function AiFullScan() {
  const st = useApi<{ status: ScanStatus | null; open: Record<string, number> }>('/api/ai/scan');
  const fb = useFeedback();
  const running = st.data?.status?.state === 'running';
  useEffect(() => { if (!running) return; const t = setInterval(st.reload, 3000); return () => clearInterval(t); }, [running, st.reload]);
  const s = st.data?.status;
  const start = async (monthsBack: number | null) => {
    if (!(await fb.confirm(`לשלוח ל-Gemini ${monthsBack ? `את ${monthsBack} החודשים האחרונים` : 'את כל ההיסטוריה'}? כל התנועות נשלחות ברשימות של 150, ומתקבלת תשובה לכל תנועה בנפרד. סיווגים ידניים לא ישתנו – אם AI חושב שהם לא מתאימים תקבל התראה בתור הבדיקה.`))) return;
    await post('/api/ai/scan', { monthsBack });
    fb.toast('הסריקה התחילה – אפשר להמשיך לעבוד');
    st.reload();
  };
  const resume = async () => { await post('/api/ai/scan', { resume: true }); fb.toast('ממשיך מאיפה שעצר'); st.reload(); };
  return (
    <Card title="סריקת AI לכל התנועות">
      <p className="mb-3 text-[13px] leading-relaxed text-secondary">מתאים לפעם הראשונה או אחרי שינוי קטגוריות. Gemini מקבל את רשימת התנועות ונותן לכל תנועה התפלגות הסתברויות, והמנוע משקלל אותה עם שאר הראיות (קטגוריית כרטיס, היסטוריה, מאגר). התוצאות מחולקות בתור הבדיקה ← "סריקת AI".</p>
      <div className="flex flex-wrap gap-2">
        <button className="btn-primary" disabled={running} onClick={() => start(null)}>סרוק את כל ההיסטוריה</button>
        <button className="btn-outline" disabled={running} onClick={() => start(12)}>רק 12 חודשים</button>
        <button className="btn-outline" disabled={running} onClick={() => start(3)}>רק 3 חודשים</button>
      </div>
      {s && (
        <div className="mt-3 rounded-xl surface-2 p-3 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">{s.state === 'running' ? <Badge tone="blue">רץ עכשיו</Badge> : s.state === 'done' ? <Badge tone="green" icon="check">הסתיים</Badge> : s.state === 'partial' ? <Badge tone="amber" icon="alert">נעצר באמצע</Badge> : <Badge tone="red">נכשל</Badge>}<span>{s.phase}</span><span className="text-xs text-muted">התחיל {dateTime(s.startedAt)}</span></div>
          {s.state === 'running' && s.total > 0 && <div className="mt-2 h-1.5 overflow-hidden rounded-full surface-3"><span className="block h-full rounded-full" style={{ width: `${Math.round((s.done / s.total) * 100)}%`, background: 'var(--brand-a)' }} /></div>}
          {s.total > 0 && <div className="mt-1 text-xs text-muted">התקבלה תשובה על {s.done} מתוך {s.total} תנועות · {s.requests} בקשות ל-Gemini{s.state === 'running' ? ' בהרצה הזו' : ''}</div>}
          {s.error && <div className="mt-1 break-words text-xs" dir="auto" style={{ color: 'var(--critical-ink)' }}>{s.error}</div>}
          {(s.state === 'partial' || s.state === 'failed') && <div className="mt-2"><button className="btn-primary !py-1.5 text-xs" onClick={resume}>{s.done > 0 ? `המשך מאיפה שעצר (${s.total - s.done} תנועות נשארו)` : 'נסה שוב'}</button>{s.done > 0 && <span className="ms-2 text-xs text-muted">מה שכבר נענה נשמר</span>}</div>}
          {st.data && Object.keys(st.data.open).length > 0 && <div className="mt-2 flex flex-wrap gap-1.5">{Object.entries(st.data.open).map(([k, n]) => <a key={k} href={`/review?kind=ai_scan&scan=${k}`} className="chip surface-1 !py-1 text-xs">{SCAN_KIND_HE[k] ?? k} · {n}</a>)}</div>}
        </div>
      )}
    </Card>
  );
}

function AiRouterPanel() {
  const r = useApi<{ tasks: RouterTask[]; models: ModelState[] }>('/api/ai/router');
  if (r.error) return <p className="text-xs text-muted">{r.error}</p>;
  if (!r.data) return <Spinner />;
  const TIER: Record<string, string> = { lite: 'קל', flash: 'בינוני', pro: 'חזק' };
  return (
    <Card title="בחירת מודל – מה רץ עכשיו">
      {/* Stacked rows, not a table: four columns of long model names do not fit a phone. */}
      <div className="divide-y divide-[var(--line)]">{r.data.tasks.map((t) => (
        <div key={t.task} className="py-2 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5"><span className="font-semibold">{t.label}</span><span className="flex items-center gap-1.5">{t.manual && <Badge tone="violet">ידני</Badge>}<bdi dir="ltr">{t.next[0] ?? '—'}</bdi></span></div>
          <div className="mt-0.5 break-words text-[11.5px] text-muted">{t.manual && <>אוטומטי היה: <bdi dir="ltr">{t.auto ?? '—'}</bdi> · </>}גיבוי: <bdi dir="ltr">{t.next.slice(1, 3).join(' → ') || '—'}</bdi></div>
        </div>
      ))}</div>
      <details className="mt-3 text-[13px]"><summary className="cursor-pointer text-muted">כל המודלים ({r.data.models.filter((m) => m.tier).length})</summary>
        <div className="mt-2 divide-y divide-[var(--line)]">{r.data.models.filter((m) => m.tier).map((m) => (
          <div key={m.model} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-1.5">
            <span><bdi dir="ltr" className="break-all">{m.model}</bdi> <span className="text-xs text-muted">· {TIER[m.tier!] ?? ''} · <span className="num">{m.usedToday}{m.limit ? ` / ~${m.limit}` : ''}</span> בקשות ב-24 שעות</span></span>
            {m.blockedUntil ? <Badge tone="amber">{m.reason} – עד {dateTime(m.blockedUntil)}</Badge> : <Badge tone="green">זמין</Badge>}
          </div>
        ))}</div>
      </details>
    </Card>
  );
}

function Value({ v, meta, onChange, models, path }: { v: unknown; meta?: Meta; onChange: (x: unknown) => void; models: string[] | null; path?: string }) {
  if (typeof v === 'boolean') return <Toggle checked={v} onChange={onChange} label={v ? 'פועל' : 'כבוי'} />;
  if (typeof v === 'number') return <input type="number" step="any" className="input w-32" value={v} onChange={(e) => onChange(e.target.value === '' ? 0 : Number(e.target.value))} />;
  if (typeof v === 'string' && meta?.options) return <select className="input" value={v} onChange={(e) => onChange(e.target.value)}>{Object.entries(meta.options).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>;
  if (typeof v === 'string') return <input className="input" dir="ltr" value={v} onChange={(e) => onChange(e.target.value)} />;
  if (Array.isArray(v)) return <input className="input" dir="ltr" value={v.join(', ')} onChange={(e) => onChange(e.target.value.split(',').map((s) => s.trim()).filter(Boolean).map((s) => (/^\d+$/.test(s) && typeof v[0] === 'number' ? Number(s) : s)))} />;
  if (v && typeof v === 'object') {
    return (
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
        {Object.entries(v as Record<string, unknown>).map(([k, x]) => (
          // Not a <label>: a tap on the explanation must not flip the switch.
          <div key={k} className="text-xs"><span className="label">{SUB_HE[k] ?? k}</span>
            {path && SUB_HELP[`${path}.${k}`] && <span className="mb-1 block text-[11.5px] leading-snug text-muted">{SUB_HELP[`${path}.${k}`]}</span>}
            {models && typeof x === 'string' && meta?.label === 'מודל לכל שימוש'
              ? <select className="input" value={x} onChange={(e) => onChange({ ...(v as object), [k]: e.target.value })}><option value="">אוטומטי (לפי משימה ומכסה)</option>{models.map((m) => <option key={m} value={m}>{m}</option>)}</select>
              : <Value v={x} meta={meta?.options ? { label: k, options: meta.options } : undefined} onChange={(nx) => onChange({ ...(v as object), [k]: nx })} models={null} />}
          </div>
        ))}
      </div>
    );
  }
  return <span>—</span>;
}

export function SettingsPage() {
  const s = useApi<Settings>('/api/settings');
  const [draft, setDraft] = useState<Settings | null>(null);
  const [grp, setGrp] = useState('general');
  const [models, setModels] = useState<string[] | null>(null);
  const fb = useFeedback();
  // Initialise the draft once; saving one group must not wipe unsaved edits in other groups.
  useEffect(() => { if (s.data && !draft) setDraft(structuredClone(s.data)); }, [s.data, draft]);
  useEffect(() => { if (grp === 'ai' && !models) void get<string[]>('/api/ai/models').then(setModels).catch(() => setModels([])); }, [grp, models]);
  if (!draft) return <Spinner />;
  const g = draft[grp] ?? {};
  const dirty = JSON.stringify(draft[grp]) !== JSON.stringify(s.data?.[grp]);
  const dirtyGroups = new Set(Object.keys(GROUPS).filter((k) => JSON.stringify(draft[k]) !== JSON.stringify(s.data?.[k])));
  const save = async () => {
    const body = { [grp]: draft[grp] };
    // Removing a Telegram-code protection needs a code itself (server enforces the same rule).
    const was = (s.data?.security as { telegramConfirmFor?: string[] } | undefined)?.telegramConfirmFor ?? [];
    const now = (draft.security as { telegramConfirmFor?: string[] } | undefined)?.telegramConfirmFor ?? [];
    const removed = grp === 'security' ? was.filter((a) => !now.includes(a)).sort() : [];
    const r = removed.length
      ? await withConfirm('danger_zone', { removeConfirm: removed }, (c) => api('/api/settings', { method: 'PATCH', body, headers: c.confirmId ? { 'x-confirm-id': c.confirmId, 'x-confirm-code': c.confirmCode ?? '' } : {} }), fb.ask)
      : await patch('/api/settings', body);
    if (r === null) return;
    const fresh = r as Settings;
    setDraft((d) => (d ? { ...d, [grp]: structuredClone(fresh[grp]) } : d));
    fb.toast('נשמר'); s.reload();
  };
  const discard = () => setDraft((d) => (d && s.data?.[grp] ? { ...d, [grp]: structuredClone(s.data[grp]) } : d));
  return (
    <div>
      <PageTitle sub="כל שינוי נשמר רק אחרי לחיצה על שמור. אפשר לעבור בין לשוניות – השינויים נשמרים בטיוטה עד השמירה.">הגדרות</PageTitle>
      <Tabs value={grp} onChange={setGrp} tabs={[...Object.entries(GROUPS).map(([k, v]) => ({ id: k, label: dirtyGroups.has(k) ? `${v.title} •` : v.title })), { id: 'secrets', label: 'מפתחות וטלגרם' }, { id: 'notifications', label: 'התראות' }, { id: 'logo', label: 'לוגו' }, { id: 'history', label: 'היסטוריה' }]} />
      {grp === 'secrets' ? <Secrets /> : grp === 'logo' ? <LogoPicker unsaved={dirtyGroups.size > 0} /> : grp === 'notifications' ? <Notifications settings={draft} onSaved={s.reload} /> : grp === 'history' ? <History onReverted={() => { setDraft(null); s.reload(); }} /> : (
        <>
          <Card>
            {GROUP_INTRO[grp] && <p className="mb-3 rounded-xl surface-2 p-3 text-[13px] leading-relaxed text-secondary">{GROUP_INTRO[grp]}</p>}
            {/* Settings that do something first; the locked ones last. */}
            <div className="divide-y divide-[var(--line)]">
              {Object.entries(g).sort(([a], [b]) => Number(`${grp}.${a}` in INACTIVE) - Number(`${grp}.${b}` in INACTIVE)).map(([k, v]) => {
                const path = `${grp}.${k}`;
                const meta = GROUPS[grp]?.fields[k];
                const locked = INACTIVE[path];
                return (
                  <div key={path} className="py-3.5 first:pt-0">
                    <div className="flex flex-wrap items-center gap-2 text-[14px] font-semibold">{meta?.label ?? k}{locked && <Badge tone="slate">לא פעיל</Badge>}</div>
                    {HELP[path] && <p className="mt-0.5 max-w-2xl text-[12.5px] leading-relaxed text-muted">{HELP[path]}</p>}
                    {locked && <p className="mt-0.5 text-[12.5px] text-[var(--warning-ink)]">{locked}</p>}
                    <fieldset disabled={!!locked} className={`mt-2 ${locked ? 'pointer-events-none opacity-50' : ''}`}><Value v={v} meta={meta} path={path} models={grp === 'ai' ? models : null} onChange={(x) => setDraft({ ...draft, [grp]: { ...g, [k]: x } })} /></fieldset>
                  </div>
                );
              })}
            </div>
          </Card>
          {grp === 'ai' && <div className="mt-3 space-y-3"><AiRouterPanel /><AiFullScan /></div>}
          {/* Save bar: always where the eye ends up (bottom), sticky above the phone nav. */}
          <div className={`sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 mt-3 flex items-center justify-between gap-3 rounded-2xl border hairline p-3 shadow-[var(--shadow)] md:bottom-4 ${dirty ? 'glass' : 'surface-2'}`}>
            <span className="text-[13px] text-secondary">{dirty ? 'יש שינויים שלא נשמרו' : 'אין שינויים'}</span>
            <div className="flex gap-2"><button className="btn-ghost" disabled={!dirty} onClick={discard}>בטל שינויים</button><button className="btn-primary" disabled={!dirty} onClick={save}>שמור</button></div>
          </div>
        </>
      )}
    </div>
  );
}

function Secrets() {
  const s = useApi<Record<string, { set: boolean; hint: string | null }>>('/api/secrets');
  const st = useApi<{ telegramToken: boolean; telegramOwner: boolean }>('/api/setup/status');
  const fb = useFeedback();
  const NAMES: Record<string, string> = { gemini_api_key: 'מפתח Gemini', telegram_bot_token: 'טוקן בוט טלגרם' };
  const tg = st.data;
  const step = !tg?.telegramToken ? 1 : !tg.telegramOwner ? 2 : 3;
  return (
    <div className="space-y-3">
      <Card title="טלגרם">
        <div className="mb-3 flex items-center gap-2 text-sm">
          {step === 3 ? <Badge tone="green" icon="check">מחובר – קודי אישור והתראות פעילים</Badge> : step === 2 ? <Badge tone="amber" icon="info">טוקן שמור, עוד לא זוהית</Badge> : <Badge tone="red" icon="alert">לא מחובר – פעולות מסוכנות נעולות</Badge>}
        </div>
        <ol className="mb-3 list-inside list-decimal space-y-1 text-[13px] text-secondary">
          <li className={step > 1 ? 'line-through opacity-60' : ''}>הגדר טוקן בוט (מ-@BotFather) – כפתור "הגדר" למטה.</li>
          <li className={step > 2 ? 'line-through opacity-60' : ''}>פתח את הבוט בטלגרם ושלח <code>/start</code>, ואז לחץ "זהה אותי".</li>
          <li>שלח הודעת בדיקה לוודא שהכל עובד.</li>
        </ol>
        <div className="flex flex-wrap gap-2">
          <button className="btn-primary" disabled={step === 1} onClick={async () => { try { const r = await withConfirm('danger_zone', TG_CHANGE, (c) => post<{ name: string }>('/api/telegram/detect', c), fb.ask); if (!r) return; fb.toast(`זוהה: ${r.name || 'חשבון טלגרם'}`, 'ok'); st.reload(); } catch (e) { fb.toast((e as Error).message, 'error'); } }}>זהה אותי</button>
          <button className="btn-outline" disabled={step < 3} onClick={async () => { const r = await post<{ sent: boolean }>('/api/telegram/test'); fb.toast(r.sent ? 'נשלח – בדוק בטלגרם' : 'טלגרם לא מוגדר', r.sent ? 'ok' : 'error'); }}>שלח הודעת בדיקה</button>
        </div>
      </Card>
      <Card title="מפתחות (נשמרים מוצפנים, לעולם לא מוצגים)">
        {s.data && Object.entries(s.data).map(([k, v]) => (
          <div key={k} className="mb-3 flex items-center justify-between gap-2 last:mb-0">
            <div><b>{NAMES[k]}</b> <span className="text-sm text-muted">{v.set ? v.hint : 'לא מוגדר'}</span></div>
            <button className="btn-outline" onClick={async () => { const val = await fb.ask(`ערך חדש ל${NAMES[k]} (ייבדק מול השירות)`); if (!val) return; const done = k === 'telegram_bot_token' ? await withConfirm('danger_zone', TG_CHANGE, (c) => put(`/api/secrets/${k}`, { value: val.trim(), ...c }), fb.ask) : await put(`/api/secrets/${k}`, { value: val.trim() }); if (done === null) return; fb.toast(k === 'telegram_bot_token' ? 'נשמר – עכשיו שלח /start לבוט ולחץ "זהה אותי"' : 'נשמר'); s.reload(); st.reload(); }}>{v.set ? 'החלף' : 'הגדר'}</button>
          </div>
        ))}
      </Card>
    </div>
  );
}

const NOTIF_HE: Record<string, string> = {
  new_transaction: 'עסקה חדשה', anomaly: 'חריגה', budget: 'תקציב', recurring_due: 'חיוב קבוע מתקרב', recurring_price_up: 'עליית מחיר במנוי', recurring_missing: 'חיוב קבוע לא ירד',
  recurring_amount_off: 'סכום חריג בחיוב קבוע', recurring_maybe_ended: 'חיוב קבוע אולי הסתיים', recurring_new: 'חיוב קבוע חדש', card_over_balance: 'חיוב אשראי גדול מהיתרה',
  forecast_negative: 'צפי למינוס', forecast_over_limit: 'צפי לחריגה ממסגרת', salary_missing: 'משכורת לא נכנסה', salary_amount_off: 'משכורת בסכום חריג', low_balance: 'יתרה נמוכה',
  scrape_failed: 'סריקה נכשלה', scrape_handoff: 'אישור ידני בסריקה', otp_needed: 'נדרש קוד', voucher_expiry: 'תפוגת שובר', finding: 'ממצא', ai_audit: 'ביקורת AI', coach: 'מאמן', security: 'אבטחה',
};

type TestTarget = { id: string; name: string; telegram: boolean; devices: string[] };
type TestResult = { channel: 'telegram' | 'push'; device: string | null; ok: boolean; error?: string };

function TestNotices() {
  const targets = useApi<TestTarget[]>('/api/notifications/test');
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<Record<string, TestResult[]>>({});
  const send = async (id: string) => {
    setBusy(id);
    setResults(({ [id]: _, ...rest }) => rest);
    try {
      const r = await post<TestResult[]>('/api/notifications/test', { to: id });
      setResults((x) => ({ ...x, [id]: r }));
    } catch { /* the reason is already on the screen */ } finally { setBusy(null); targets.reload(); }
  };
  return (
    <Card title="בדיקת התראה">
      <p className="mb-2 text-[12.5px] leading-relaxed text-muted">שולח הודעת ניסיון, בלי נתונים, לכל הערוצים של החשבון. ״נשלחה״ אומר שטלגרם או שירות ההתראות קיבלו אותה. כדי לדעת שהגיעה, בודקים במכשיר.</p>
      <div className="divide-y divide-[var(--line)]">{targets.data?.map((t) => {
        const ways = [...(t.telegram ? ['טלגרם'] : []), ...t.devices.map((d) => `התראת דחיפה: ${d}`)];
        return (
          <div key={t.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-sm">
            <div className="min-w-[150px] flex-1">
              <b>{t.name}</b>
              <div className="text-[12.5px] text-muted">{ways.length ? ways.join(' · ') : 'אין לאן לשלוח: לא חובר טלגרם ואף מכשיר לא הפעיל התראות'}</div>
              {results[t.id]?.map((r, i) => (
                <div key={i} className="text-[12.5px]" style={r.ok ? undefined : { color: 'var(--critical-ink)' }}>{r.ok ? '✅' : '❌'} {r.channel === 'telegram' ? 'טלגרם' : r.device}: {r.ok ? 'נשלחה' : r.error}</div>
              ))}
            </div>
            <button className="btn-outline" disabled={!ways.length || busy !== null} onClick={() => void send(t.id)}>{busy === t.id ? 'שולח…' : 'שלח בדיקה'}</button>
          </div>
        );
      })}</div>
    </Card>
  );
}

type AlertChoice = { types: { id: string; label: string; hint: string | null }[]; members: { id: string; name: string; off: string[] }[] };

/** What the owner is told about each additional user. Every switch is saved at once. */
function MemberAlerts() {
  const a = useApi<AlertChoice>('/api/members/alerts');
  const [over, setOver] = useState<Record<string, boolean>>({});
  if (!a.data?.members.length) return null;
  const set = async (member: string, alert: string, on: boolean) => {
    const k = `${member}:${alert}`;
    setOver((o) => ({ ...o, [k]: on }));
    try { await put(`/api/members/${member}/alerts`, { alert, on }); } catch { setOver((o) => ({ ...o, [k]: !on })); }
  };
  return (
    <Card title="מה לדווח לי על כל משתמש נוסף">
      <p className="mb-2 text-[12.5px] leading-relaxed text-muted">כל מתג נשמר מיד. מה שכבוי עדיין נרשם בהיסטוריה של התנועה, רק בלי הודעה אליך. ניסיונות כניסה של זרים (מכשיר לא מחובר, קוד שגוי) מדווחים תמיד, כי הם לא שייכים לאף משתמש.</p>
      <div className="space-y-2">{a.data.members.map((m) => {
        const on = (t: string) => over[`${m.id}:${t}`] ?? !m.off.includes(t);
        return (
          <details key={m.id} className="rounded-2xl border hairline px-3 py-2.5" open={a.data!.members.length === 1}>
            <summary className="cursor-pointer text-sm"><b>{m.name}</b> <span className="text-[12.5px] text-muted">· {a.data!.types.filter((t) => on(t.id)).length} מתוך {a.data!.types.length} פעילות</span></summary>
            <div className="mt-2 grid gap-x-6 gap-y-3 sm:grid-cols-2">{a.data!.types.map((t) => (
              <div key={t.id}><Toggle checked={on(t.id)} onChange={(v) => void set(m.id, t.id, v)} label={t.label} />{t.hint && <div className="mt-0.5 ps-[52px] text-[11.5px] leading-snug text-muted">{t.hint}</div>}</div>
            ))}</div>
          </details>
        );
      })}</div>
    </Card>
  );
}

function Notifications({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const n = settings.notifications as { rules: Record<string, { enabled?: boolean; channel?: string; daysBefore?: number; minAmount?: number }>; quietHours: { enabled: boolean; from: string; to: string }; dailyDigest: boolean; maxPerHour: number };
  const [rules, setRules] = useState(n.rules);
  const [quiet, setQuiet] = useState(n.quietHours);
  const fb = useFeedback();
  return (
    <div className="space-y-3">
      <Card title="ערוצים" actions={<button className="btn-outline" onClick={async () => {
        const { publicKey } = await api<{ publicKey: string }>('/api/push/key');
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)) });
        await post('/api/push/subscribe', sub.toJSON());
        fb.toast('התראות דחיפה הופעלו במכשיר הזה');
      }}>הפעל התראות דחיפה במכשיר הזה</button>}>
        <p className="text-sm text-muted">אפשר לקבל כל התראה בטלגרם, כהתראת דחיפה (PWA) או לא לקבל בכלל.</p>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">בכל שורה: <b>המתג</b> מפעיל או מכבה את סוג ההתראה. <b>ערוץ</b> הוא לאן היא נשלחת. <b>מינימום ₪</b>: בסוגים שיש בהם סכום, לא נשלחת התראה על סכום קטן יותר; ריק = בלי מינימום. <b>שעות שקטות</b>: התראות רגילות ממתינות לסוף הטווח.</p>
        <p className="mt-1.5 text-[12.5px] leading-relaxed text-muted">בהודעות אין יתרות, מסגרת או קישורים לאתר. בתחזית כתוב רק כמה חסר. על תקלת סריקה נשלחת הודעה אחת, ועוד אחת אם הסריקה נעצרת או חוזרת לעבוד. התראות דחופות והודעות על תנועה חדשה לא נכנסות למגבלה של מספר ההודעות בשעה.</p>
      </Card>
      <MemberAlerts />
      <TestNotices />
      <Card title="לכל סוג התראה" actions={<button className="btn-primary" onClick={async () => { await patch('/api/settings', { notifications: { rules, quietHours: quiet } }); fb.toast('נשמר'); onSaved(); }}>שמור</button>}>
        {/* One row per notification type; wraps on phones instead of a 5-column table that scrolls sideways. */}
        <div className="divide-y divide-[var(--line)]">{Object.entries(NOTIF_HE).map(([k, label]) => {
          const r = rules[k] ?? {};
          const set = (p: Record<string, unknown>) => setRules({ ...rules, [k]: { enabled: true, channel: 'telegram', ...r, ...p } });
          const on = r.enabled ?? true;
          return (
            <div key={k} className="flex flex-wrap items-center gap-x-3 gap-y-2 py-2.5 text-sm">
              <div className="min-w-[150px] flex-1"><Toggle checked={on} onChange={(v) => set({ enabled: v })} label={label} />{UNSENT_NOTIFICATIONS.has(k) && <span className="mt-0.5 block text-[11.5px] text-[var(--warning-ink)]">עדיין לא נשלחת – המערכת לא יוצרת התראה כזאת</span>}</div>
              <div className={`flex flex-wrap items-center gap-2 ${on ? '' : 'opacity-40'}`}>
                <select aria-label="ערוץ" className="input w-28" value={r.channel ?? 'telegram'} onChange={(e) => set({ channel: e.target.value })}><option value="telegram">טלגרם</option><option value="webpush">דחיפה</option><option value="none">ללא</option></select>
                {k !== 'new_transaction' && <label className="flex items-center gap-1 text-xs text-muted">מינימום ₪<input type="number" className="input w-20" value={r.minAmount ?? ''} onChange={(e) => set({ minAmount: e.target.value === '' ? undefined : Number(e.target.value) })} /></label>}
              </div>
            </div>
          );
        })}</div>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm"><Toggle checked={quiet.enabled} onChange={(v) => setQuiet({ ...quiet, enabled: v })} label="שעות שקטות" /><input type="time" className="input w-28" value={quiet.from} onChange={(e) => setQuiet({ ...quiet, from: e.target.value })} /><span>עד</span><input type="time" className="input w-28" value={quiet.to} onChange={(e) => setQuiet({ ...quiet, to: e.target.value })} /><span className="text-xs text-muted">(התראות קריטיות ותנועות חדשות עוברות גם בשעות שקטות)</span></div>
      </Card>
    </div>
  );
}

function History({ onReverted }: { onReverted: () => void }) {
  const h = useApi<{ id: number; grp: string; before: unknown; after: unknown; actor: string; changed_at: string }[]>('/api/settings/history');
  const fb = useFeedback();
  return (
    <Card title="היסטוריית הגדרות">
      <table className="data text-xs"><tbody>{h.data?.map((x) => <tr key={x.id}><td>{dateTime(x.changed_at)}</td><td>{GROUPS[x.grp]?.title ?? x.grp}</td><td>{({ web: 'אתר', mcp: 'Claude (MCP)', system: 'מערכת', tma: 'Mini App', bot: 'בוט' } as Record<string, string>)[x.actor] ?? x.actor}</td><td><button className="text-[var(--brand-a)]" onClick={async () => { await post(`/api/settings/history/${x.id}/revert`); fb.toast('הוחזר'); onReverted(); h.reload(); }}>החזר לערך הקודם</button></td></tr>)}</tbody></table>
    </Card>
  );
}
