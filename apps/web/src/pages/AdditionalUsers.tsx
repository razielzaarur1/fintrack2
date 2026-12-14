/** The owner's side of the additional users: add them, connect their Telegram, see and disconnect their devices, remove them. */
import { useState } from 'react';
import { del, post, withConfirm } from '../lib/api.ts';
import { dateTime } from '../lib/format.ts';
import { useApi } from '../lib/hooks.ts';
import { Badge, Card, Empty, Field, Spinner } from '../components/ui.tsx';
import { useFeedback } from '../components/feedback.tsx';

interface Member {
  id: string; name: string; linkedAt: string | null; telegramName: string | null; inviteExpiresAt: string | null;
  devices: { id: string; name: string; device: string; last_ip: string | null; last_country: string | null; created_at: string; last_seen_at: string | null }[];
}
interface Step { invite?: { url: string; expiresAt: string }; code?: { code: string; expiresAt: string } }

export function AdditionalUsers() {
  const d = useApi<Member[]>('/api/members');
  const [name, setName] = useState('');
  /** Links and codes are shown once, next to the user they belong to. */
  const [steps, setSteps] = useState<Record<string, Step>>({});
  const fb = useFeedback();
  if (!d.data) return d.error ? <Empty icon="alert">{d.error}</Empty> : <Spinner />;
  const who = name.trim();
  const exists = d.data.some((m) => m.name.toLowerCase() === who.toLowerCase());
  const show = (id: string, s: Step) => { setSteps((x) => ({ ...x, [id]: { ...x[id], ...s } })); d.reload(); };
  const add = async (telegram: boolean) => {
    const r = await withConfirm('pair_device', { member: who }, (c) => post<{ id: string } & Step>('/api/members', { name: who, telegram, ...c }), fb.ask);
    if (r) { setName(''); show(r.id, { invite: r.invite, code: r.code }); }
  };

  return (
    <div className="space-y-3">
      {d.data.map((m) => <MemberCard key={m.id} m={m} step={steps[m.id] ?? {}} show={(s) => show(m.id, s)} reload={d.reload} />)}
      <Card title="הוספת משתמש">
        <p className="mb-3 text-sm text-secondary">צפייה בכל הנתונים ועריכת תנועות, באתר נפרד. בלי חשבונות, הגדרות, סריקות או מחיקה. כל המשתמשים הנוספים נכנסים לאותה כתובת, והקוד מזהה כל אחד. אליך מגיעה התראה על כל קוד, מכשיר, כניסה ושינוי, עם השם.</p>
        <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (who && !exists) void add(true); }}>
          <div className="min-w-[200px] flex-1"><Field label="שם (יופיע בהתראות אליך ובהיסטוריה של תנועות)"><input className="input" maxLength={40} value={name} onChange={(e) => setName(e.target.value)} /></Field></div>
          <button className="btn-primary" disabled={!who || exists}>צור קישור חיבור לטלגרם</button>
          <button type="button" className="btn-outline" disabled={!who || exists} onClick={() => void add(false)}>הוסף בלי טלגרם</button>
        </form>
        <p className="mt-2 text-xs text-muted">{exists ? 'כבר יש משתמש בשם הזה.' : 'עם טלגרם: מגיעות אליו הודעות על תנועות חדשות בלבד, והוא מוציא קודים בעצמו. בלי טלגרם: אתה מוציא כאן קוד לכל מכשיר ומעביר אותו. אפשר לחבר טלגרם אחר כך.'}</p>
      </Card>
    </div>
  );
}

function MemberCard({ m, step, show, reload }: { m: Member; step: Step; show: (s: Step) => void; reload: () => void }) {
  const fb = useFeedback();
  return (
    <Card title={m.name} actions={<button className="btn-ghost text-xs text-[var(--critical-ink)]" onClick={async () => {
      if (!(await fb.confirm(`להסיר את "${m.name}"? כל המכשירים שלו ינותקו מיד וההודעות בטלגרם ייפסקו. התנועות והשינויים נשארים.`))) return;
      await del(`/api/members/${m.id}`); fb.toast('הוסר'); reload();
    }}>הסר</button>}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted">טלגרם:</span>
        {m.linkedAt ? <><Badge tone="green">מחובר</Badge><span>{m.telegramName}</span><span className="text-xs text-muted">מאז {dateTime(m.linkedAt)}</span></> : !m.inviteExpiresAt ? <Badge>לא מחובר</Badge> : <Badge tone="amber">{new Date(m.inviteExpiresAt) > new Date() ? 'ממתין לפתיחת הקישור' : 'הקישור פג'}</Badge>}
      </div>
      {step.invite && (
        <div className="mt-3 rounded-xl border tint-brand p-3 text-sm">
          <b>קישור חד-פעמי, תקף עד {dateTime(step.invite.expiresAt)}</b>
          <p className="mt-0.5 text-xs text-secondary">שלח אותו רק ל{m.name}. מי שפותח אותו ראשון ולוחץ Start בטלגרם הוא זה שמתחבר. תקבל הודעה עם שם החשבון שהתחבר.</p>
          <input className="input mt-2 w-full text-xs" dir="ltr" readOnly value={step.invite.url} onFocus={(e) => e.target.select()} aria-label="קישור חד-פעמי" />
        </div>
      )}
      <div className="mt-3 flex flex-wrap gap-2">
        <button className="btn-outline" onClick={async () => {
          if (m.linkedAt && !(await fb.confirm('קישור חדש יחליף את חשבון הטלגרם המחובר ברגע שייפתח. להמשיך?'))) return;
          const r = await withConfirm('pair_device', { invite: m.id }, (c) => post<{ url: string; expiresAt: string }>(`/api/members/${m.id}/invite`, c), fb.ask);
          if (r) show({ invite: r });
        }}>{m.linkedAt ? 'החלף חשבון טלגרם' : m.inviteExpiresAt ? 'קישור חדש' : 'חבר טלגרם'}</button>
        <button className="btn-outline" onClick={async () => {
          const r = await withConfirm('pair_device', { code: m.id }, (c) => post<{ code: string; expiresAt: string }>(`/api/members/${m.id}/code`, c), fb.ask);
          if (r) show({ code: r });
        }}>הוצא קוד למכשיר</button>
      </div>
      {step.code && <div className="mt-3 rounded-xl border tint-brand p-3 text-center text-sm">קוד כניסה של {m.name}, עד {dateTime(step.code.expiresAt)}<b dir="ltr" className="block text-xl tracking-widest">{step.code.code}</b></div>}
      <div className="mt-4 text-xs font-semibold text-muted">מכשירים מחוברים</div>
      {!m.devices.length ? <p className="py-2 text-sm text-muted">אין</p> : m.devices.map((x) => (
        <div key={x.id} className="flex items-center gap-3 border-b hairline py-2.5 text-sm last:border-0">
          <div className="min-w-0 flex-1">
            <div className="font-semibold">{x.name} <span className="font-normal text-muted">· {x.device}</span></div>
            <div className="text-xs text-muted">{x.last_country ?? 'מדינה לא ידועה'}{x.last_ip && <> · <bdi dir="ltr">{x.last_ip}</bdi></>} · נראה {dateTime(x.last_seen_at)} · חובר {dateTime(x.created_at)}</div>
          </div>
          <button className="btn-ghost shrink-0 text-xs" onClick={async () => { if (!(await fb.confirm(`לנתק את "${x.name}" של ${m.name}?`))) return; await del(`/api/member-devices/${x.id}`); reload(); }}>נתק</button>
        </div>
      ))}
    </Card>
  );
}
