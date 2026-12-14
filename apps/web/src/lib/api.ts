/**
 * API client. Errors are ALWAYS surfaced (never "saved" on failure). 401 → pairing screen,
 * 503 setup_required → setup wizard. Cookies carry the device token (httpOnly).
 */
import { MEMBER } from './mode.ts';

export class ApiError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Listener = (e: ApiError) => void;
const listeners = new Set<Listener>();
export function onApiError(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const authState = { onUnauthorized: () => {}, onSetupRequired: () => {} };

/** The first-run link (#setup=…) printed by the server: kept for this tab and sent with the wizard's requests only. */
const SETUP_KEY = 'ft:setup';
if (typeof location !== 'undefined' && location.hash.startsWith('#setup=')) {
  sessionStorage.setItem(SETUP_KEY, decodeURIComponent(location.hash.slice('#setup='.length)));
  history.replaceState(null, '', location.pathname + location.search);
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; quiet?: boolean; signal?: AbortSignal; base?: string; headers?: Record<string, string> } = {}): Promise<T> {
  const isForm = typeof FormData !== 'undefined' && opts.body instanceof FormData;
  const setup = path.startsWith('/api/setup/') && typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(SETUP_KEY) : null;
  if (setup) opts = { ...opts, headers: { 'x-setup-token': setup, ...(opts.headers ?? {}) } };
  const res = await fetch(`${opts.base ?? ''}${path}`, {
    method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
    credentials: 'same-origin',
    headers: { ...(opts.body !== undefined && !isForm ? { 'content-type': 'application/json' } : {}), ...(opts.headers ?? {}) },
    body: opts.body === undefined ? undefined : isForm ? (opts.body as FormData) : JSON.stringify(opts.body),
    signal: opts.signal,
    // Their server never redirects. A redirect is the sign-in page in front of it: its session ended while the page was open.
    redirect: MEMBER ? 'manual' : 'follow',
  });
  if (res.type === 'opaqueredirect') return signInAgain(opts.method !== undefined && opts.method !== 'GET' && !READ_POSTS.some((r) => path.startsWith(r)));
  const text = await res.text();
  let json: unknown = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    const j = (json ?? {}) as { error?: string; message?: string };
    const err = new ApiError(res.status, j.error ?? 'error', j.message ?? `שגיאה (${res.status})`);
    if (res.status === 401 && !path.startsWith('/tma')) authState.onUnauthorized();
    else if (res.status === 503 && j.error === 'setup_required') authState.onSetupRequired();
    else if (!opts.quiet) listeners.forEach((l) => l(err));
    throw err;
  }
  // Tell every open screen that data changed (useApi listens) – writes only, not the read-style POSTs.
  const method = (opts.method ?? (opts.body === undefined ? 'GET' : 'POST')).toUpperCase();
  if (method !== 'GET' && !READ_POSTS.some((r) => path.startsWith(r)) && typeof window !== 'undefined') window.dispatchEvent(new Event('ft:mutated'));
  return json as T;
}

let leaving = false;
/** Loading the page again leads to the sign-in page and back. An installed app has no refresh button. */
function signInAgain(write: boolean): Promise<never> {
  const last = Number(sessionStorage.getItem('ft:signin') ?? 0);
  if (!leaving && Date.now() - last > 20_000) {
    leaving = true;
    sessionStorage.setItem('ft:signin', String(Date.now()));
    setTimeout(() => location.reload(), write ? 4000 : 0);
  }
  const err = new ApiError(0, 'sign_in', write ? 'פג תוקף הכניסה, והשינוי לא נשמר. הדף נטען מחדש.' : 'פג תוקף הכניסה. צריך לרענן את הדף.');
  if (leaving && !write) return new Promise(() => {}); // the page is on its way out
  listeners.forEach((l) => l(err));
  return Promise.reject(err);
}

/** POST endpoints that only read (running/explaining a metric, previews, code requests): no refresh. */
const READ_POSTS = ['/api/seen', '/api/finql/run', '/api/finql/explain', '/api/finql/ai', '/api/confirm/request', '/api/reclassify/preview', '/api/essentiality/suggest', '/api/budgets/check', '/api/telegram/test', '/api/telegram/detect', '/api/setup/', '/api/devices/pairing-code', '/tma/'];

export const get = <T>(p: string, signal?: AbortSignal) => api<T>(p, { signal });
export const post = <T>(p: string, body?: unknown) => api<T>(p, { method: 'POST', body: body ?? {} });
export const put = <T>(p: string, body: unknown) => api<T>(p, { method: 'PUT', body });
export const patch = <T>(p: string, body: unknown) => api<T>(p, { method: 'PATCH', body });
export const del = <T>(p: string, body?: unknown) => api<T>(p, { method: 'DELETE', body });

/** Telegram confirmation flow for dangerous actions: request a code, then retry with it. */
export async function withConfirm<T>(action: string, payload: unknown, run: (c: { confirmId?: string; confirmCode?: string }) => Promise<T>, ask: (msg: string, opts?: { numeric?: boolean }) => Promise<string | null>): Promise<T | null> {
  try {
    return await run({});
  } catch (e) {
    if (!(e instanceof ApiError) || e.code !== 'confirm_required') throw e;
  }
  const r = await post<{ confirmId: string; sent: boolean }>('/api/confirm/request', { action, payload });
  if (!r.sent) throw new ApiError(400, 'no_telegram', 'טלגרם לא מוגדר – אי אפשר לשלוח קוד אישור');
  const code = await ask('נשלח אליך קוד בטלגרם. הזן אותו כאן:', { numeric: true });
  if (!code) return null;
  return run({ confirmId: r.confirmId, confirmCode: code.trim() });
}
