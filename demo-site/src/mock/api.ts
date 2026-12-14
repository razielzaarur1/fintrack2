/**
 * Drop-in replacement for apps/web/src/lib/api.ts in the demo build: the same exports, but every call is
 * answered in the browser by mock/server.ts instead of going over the network. Nothing leaves the page.
 */
import { handle, HttpError } from './server.ts';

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

const READ_POSTS = ['/api/seen', '/api/finql/run', '/api/finql/explain', '/api/finql/ai', '/api/confirm/request', '/api/reclassify/preview', '/api/essentiality/suggest', '/api/budgets/check', '/api/telegram/test', '/api/telegram/detect', '/api/setup/', '/api/devices/pairing-code', '/tma/'];
const wait = (ms: number, signal?: AbortSignal) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); });
});

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; quiet?: boolean; signal?: AbortSignal; base?: string; headers?: Record<string, string> } = {}): Promise<T> {
  const method = (opts.method ?? (opts.body === undefined ? 'GET' : 'POST')).toUpperCase();
  // A short pause, so loading states look like the real app.
  await wait(60 + Math.random() * 90, opts.signal);
  let result: unknown;
  try {
    const body = typeof FormData !== 'undefined' && opts.body instanceof FormData ? null : opts.body === undefined ? undefined : JSON.parse(JSON.stringify(opts.body));
    if (opts.body instanceof FormData) throw new HttpError(400, 'demo_only', 'באתר ההדגמה אי אפשר להעלות קבצים.');
    result = handle(method, path, body);
  } catch (e) {
    const err = e instanceof HttpError ? new ApiError(e.status, e.code, e.message) : new ApiError(500, 'error', e instanceof Error ? e.message : 'שגיאה');
    if (!(e instanceof HttpError)) console.error('demo api', path, e);
    if (!opts.quiet) listeners.forEach((l) => l(err));
    throw err;
  }
  if (method !== 'GET' && !READ_POSTS.some((r) => path.startsWith(r)) && typeof window !== 'undefined') window.dispatchEvent(new Event('ft:mutated'));
  // A copy, so screens never share objects with the demo data.
  return (result === undefined ? null : JSON.parse(JSON.stringify(result))) as T;
}

export const get = <T>(p: string, signal?: AbortSignal) => api<T>(p, { signal });
export const post = <T>(p: string, body?: unknown) => api<T>(p, { method: 'POST', body: body ?? {} });
export const put = <T>(p: string, body: unknown) => api<T>(p, { method: 'PUT', body });
export const patch = <T>(p: string, body: unknown) => api<T>(p, { method: 'PATCH', body });
export const del = <T>(p: string, body?: unknown) => api<T>(p, { method: 'DELETE', body });

/** No Telegram in the demo: dangerous actions just run. */
export async function withConfirm<T>(_action: string, _payload: unknown, run: (c: { confirmId?: string; confirmCode?: string }) => Promise<T>, _ask: (msg: string, opts?: { numeric?: boolean }) => Promise<string | null>): Promise<T | null> {
  return run({});
}
