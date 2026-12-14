/** The stages of one scrape, in order, live while it runs. */
import { useEffect, useState } from 'react';
import { Icon } from './icons.tsx';

export interface ScrapeStep { key: string; status: 'running' | 'done' | 'failed' | 'skipped'; at: string; ms?: number; detail?: string }

const STEPS: [key: string, label: string][] = [
  ['credentials', 'פענוח פרטי הכניסה'],
  ['browser', 'פתיחת דפדפן'],
  ['login_page', 'טעינת דף הכניסה ומילוי הפרטים'],
  ['login', 'התחברות: המתנה לתשובת הבנק או חברת האשראי'],
  ['fetch', 'משיכת תנועות ויתרות'],
  ['save', 'שמירת התנועות וזיהוי כפילויות'],
  ['classify', 'זיהוי סוג, קישורים וסיווג'],
  ['ai', 'השלמת סיווג בעזרת Gemini'],
  ['ledger', 'עדכון הסטטיסטיקה'],
  ['planning', 'חיובים קבועים, תזרים והתראות'],
  ['checks', 'בדיקות חריגה'],
  ['notify', 'התראות על תנועות חדשות'],
];

const seconds = (ms: number) => (ms < 1000 ? 'פחות משנייה' : ms < 90_000 ? `${Math.round(ms / 1000)} שנ׳` : `${Math.floor(ms / 60_000)} דק׳ ${Math.round((ms % 60_000) / 1000)} שנ׳`);

export function ScrapeProgress({ steps, finished }: { steps: ScrapeStep[]; finished: boolean }) {
  // The running step counts its seconds, so a long wait is visibly still alive.
  const [now, setNow] = useState(() => Date.now());
  const live = !finished && steps.some((s) => s.status === 'running');
  useEffect(() => { if (!live) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [live]);
  if (!steps.length) return <p className="text-xs text-muted">{finished ? 'לסריקה הזאת אין פירוט שלבים (היא רצה לפני שהתיעוד נוסף).' : 'מתחיל…'}</p>;
  const failed = steps.some((s) => s.status === 'failed');
  return (
    <ol className="space-y-1.5">
      {STEPS.map(([key, label]) => {
        const s = steps.find((x) => x.key === key);
        const state = s?.status ?? 'waiting';
        const color = state === 'done' ? 'var(--good)' : state === 'failed' ? 'var(--critical)' : state === 'running' ? 'var(--brand-a)' : 'var(--text-muted)';
        return (
          <li key={key} className={`flex items-start gap-2.5 text-[13px] ${state === 'waiting' ? 'opacity-45' : ''}`}>
            <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full" style={{ color, border: `1.5px solid ${color}`, background: `color-mix(in oklab, ${color} 12%, transparent)` }} aria-hidden="true">
              {state === 'running' ? <span className="size-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" /> : state === 'done' ? <Icon name="check" size={12} strokeWidth={3} /> : state === 'failed' ? <Icon name="x" size={12} strokeWidth={3} /> : state === 'skipped' ? '–' : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className={state === 'running' || state === 'failed' ? 'font-semibold' : ''}>{label}</span>
              <span className="sr-only">: {state === 'done' ? 'הסתיים' : state === 'failed' ? 'נכשל' : state === 'running' ? 'מתבצע' : state === 'skipped' ? 'דולג' : finished || failed ? 'לא בוצע' : 'ממתין'}</span>
              {s?.detail && <span className="block text-xs" style={{ color: state === 'failed' ? 'var(--critical-ink)' : 'var(--text-muted)' }}>{s.detail}</span>}
            </span>
            <span className="num shrink-0 text-xs text-muted">{s?.status === 'running' && !finished ? seconds(Math.max(0, now - Date.parse(s.at))) : s?.ms !== undefined && s.status !== 'skipped' ? seconds(s.ms) : ''}</span>
          </li>
        );
      })}
    </ol>
  );
}
