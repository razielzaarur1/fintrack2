/** Toasts (errors are always shown), undo toasts, and a promise-based prompt/confirm dialog. */
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { onApiError, post } from '../lib/api.ts';
import { Modal } from './ui.tsx';

interface Toast { id: number; text: string; tone: 'ok' | 'error' | 'info'; undo?: () => Promise<void> }
interface Ctx {
  toast: (text: string, tone?: Toast['tone']) => void;
  undoable: (text: string, undo: () => Promise<void>) => void;
  /** `numeric` opens the digits keyboard on a phone: only for answers that are a number or a code. */
  ask: (message: string, opts?: { placeholder?: string; defaultValue?: string; numeric?: boolean }) => Promise<string | null>;
  confirm: (message: string) => Promise<boolean>;
}

const FeedbackCtx = createContext<Ctx | null>(null);
export const useFeedback = (): Ctx => useContext(FeedbackCtx)!;

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const seq = useRef(0);
  const [dialog, setDialog] = useState<{ message: string; input: boolean; numeric?: boolean; placeholder?: string; value: string; resolve: (v: string | null) => void } | null>(null);

  const push = useCallback((t: Omit<Toast, 'id'>, ms = 6000) => {
    const id = ++seq.current;
    setToasts((x) => [...x, { ...t, id }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), ms);
  }, []);
  useEffect(() => onApiError((e) => push({ text: e.message, tone: 'error' }, 8000)), [push]);

  const ctx: Ctx = {
    toast: (text, tone = 'ok') => push({ text, tone }),
    undoable: (text, undo) => push({ text, tone: 'ok', undo }, 10000),
    ask: (message, opts) => new Promise((resolve) => setDialog({ message, input: true, numeric: opts?.numeric, placeholder: opts?.placeholder, value: opts?.defaultValue ?? '', resolve })),
    confirm: (message) => new Promise((resolve) => setDialog({ message, input: false, value: '', resolve: (v) => resolve(v !== null) })),
  };

  return (
    <FeedbackCtx.Provider value={ctx}>
      {children}
      {/* On a phone the dialog opens from the bottom: while it is open the messages move to the top, so they never cover its question. */}
      <div className={`fixed start-1/2 z-[60] flex w-[min(92vw,28rem)] -translate-x-1/2 flex-col gap-2 rtl:translate-x-1/2 ${dialog ? 'top-[calc(env(safe-area-inset-top)+0.75rem)]' : 'bottom-20 sm:bottom-6'}`}>
        {toasts.map((t) => (
          <div key={t.id} className={`flex items-center justify-between gap-3 rounded-xl px-4 py-3 text-sm shadow-lg ${t.tone === 'error' ? 'bg-rose-600 text-white' : t.tone === 'info' ? 'bg-slate-800 text-white' : 'bg-emerald-600 text-white'}`}>
            <span>{t.text}</span>
            {t.undo && <button className="rounded-lg bg-white/20 px-2 py-1 font-semibold" onClick={async () => { await t.undo!(); setToasts((x) => x.filter((y) => y.id !== t.id)); push({ text: 'בוטל', tone: 'info' }); }}>בטל</button>}
          </div>
        ))}
      </div>
      <Modal open={!!dialog} onClose={() => { dialog?.resolve(null); setDialog(null); }} title="אישור">
        {dialog && (
          <form onSubmit={(e) => { e.preventDefault(); dialog.resolve(dialog.input ? dialog.value : 'yes'); setDialog(null); }} className="space-y-3">
            <p className="text-sm">{dialog.message}</p>
            {dialog.input && <input autoFocus className="input" inputMode={dialog.numeric ? 'numeric' : undefined} placeholder={dialog.placeholder} value={dialog.value} onChange={(e) => setDialog({ ...dialog, value: e.target.value })} />}
            <div className="flex justify-end gap-2"><button type="button" className="btn-ghost" onClick={() => { dialog.resolve(null); setDialog(null); }}>ביטול</button><button className="btn-primary">אישור</button></div>
          </form>
        )}
      </Modal>
    </FeedbackCtx.Provider>
  );
}

/** Undo helper for audit-logged actions. */
export async function undoLast(entity: string, entityId: string): Promise<void> {
  const r = await fetch(`/api/audit?entity=${entity}&entityId=${entityId}&limit=1`).then((x) => x.json()) as { id: number }[];
  if (r[0]) await post('/api/undo', { auditId: r[0].id });
}
