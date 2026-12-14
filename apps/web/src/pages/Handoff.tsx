/**
 * Passing a screen by hand (a CAPTCHA, a popup before the login). The picture comes from the scraper's browser with
 * digits and fields covered. Only clicks go back: no typing, no address bar, no back. The scraper closes the view
 * the moment the page moves anywhere.
 */
import { useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { api, post } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { Card, Spinner } from '../components/ui.tsx';
import { PageTitle } from '../components/Shell.tsx';

interface State { id: string; kind: 'captcha' | 'screen'; status: string; login: string; expiresAt: string; width: number; height: number; frame: string | null }

const ENDED: Record<string, string> = {
  moved: 'העמוד עבר הלאה, והחיבור נסגר. הסריקה ממשיכה לבד.',
  done: 'סימנת שסיימת. הסריקה ממשיכה לבד.',
  cancelled: 'ביטלת. הסריקה תנסה שוב בזמן הרגיל.',
  expired: 'הזמן לאישור נגמר. הסריקה תנסה שוב בזמן הרגיל.',
  unsafe: 'המסך השתנה למשהו שאסור להציג, והחיבור נסגר.',
  error: 'החיבור נסגר בגלל שגיאה.',
};

export function HandoffPage() {
  const { id } = useParams();
  const [s, setS] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(0);
  const img = useRef<HTMLImageElement>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const next = await api<State>(`/api/handoffs/${id}`, { quiet: true });
        if (!stop) { setS(next); setError(null); }
        if (next.status !== 'waiting') return;
      } catch (e) { if (!stop) setError((e as Error).message); }
      if (!stop) setTimeout(tick, 700);
    };
    void tick();
    return () => { stop = true; };
  }, [id]);

  if (!s) return error ? <Card><p>{error}</p></Card> : <Spinner />;
  const live = s.status === 'waiting';
  const click = async (e: React.MouseEvent<HTMLImageElement>) => {
    const r = img.current!.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    setSent((n) => n + 1);
    await post(`/api/handoffs/${s.id}/click`, { x, y }).catch(() => {});
  };
  const finish = (action: 'done' | 'cancelled') => post(`/api/handoffs/${s.id}/finish`, { action });
  return (
    <div className="mx-auto max-w-md space-y-4">
      <PageTitle sub={s.login}>{s.kind === 'captcha' ? 'אישור שאתה לא רובוט' : 'מסך שהסורק נתקע בו'}</PageTitle>
      {live ? (
        <>
          <Card>
            <ul className="space-y-1 text-sm">
              <li>{s.kind === 'captcha' ? 'לחץ על התיבה ופתור את התמונות, כמו באתר רגיל.' : 'סגור את ההודעה (לחיצה על "אישור" או "סגור"), ואז "סיימתי".'}</li>
              <li>אפשר רק ללחוץ. אי אפשר להקליד, לחזור אחורה או לעבור לעמוד אחר.</li>
              <li>מספרים ושדות מכוסים באפור. כשהעמוד עובר הלאה, החיבור נסגר מיד.</li>
              <li className="text-muted">אפשר עד {dateTime(s.expiresAt)}</li>
            </ul>
          </Card>
          <div className="relative overflow-hidden rounded-xl border" style={{ aspectRatio: `${s.width} / ${s.height}` }}>
            {s.frame
              ? <img ref={img} src={`data:image/jpeg;base64,${s.frame}`} alt="המסך באתר" className="h-full w-full cursor-pointer select-none" draggable={false} onClick={click} />
              : <div className="flex h-full items-center justify-center text-sm text-muted">מחכה לתמונה…</div>}
          </div>
          {sent > 0 && <p className="text-xs text-muted">נשלחו {sent} לחיצות. התמונה מתעדכנת כל שנייה בערך.</p>}
          <div className="flex gap-2">
            {s.kind === 'screen' && <button className="btn-primary flex-1" onClick={() => void finish('done')}>סיימתי</button>}
            <button className="btn-outline flex-1" onClick={() => void finish('cancelled')}>בטל</button>
          </div>
        </>
      ) : (
        <Card>
          <p>{ENDED[s.status] ?? 'החיבור נסגר.'}</p>
          <Link className="btn-outline mt-3 inline-block" to="/accounts">למסך החשבונות</Link>
        </Card>
      )}
    </div>
  );
}
