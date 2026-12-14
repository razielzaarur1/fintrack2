import { useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ils } from '../lib/format.ts';
import { seen } from '../lib/seen.ts';
import { Icon, type IconName } from './icons.tsx';

export function Card({ title, actions, children, className = '', style }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <section className={`card ${className}`} style={style}>
      {(title || actions) && (
        <header className="mb-3.5 flex items-center justify-between gap-2">
          {title && <h2 className="text-[14.5px] font-semibold text-secondary">{title}</h2>}
          {actions && <div className="flex items-center gap-1">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  );
}

export function Money({ value, currency = 'ILS', className = '', pending = false, colored = false, signed = false }: { value: number | null | undefined; currency?: string; className?: string; pending?: boolean; colored?: boolean; signed?: boolean }) {
  const color = colored && value ? (value < 0 ? 'text-expense' : 'text-income') : '';
  const txt = currency === 'ILS' ? (signed && value && value > 0 ? ils(value, { sign: true }) : ils(value)) : `${value === null || value === undefined ? '—' : `${value < 0 ? '−' : ''}${Math.abs(value).toLocaleString('he-IL', { maximumFractionDigits: 2 })} ${currency}`}`;
  return <span className={`money ${color} ${pending ? 'pending' : ''} ${className}`} title={pending ? 'זמנית / משוער' : undefined}>{txt}</span>;
}

/** KPI tile: identity dot (series color), big tabular number, footnote, optional visual (sparkline/meter). */
export function Stat({ label, value, sub, tone, dot, children, className = '', onClick }: { label: ReactNode; value: ReactNode; sub?: ReactNode; tone?: 'good' | 'bad' | 'neutral'; dot?: string; children?: ReactNode; className?: string; onClick?: () => void }) {
  const toneCls = tone === 'good' ? 'text-income' : '';
  return (
    <div className={`card ft-in ${onClick ? 'cursor-pointer transition hover:-translate-y-0.5 hover:shadow-[var(--shadow-lg,var(--shadow))]' : ''} ${className}`} role={onClick ? 'button' : undefined} tabIndex={onClick ? 0 : undefined} onClick={onClick} onKeyDown={onClick ? (e) => { if (e.key === 'Enter') onClick(); } : undefined}>
      <div className="flex items-center gap-2 text-[13px] text-secondary">{dot && <span className="size-2 rounded-[3px]" style={{ background: dot }} />}{label}{onClick && <span className="ms-auto text-[11px] text-[var(--brand-a)]">פירוט ›</span>}</div>
      <div className={`num mt-2 mb-1 text-[28px] font-bold leading-tight tracking-tight ${toneCls}`}>{value}</div>
      {sub && <div className="flex flex-wrap items-center gap-1.5 text-[12.5px] text-muted">{sub}</div>}
      {children}
    </div>
  );
}

export function Spinner({ label = 'טוען…' }: { label?: string }) {
  return <div className="flex items-center gap-2 p-6 text-sm text-muted"><span className="size-4 animate-spin rounded-full border-2 border-[var(--line-2)] border-t-[var(--brand-a)]" />{label}</div>;
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-xl surface-3 ${className}`} />;
}

export function Empty({ children, icon = 'inbox' }: { children: ReactNode; icon?: IconName }) {
  return <div className="flex flex-col items-center gap-2 p-8 text-center text-sm text-muted"><span className="grid size-11 place-items-center rounded-2xl surface-2"><Icon name={icon} size={20} /></span>{children}</div>;
}

export type Tone = 'slate' | 'green' | 'red' | 'amber' | 'blue' | 'violet';
const TONE_VAR: Record<Tone, string> = { slate: '', green: 'var(--good)', red: 'var(--critical)', amber: 'var(--warning)', blue: 'var(--s1)', violet: 'var(--brand-a)' };
export const toneStyle = (tone: Tone): CSSProperties => tone === 'slate'
  ? { background: 'var(--surface-2)', color: 'var(--text-secondary)', border: '1px solid var(--line)' }
  : { background: `color-mix(in oklab, ${TONE_VAR[tone]} 13%, transparent)`, color: `color-mix(in oklab, ${TONE_VAR[tone]} 78%, var(--text-primary))`, border: `1px solid color-mix(in oklab, ${TONE_VAR[tone]} 28%, transparent)` };

export function Badge({ children, tone = 'slate', icon }: { children: ReactNode; tone?: Tone; icon?: IconName }) {
  return <span className="chip" style={toneStyle(tone)}>{icon && <Icon name={icon} size={13} strokeWidth={2.2} />}{children}</span>;
}

/** Status is never color alone: icon + word + reserved status color. */
export function Status({ level, children }: { level: 'good' | 'warning' | 'critical' | 'muted'; children: ReactNode }) {
  const map = { good: ['var(--good-ink)', 'check'], warning: ['var(--warning-ink)', 'info'], critical: ['var(--critical-ink)', 'alert'], muted: ['var(--text-muted)', 'info'] } as const;
  return <span className="inline-flex items-center gap-1 text-[11.5px] font-semibold" style={{ color: map[level][0] }}><Icon name={map[level][1]} size={13} strokeWidth={2.2} />{children}</span>;
}

export function Avatar({ text, color = 'var(--s1)', size = 38, icon }: { text?: string; color?: string; size?: number; icon?: IconName }) {
  return (
    <span className="grid shrink-0 place-items-center rounded-xl font-bold" style={{ width: size, height: size, fontSize: size * 0.37, background: `color-mix(in oklab, ${color} 18%, transparent)`, color }}>
      {icon ? <Icon name={icon} size={size * 0.47} /> : (text ?? '?').slice(0, 1).toUpperCase()}
    </span>
  );
}

export function HowButton({ onClick, label = 'איך חושב?' }: { onClick: () => void; label?: string }) {
  return <button className="inline-flex shrink-0 items-center whitespace-nowrap gap-1 rounded-lg px-2 py-1 text-[12.5px] text-muted hover:surface-2 hover:text-primary" onClick={onClick}><Icon name="info" size={14} />{label}</button>;
}

export function Segmented<T extends string>({ options, value, onChange }: { options: { id: T; label: ReactNode }[]; value: T; onChange: (v: T) => void }) {
  return (
    <div className="inline-flex rounded-xl border hairline surface-2 p-[3px]">
      {options.map((o) => <button key={o.id} type="button" onClick={() => onChange(o.id)} className={`rounded-[9px] px-3 py-1 text-[12.5px] ${value === o.id ? 'bg-[var(--surface-1)] text-primary shadow-sm' : 'text-secondary'}`}>{o.label}</button>)}
    </div>
  );
}

/** Open windows, oldest first: Escape closes only the top one. */
const openWindows: symbol[] = [];
export function useEsc(open: boolean, onClose: () => void) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    if (!open) return;
    const me = Symbol();
    openWindows.push(me);
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape' && openWindows.at(-1) === me) close.current(); };
    window.addEventListener('keydown', h);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { openWindows.splice(openWindows.indexOf(me), 1); window.removeEventListener('keydown', h); document.body.style.overflow = prev; };
  }, [open]);
}

/**
 * Windows are drawn directly under <body>. A window opened from inside a form field would otherwise sit inside
 * its <label>, where Safari forwards taps to the field's button – so closing the window re-opened it at once.
 */
export const overlay = (node: ReactNode) => createPortal(node, document.body);

export function Modal({ open, onClose, title, children, wide = false }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; wide?: boolean }) {
  useEsc(open, onClose);
  if (!open) return null;
  return overlay(
    <div className="fixed inset-0 z-[55] flex items-end justify-center bg-black/50 backdrop-blur-[2px] sm:items-center sm:p-4" onClick={onClose}>
      <div className={`ft-in max-h-[92dvh] w-full overflow-auto rounded-t-[24px] border hairline bg-[var(--surface-1)] p-5 shadow-2xl sm:rounded-[22px] ${wide ? 'sm:max-w-4xl' : 'sm:max-w-lg'}`} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="mb-4 flex items-center justify-between gap-3"><h3 className="text-[16px] font-bold">{title}</h3><button className="btn-ghost size-9 !p-0" onClick={onClose} aria-label="סגור"><Icon name="x" /></button></div>
        {children}
      </div>
    </div>
  );
}

/** Side panel on desktop, full-height sheet on phones. */
export function Drawer({ open, onClose, title, children, header, width = 'max-w-2xl' }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; header?: ReactNode; width?: string }) {
  useEsc(open, onClose);
  if (!open) return null;
  return overlay(
    <div className="fixed inset-0 z-40 bg-black/45 backdrop-blur-[2px]" onClick={onClose}>
      <aside className={`ft-sheet absolute inset-x-0 bottom-0 top-2 flex flex-col overflow-hidden rounded-t-[26px] border hairline bg-[var(--surface-1)] shadow-2xl md:inset-y-0 md:end-0 md:start-auto md:top-0 md:w-full md:rounded-none md:border-y-0 md:border-e-0 ${width}`} onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true">
        <div className="mx-auto mt-2 h-1.5 w-10 shrink-0 rounded-full surface-3 md:hidden" />
        <header className="flex items-center justify-between gap-3 px-5 pb-2 pt-3"><div className="min-w-0 truncate text-[13px] text-muted">{title}</div><button className="btn-ghost size-9 shrink-0 !p-0" onClick={onClose} aria-label="סגור"><Icon name="x" /></button></header>
        {header}
        <div className="flex-1 overflow-auto px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">{children}</div>
      </aside>
    </div>
  );
}

export function Tabs<T extends string>({ tabs, value, onChange, className = '', dense = false }: { tabs: { id: T; label: ReactNode; icon?: IconName }[]; value: T; onChange: (v: T) => void; className?: string; dense?: boolean }) {
  return (
    // Tabs wrap to more rows instead of scrolling: hidden tabs (settings → keys/notifications, drawer → notes/receipts) were undiscoverable.
    <div className={`mb-4 flex flex-wrap gap-x-0.5 border-b hairline ${className}`} role="tablist">
      {tabs.map((t) => (
        <button key={t.id} role="tab" aria-selected={value === t.id} onClick={() => { if (value !== t.id && typeof t.label === 'string') seen('tab', { text: t.label }); onChange(t.id); }} className={`-mb-px inline-flex items-center gap-1.5 whitespace-nowrap border-b-2 transition ${dense ? 'px-2 py-2 text-[13px]' : 'px-3 py-2.5 text-[13.5px]'} ${value === t.id ? 'border-[var(--brand-a)] font-semibold text-primary' : 'border-transparent text-muted hover:text-primary'}`}>{t.icon && <Icon name={t.icon} size={15} />}{t.label}</button>
      ))}
    </div>
  );
}

export function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="label">{label}</span>
      {children}
      {help && <span className="mt-1 block text-xs text-muted">{help}</span>}
    </label>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className="inline-flex items-center gap-2 text-sm">
      <span className="relative h-6 w-11 rounded-full transition" style={{ background: checked ? 'var(--brand-a)' : 'var(--surface-3)', boxShadow: 'inset 0 0 0 1px var(--line-2)' }}><span className={`absolute top-0.5 size-5 rounded-full bg-white shadow transition-all ${checked ? 'start-5' : 'start-0.5'}`} /></span>
      {label}
    </button>
  );
}

/** Budget-style meter: status color + the caller shows a word/icon next to it. */
export function Progress({ value, max, danger = 100 }: { value: number; max: number; danger?: number }) {
  const p = max > 0 ? Math.min(150, (value / max) * 100) : 0;
  const color = p >= danger ? 'var(--critical)' : p >= 80 ? 'var(--warning)' : 'var(--good)';
  return <div className="h-[7px] w-full overflow-hidden rounded-full surface-3"><div className="h-full rounded-full transition-all" style={{ width: `${Math.min(100, p)}%`, background: color }} /></div>;
}

export function Meter({ parts }: { parts: { value: number; color: string }[] }) {
  return <div className="flex h-[7px] w-full gap-[2px] overflow-hidden rounded-full surface-3">{parts.map((p, i) => <span key={i} className="h-full rounded-full" style={{ width: `${Math.max(0, Math.min(100, p.value))}%`, background: p.color }} />)}</div>;
}

export function Kv({ rows }: { rows: [ReactNode, ReactNode][] }) {
  return <dl className="grid grid-cols-[110px_1fr] gap-x-3 gap-y-2 text-[13px]">{rows.map(([k, v], i) => <div key={i} className="contents"><dt className="text-muted">{k}</dt><dd className="min-w-0 break-words">{v}</dd></div>)}</dl>;
}
