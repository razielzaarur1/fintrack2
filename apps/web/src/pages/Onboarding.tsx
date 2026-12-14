/** First-run wizard and device pairing (no passwords: one-time code from the Telegram bot). */
import { useEffect, useState } from 'react';
import { api, post } from '../lib/api.ts';
import { Card, Field } from '../components/ui.tsx';

export function PairPage({ onPaired }: { onPaired: () => void }) {
  const [code, setCode] = useState('');
  const [name, setName] = useState(() => (/(iPhone|Android|Mac|Windows|Linux)/.exec(navigator.userAgent)?.[1] ?? 'מכשיר'));
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="mx-auto mt-16 max-w-sm p-4">
      <Card title="חיבור המכשיר">
        <p className="mb-4 text-sm text-secondary">שלח <code>/pair</code> לבוט בטלגרם וקבל קוד חד-פעמי (תקף 15 דקות). אין סיסמאות – כל מכשיר מחובר פעם אחת.</p>
        <form className="space-y-3" onSubmit={async (e) => {
          e.preventDefault();
          setErr(null);
          try { await api('/api/auth/pair', { method: 'POST', body: { code: code.trim(), name }, quiet: true }); onPaired(); } catch (x) { setErr((x as Error).message); }
        }}>
          <Field label="קוד חיבור"><input className="input text-center text-lg tracking-widest" dir="ltr" placeholder="1234-5678" value={code} onChange={(e) => setCode(e.target.value)} autoFocus /></Field>
          <Field label="שם המכשיר"><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></Field>
          {err && <div className="text-sm text-[var(--critical-ink)]">{err}</div>}
          <button className="btn-primary w-full">חבר</button>
        </form>
      </Card>
    </div>
  );
}

export function SetupPage({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState(1);
  const [token, setToken] = useState('');
  const [bot, setBot] = useState<string | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const [gemini, setGemini] = useState('');
  const [geminiModel, setGeminiModel] = useState<string | null>(null);
  const [tma, setTma] = useState('');
  const [startDay, setStartDay] = useState(1);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [skipTg, setSkipTg] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    api<{ telegramToken: boolean; telegramOwner: boolean }>('/api/setup/status', { quiet: true }).then((st) => {
      if (st.telegramToken) { setBot('שמור'); setStep((v) => Math.max(v, st.telegramOwner ? 3 : 2)); }
      if (st.telegramOwner) setOwner('זוהה');
    }).catch(() => {});
  }, []);
  const run = async (fn: () => Promise<void>) => { setErr(null); setBusy(true); try { await fn(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); } };
  return (
    <div className="mx-auto mt-10 max-w-lg space-y-4 p-4">
      <h1 className="text-2xl font-bold">הגדרה ראשונה</h1>
      <p className="text-sm text-muted">האשף זמין רק עד הסיום. כל הסודות נשמרים מוצפנים במסד הנתונים.</p>
      <Card title="1. בוט טלגרם">
        <Field label="טוקן מ-@BotFather" help="צור בוט חדש ב-BotFather והדבק כאן את הטוקן."><input className="input" dir="ltr" value={token} onChange={(e) => setToken(e.target.value)} /></Field>
        <button className="btn-primary mt-3" disabled={busy || !token} onClick={() => run(async () => { const r = await post<{ botUsername: string; warning?: string }>('/api/setup/telegram', { token: token.trim() }); setBot(r.botUsername || 'שמור'); setNote(r.warning ?? null); setStep(2); })}>{busy ? 'בודק מול טלגרם…' : 'בדוק ושמור'}</button>
        {busy && <p className="mt-2 text-xs text-muted">זה יכול לקחת עד חצי דקה. לא לרענן את הדף.</p>}
        {note && <p className="mt-2 text-sm text-[var(--warning-ink)]">⚠ {note} הטוקן נשמר בכל זאת – המשך לשלב 2.</p>}
        <div className="mt-3 border-t hairline pt-3">
          <p className="mb-2 text-xs text-muted">טלגרם לא עונה? אפשר להמשיך בלעדיו ולחבר אחר כך בהגדרות. עד החיבור לא יגיעו התראות, ופעולות מסוכנות (מחיקה קשה, טוקן MCP, צימוד מכשיר נוסף) יהיו חסומות.</p>
          <button className="btn-ghost" disabled={busy} onClick={() => { setSkipTg(true); setStep((v) => Math.max(v, 3)); }}>דלג על טלגרם</button>
          {skipTg && <p className="mt-2 text-sm">⏭ טלגרם ידולג. המשך לשלבים הבאים.</p>}
        </div>
        {bot && <p className="mt-2 text-sm">✅ {bot === 'שמור' ? 'טוקן הבוט כבר שמור.' : `הבוט @${bot} תקין.`} עכשיו פתח אותו בטלגרם ושלח <code>/start</code>.</p>}
      </Card>
      {step >= 2 && (
        <Card title="2. זיהוי החשבון שלך">
          <p className="mb-2 text-sm">אחרי ששלחת /start – לחץ. רק חשבון הטלגרם הזה יוכל להשתמש בבוט וב-Mini App.</p>
          <button className="btn-primary" disabled={busy} onClick={() => run(async () => { const r = await post<{ name: string }>('/api/setup/telegram/detect'); setOwner(r.name || 'זוהה'); setStep(3); })}>{busy ? 'מחפש את ההודעה שלך…' : 'זהה אותי'}</button>
          {owner && <p className="mt-2 text-sm">✅ זוהה: {owner} (נשלחה הודעת בדיקה)</p>}
        </Card>
      )}
      {step >= 3 && (
        <Card title="3. Gemini (לא חובה)">
          <Field label="מפתח Gemini API" help="לסיווג שאריות, קבלות, ביקורת תקופתית, כתיבת סטטיסטיקות ומאמן חיסכון. אפשר להוסיף גם אחר כך."><input className="input" dir="ltr" value={gemini} onChange={(e) => setGemini(e.target.value)} /></Field>
          <div className="mt-3 flex gap-2">
            <button className="btn-outline" disabled={busy || !gemini} onClick={() => run(async () => { const r = await post<{ selected: string | null }>('/api/setup/gemini', { key: gemini.trim() }); setGeminiModel(r.selected); })}>בדוק ושמור</button>
            <button className="btn-ghost" onClick={() => setStep(4)}>המשך</button>
          </div>
          {geminiModel && <p className="mt-2 text-sm">✅ נבחר מודל {geminiModel} (אפשר לשנות בהגדרות)</p>}
        </Card>
      )}
      {step >= 4 && (
        <Card title="4. כללי">
          <div className="space-y-3">
            <Field label="כתובת ה-Mini App (פורט חיצוני, https)" help="למשל https://my-host:8443 – משמשת לכפתור 'פתח' בהודעות הטלגרם. לא חובה."><input className="input" dir="ltr" value={tma} onChange={(e) => setTma(e.target.value)} /></Field>
            <Field label="יום תחילת החודש הפיננסי" help="למשל 10 → החודש הוא 10 עד 9 בחודש הבא."><input type="number" min={1} max={31} className="input" value={startDay} onChange={(e) => setStartDay(Number(e.target.value))} /></Field>
            <button className="btn-primary w-full" disabled={busy} onClick={() => run(async () => { await post('/api/setup/general', { tmaBaseUrl: tma.trim(), monthStartDay: startDay }); await post('/api/setup/complete', skipTg && !owner ? { skipTelegram: true } : {}); onDone(); })}>סיים והתחבר</button>
          </div>
        </Card>
      )}
      {err && <div className="rounded-xl alert-critical p-3 text-sm text-[var(--critical-ink)]">{err}</div>}
    </div>
  );
}
