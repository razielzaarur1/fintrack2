/** The additional users' site: install it on the phone, and choose whether this device gets messages about new transactions. */
import { useEffect, useState } from 'react';
import { canInstall, install, isApple, isInstalled, onInstallChange, pushState, turnPushOff, turnPushOn, type PushState } from '../lib/app-install.ts';
import { Badge, Card } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';
import { LogoPicker } from '../components/LogoPicker.tsx';
import { PageTitle } from '../components/Shell.tsx';

const WHY: Partial<Record<PushState, string>> = {
  insecure: 'התראות עובדות רק בכתובת המאובטחת של האתר (https), לא בכתובת של הרשת הביתית.',
  install_first: 'באייפון ובאייפד התראות עובדות רק מהאפליקציה: קודם מתקינים לפי ההסבר למעלה, ואז פותחים את המסך הזה מתוכה.',
  unsupported: 'הדפדפן הזה לא תומך בהתראות.',
  blocked: 'ההתראות מהאתר חסומות במכשיר. צריך לאפשר אותן בהגדרות הדפדפן או האפליקציה, ואז לחזור לכאן.',
};

export function PhoneAppPage() {
  const fb = useFeedback();
  const [, redraw] = useState(0);
  const [push, setPush] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => onInstallChange(() => redraw((n) => n + 1)), []);
  useEffect(() => { void pushState().then(setPush).catch(() => {}); }, []);

  const toggle = async () => {
    setBusy(true);
    try {
      if (push === 'on') { await turnPushOff(); setPush('off'); fb.toast('ההתראות כובו במכשיר הזה'); } else {
        const now = await turnPushOn();
        setPush(now);
        if (now === 'on') fb.toast('ההתראות הופעלו במכשיר הזה');
      }
    } catch (e) {
      // Errors of the server are already on the screen.
      if (!(e as { status?: number }).status) fb.toast('הדפדפן לא הצליח להפעיל התראות. אפשר לנסות שוב.', 'error');
      void pushState().then(setPush).catch(() => {});
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-3">
      <PageTitle sub="לוגו, התקנה בטלפון והתראות על תנועות חדשות">אפליקציה והתראות</PageTitle>
      <LogoPicker />
      <Card title="התקנה בטלפון">
        {isInstalled() ? <Badge tone="green">האפליקציה מותקנת</Badge>
          : !window.isSecureContext ? <p className="text-sm text-secondary">אפשר להתקין רק מהכתובת המאובטחת של האתר (https), לא מהכתובת של הרשת הביתית.</p>
          : canInstall() ? <button className="btn-primary" onClick={() => void install()}>התקן את האפליקציה</button>
          : isApple() ? <p className="text-sm text-secondary">ב-Safari לוחצים על כפתור השיתוף, ואז על "הוספה למסך הבית". האפליקציה נפרדת מ-Safari, ולכן בפעם הראשונה צריך להיכנס בה ולחבר אותה עם קוד חדש.</p>
          : <p className="text-sm text-secondary">בתפריט של הדפדפן (⋮) לוחצים על "הוספה למסך הבית" או "התקנת האפליקציה". אם היא כבר מותקנת, פותחים אותה ממסך הבית.</p>}
      </Card>
      <Card title="התראות על תנועות חדשות" actions={push === 'on' ? <Badge tone="green">פועלות</Badge> : push === 'off' ? <Badge>כבויות</Badge> : undefined}>
        <p className="text-sm text-secondary">הודעה במכשיר הזה על כל תנועה חדשה, עם שם העסק והסכום. היא עשויה להופיע גם כשהמסך נעול. כל מכשיר מפעיל או מכבה לעצמו, ומי שחיבר טלגרם ימשיך לקבל גם שם.</p>
        {push && WHY[push] && <p className="mt-3 text-sm text-[var(--warning-ink)]">{WHY[push]}</p>}
        {(push === 'on' || push === 'off') && <button className={`mt-3 ${push === 'on' ? 'btn-outline' : 'btn-primary'}`} disabled={busy} onClick={() => void toggle()}>{busy ? 'רגע…' : push === 'on' ? 'כבה התראות' : 'הפעל התראות'}</button>}
      </Card>
    </div>
  );
}
