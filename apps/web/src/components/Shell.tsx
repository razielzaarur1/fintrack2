import { Component, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { NavLink, useLocation } from 'react-router';
import { useApi } from '../lib/hooks.ts';
import { MEMBER } from '../lib/mode.ts';
import { dateTime } from '../lib/format.ts';
import { chosenLogo } from '../lib/logo.ts';
import { DefaultLogo, Icon, type IconName } from './icons.tsx';

interface NavItem { to: string; label: string; icon: IconName; group: 'main' | 'manage'; mobile?: boolean; desc: string }
const ALL: NavItem[] = [
  { to: '/', label: 'בית', icon: 'home', group: 'main', mobile: true, desc: 'יתרה אמיתית, תחזית, התראות' },
  { to: '/month', label: 'סיכום חודש', icon: 'cal', group: 'main', mobile: true, desc: 'מה נכנס, מה יצא ועל מה, חודש אחר חודש' },
  { to: '/transactions', label: 'תנועות', icon: 'list', group: 'main', mobile: true, desc: 'חיפוש, סינון, עריכה, ייצוא' },
  { to: '/review', label: 'תור בדיקה', icon: 'inbox', group: 'main', mobile: true, desc: 'סיווגים ושאלות שמחכות לך' },
  { to: '/analytics', label: 'ניתוח', icon: 'chart', group: 'main', mobile: true, desc: 'ווידג\'טים ומעבדת FinQL' },
  { to: '/cashflow', label: 'תזרים וקבועים', icon: 'flow', group: 'main', desc: 'תחזית, חיובים קבועים, משכורת' },
  { to: '/budgets', label: 'תקציבים ויעדים', icon: 'target', group: 'main', desc: 'תקציבים, מאמן, יעדי חיסכון' },
  { to: '/liabilities', label: 'התחייבויות', icon: 'card', group: 'main', desc: 'תשלומים והלוואות' },
  { to: '/trips', label: 'טיולים', icon: 'plane', group: 'main', desc: 'הוצאות לפי טיול ועלות המרה' },
  { to: '/findings', label: 'ממצאים', icon: 'search', group: 'manage', desc: 'בדיקות חריגה וביקורת AI' },
  { to: '/accounts', label: 'חשבונות', icon: 'bank', group: 'manage', desc: 'סריקה, יתרות, מסגרות, נטענים' },
  { to: '/categories', label: 'קטגוריות וכללים', icon: 'tag', group: 'manage', desc: 'עץ, כללים, מאגר עסקים' },
  { to: '/system', label: 'מצב מערכת ויומנים', icon: 'shield', group: 'manage', desc: 'סריקות, jobs, יומנים, ביטול' },
  { to: '/settings', label: 'הגדרות', icon: 'cog', group: 'manage', desc: 'כל ההגדרות, AI, MCP, אבטחה' },
];
/** The additional user has the money screens only. */
export const NAV: NavItem[] = MEMBER ? [...ALL.filter((n) => n.group === 'main' && n.to !== '/review').map((n) => (n.to === '/transactions' ? { ...n, desc: 'חיפוש, סינון, עריכה' } : n.to === '/analytics' ? { ...n, desc: 'גרפים וחלוקות' } : n)),
  { to: '/app', label: 'אפליקציה והתראות', icon: 'download', group: 'main', desc: 'לוגו, התקנה בטלפון, התראות' }] : ALL;

export function useDarkMode(): [boolean, (v: boolean) => void] {
  const [dark, setDark] = useState(() => localStorage.getItem('theme') !== 'light');
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    localStorage.setItem('theme', dark ? 'dark' : 'light');
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#070b16' : '#f4f6fb');
  }, [dark]);
  return [dark, setDark];
}

interface SysStatus { logins: { display_name: string; last_success_at: string | null; next_run_at: string | null; last_error_class: string | null; stopped_reason: string | null; otp_status: string | null }[] }

/** A crash in one screen shows a message on that screen only – the rest of the app keeps working. */
class ScreenGuard extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null };
  static getDerivedStateFromError(err: Error) { return { err }; }
  componentDidCatch(err: Error, info: ErrorInfo) { console.error('screen crashed', err, info.componentStack); }
  render() {
    if (!this.state.err) return this.props.children;
    return (
      <div className="card mx-auto mt-8 max-w-lg text-center">
        <div className="mb-2 text-[17px] font-bold">משהו במסך הזה נכשל</div>
        <p className="mb-4 text-sm text-secondary">שאר האפליקציה עובדת. אפשר לנסות שוב או לעבור למסך אחר.</p>
        <pre className="mb-4 overflow-auto rounded-xl surface-2 p-2 text-start text-xs" dir="ltr">{this.state.err.message}</pre>
        <button className="btn-primary" onClick={() => this.setState({ err: null })}>נסה שוב</button>
      </div>
    );
  }
}

/** On EVERY screen: a loud red bar while a critical security finding (real-data access) is open. */
function SecurityBar() {
  const f = useApi<{ id: string; severity: string; title: string; check_key?: string }[]>('/api/findings');
  const loc = useLocation();
  const crit = (f.data ?? []).filter((x) => x.severity === 'critical' && (x.check_key ?? 'security_data_access') === 'security_data_access');
  if (!crit.length || loc.pathname === '/findings') return null;
  return (
    <NavLink to="/findings" className="mb-4 flex items-center gap-3 rounded-2xl border-2 px-4 py-3 font-bold" style={{ background: 'var(--critical)', borderColor: 'var(--critical)', color: 'white' }}>
      <Icon name="alert" size={20} /><span className="flex-1">🚨 {crit.length === 1 ? crit[0]!.title : `${crit.length} התראות אבטחה חמורות`}</span><span className="text-xs font-normal underline">פרטים</span>
    </NavLink>
  );
}

function SyncCard() {
  const s = useApi<SysStatus>('/api/system/status');
  const logins = s.data?.logins ?? [];
  const bad = logins.filter((l) => l.stopped_reason || l.last_error_class || l.otp_status === 'needed');
  const last = logins.map((l) => l.last_success_at).filter(Boolean).sort().at(-1) ?? null;
  const next = logins.map((l) => l.next_run_at).filter(Boolean).sort()[0] ?? null;
  const never = logins.filter((l) => !l.last_success_at && !l.stopped_reason && !l.last_error_class);
  const color = !logins.length ? 'var(--text-muted)' : bad.length ? 'var(--warning)' : never.length ? 'var(--s1)' : 'var(--good)';
  return (
    <NavLink to="/accounts" className="flex items-center gap-2.5 rounded-2xl border hairline surface-2 px-3 py-2.5 text-[12.5px] text-secondary">
      <span className={`size-2 shrink-0 rounded-full ${bad.length || !logins.length ? '' : 'ft-pulse'}`} style={{ background: color }} />
      <span className="min-w-0">
        {!logins.length ? 'אין חשבונות מחוברים' : bad.length ? `${bad.length} חשבונות דורשים טיפול` : never.length ? `${never.length} חשבונות עוד לא נסרקו` : 'כל החשבונות נסרקו'}
        <span className="block truncate text-muted">{last ? `אחרונה ${dateTime(last)}` : ''}{next ? ` · הבאה ${dateTime(next)}` : ''}</span>
      </span>
    </NavLink>
  );
}

function ReviewCount({ n, dot = false }: { n: number; dot?: boolean }) {
  if (!n) return null;
  if (dot) return <span className="absolute end-[28%] top-1.5 size-2 rounded-full" style={{ background: 'var(--warning)' }} />;
  return <span className="num ms-auto rounded-full px-2 text-[11.5px]" style={{ background: 'color-mix(in oklab, var(--warning) 18%, transparent)', color: 'var(--warning-ink)' }}>{n}</span>;
}

/** `onLogout`: only the additional user's site has a button that disconnects the device in use. */
export function Shell({ children, onLogout }: { children: ReactNode; onLogout?: () => void }) {
  const [dark, setDark] = useDarkMode();
  const loc = useLocation();
  const review = useApi<{ counts: Record<string, number> }>(MEMBER ? null : '/api/review?kind=__count__', [loc.pathname]);
  const reviewCount = Object.values(review.data?.counts ?? {}).reduce((a, b) => a + b, 0);
  const current = NAV.find((n) => (n.to === '/' ? loc.pathname === '/' : loc.pathname.startsWith(n.to)));
  useEffect(() => { window.scrollTo(0, 0); }, [loc.pathname]);
  const link = (n: NavItem) => (
    <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `flex items-center gap-2.5 rounded-xl px-3 py-[9px] text-[14.5px] font-medium transition ${isActive ? 'text-primary shadow-[inset_-3px_0_0_var(--brand-a)]' : 'text-secondary hover:surface-2 hover:text-primary'}`}
      style={({ isActive }) => (isActive ? { background: 'linear-gradient(90deg, transparent, color-mix(in oklab, var(--brand-a) 18%, transparent))' } : undefined)}>
      <Icon name={n.icon} className="opacity-85" />{n.label}{n.to === '/review' && <ReviewCount n={reviewCount} />}
    </NavLink>
  );
  return (
    <div className="lg:grid lg:min-h-screen lg:grid-cols-[248px_1fr]">
      <aside className="glass sticky top-0 hidden h-screen flex-col gap-0.5 overflow-auto border-e hairline px-3.5 py-5 lg:flex">
        <Logo />
        {NAV.filter((n) => n.group === 'main').map(link)}
        {!MEMBER && <div className="mx-2 my-2.5 h-px" style={{ background: 'var(--line)' }} />}
        {NAV.filter((n) => n.group === 'manage').map(link)}
        <div className="mt-auto flex flex-col gap-2 pt-4">
          {!MEMBER && <SyncCard />}
          <button className="btn-ghost w-full justify-start" onClick={() => setDark(!dark)}><Icon name={dark ? 'sun' : 'moon'} size={16} />{dark ? 'מצב בהיר' : 'מצב כהה'}</button>
          {onLogout && <button className="btn-ghost w-full justify-start" onClick={onLogout}><Icon name="lock" size={16} />ניתוק המכשיר</button>}
        </div>
      </aside>

      <header className="glass sticky top-0 z-30 flex items-center justify-between gap-3 border-b hairline px-4 pb-2.5 pt-[max(.65rem,env(safe-area-inset-top))] lg:hidden">
        <div className="flex items-center gap-2.5"><LogoMark size={30} /><span className="text-[17px] font-bold">FinTrack</span></div>
        <div className="flex items-center gap-1">
          <NavLink to="/transactions" className="btn-ghost size-9 !p-0" aria-label="חיפוש"><Icon name="search" /></NavLink>
          <button className="btn-ghost size-9 !p-0" onClick={() => setDark(!dark)} aria-label="ערכת נושא"><Icon name={dark ? 'sun' : 'moon'} /></button>
        </div>
      </header>

      <main className="mx-auto w-full min-w-0 max-w-[1320px] px-3.5 pb-28 pt-4 sm:px-6 lg:px-8 lg:pb-14 lg:pt-7">{!MEMBER && <SecurityBar />}<ScreenGuard key={loc.pathname}>{children}</ScreenGuard></main>

      <nav className="glass fixed inset-x-0 bottom-0 z-30 flex justify-around border-t hairline px-1.5 pb-[max(.6rem,env(safe-area-inset-bottom))] pt-2 lg:hidden">
        {NAV.filter((n) => n.mobile).map((n) => (
          <NavLink key={n.to} to={n.to} end={n.to === '/'} className={({ isActive }) => `relative flex flex-1 flex-col items-center gap-0.5 rounded-xl py-1 text-[10.5px] ${isActive ? 'text-primary' : 'text-muted'}`}>
            {({ isActive }) => <><span className={`grid h-7 w-12 place-items-center rounded-full ${isActive ? 'tint-brand' : ''}`}><Icon name={n.icon} size={20} /></span>{n.to === '/review' ? 'בדיקה' : n.to === '/month' ? 'חודש' : n.label}{n.to === '/review' && <ReviewCount n={reviewCount} dot />}</>}
          </NavLink>
        ))}
        <NavLink to="/more" className={({ isActive }) => `flex flex-1 flex-col items-center gap-0.5 py-1 text-[10.5px] ${isActive || (current && !current.mobile) ? 'text-primary' : 'text-muted'}`}>
          {({ isActive }) => <><span className={`grid h-7 w-12 place-items-center rounded-full ${isActive || (current && !current.mobile) ? 'tint-brand' : ''}`}><Icon name="grid" size={20} /></span>עוד</>}
        </NavLink>
      </nav>
    </div>
  );
}

function LogoMark({ size = 32 }: { size?: number }) {
  const id = chosenLogo();
  return id === 'f' ? <DefaultLogo size={size} /> : <img src={`/logos/${id}/icon.svg`} alt="" width={size} height={size} className="shrink-0" />;
}
function Logo() {
  return <div className="flex items-center gap-2.5 px-2.5 pb-5 pt-1 text-[19px] font-extrabold tracking-tight"><LogoMark />FinTrack</div>;
}

/** Phone: every screen of the app, grouped – nothing is desktop-only. */
export function MorePage({ onLogout }: { onLogout?: () => void }) {
  const [dark, setDark] = useDarkMode();
  const group = (g: NavItem['group'], title: string) => (
    <section>
      <h2 className="mb-2 px-1 text-[13px] font-semibold text-muted">{title}</h2>
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        {NAV.filter((n) => n.group === g).map((n) => (
          <NavLink key={n.to} to={n.to} className="card flex flex-col gap-2 !p-3.5">
            <span className="grid size-9 place-items-center rounded-xl tint-brand" style={{ color: 'var(--brand-a)' }}><Icon name={n.icon} /></span>
            <span className="text-[14px] font-semibold">{n.label}</span>
            <span className="text-[11.5px] leading-snug text-muted">{n.desc}</span>
          </NavLink>
        ))}
      </div>
    </section>
  );
  return (
    <div className="space-y-5">
      <PageTitle sub="כל המסכים של המערכת">עוד</PageTitle>
      {!MEMBER && <SyncCard />}
      {group('main', 'כסף')}
      {!MEMBER && group('manage', 'ניהול')}
      <button className="card flex w-full items-center gap-3 !p-3.5 text-start" onClick={() => setDark(!dark)}>
        <span className="grid size-9 place-items-center rounded-xl surface-2"><Icon name={dark ? 'sun' : 'moon'} /></span>
        <span className="font-semibold">{dark ? 'מעבר למצב בהיר' : 'מעבר למצב כהה'}</span>
      </button>
      {onLogout && <button className="card flex w-full items-center gap-3 !p-3.5 text-start" onClick={onLogout}>
        <span className="grid size-9 place-items-center rounded-xl surface-2"><Icon name="lock" /></span>
        <span className="font-semibold">ניתוק המכשיר</span>
      </button>}
    </div>
  );
}

export function PageTitle({ children, actions, sub }: { children: ReactNode; actions?: ReactNode; sub?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3 lg:mb-6">
      <div className="min-w-0">
        <h1 className="text-[22px] font-extrabold tracking-tight lg:text-[28px]">{children}</h1>
        {sub && <p className="mt-1 text-[14px] text-secondary">{sub}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}
