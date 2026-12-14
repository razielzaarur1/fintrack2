import { useCallback, useEffect, useRef, useState } from 'react';
import { get } from './api.ts';

/** Fetch once per key change; aborts the previous request (no double loads). */
export function useApi<T>(path: string | null, deps: unknown[] = []): { data: T | null; loading: boolean; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(!!path);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const ctrl = useRef<AbortController | null>(null);
  const silent = useRef(false);
  useEffect(() => {
    if (!path) { setLoading(false); return; }
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    // A background refresh (after a change elsewhere) keeps showing the current data – no spinner flash.
    if (!silent.current) setLoading(true);
    silent.current = false;
    get<T>(path, c.signal)
      .then((d) => { if (!c.signal.aborted) { setData(d); setError(null); } })
      .catch((e: Error) => { if (!c.signal.aborted && e.name !== 'AbortError') setError(e.message); })
      .finally(() => { if (!c.signal.aborted) setLoading(false); });
    return () => c.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, n, ...deps]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  // Live updates: any write anywhere (through api()) refreshes every visible list and number, and data is
  // refreshed when the tab comes back to the foreground – no manual page reload needed.
  useEffect(() => {
    if (!path) return;
    let t: ReturnType<typeof setTimeout> | null = null;
    const soon = () => { if (t) clearTimeout(t); t = setTimeout(() => { silent.current = true; setN((x) => x + 1); }, 200); };
    const vis = () => { if (document.visibilityState === 'visible') soon(); };
    window.addEventListener('ft:mutated', soon);
    document.addEventListener('visibilitychange', vis);
    return () => { if (t) clearTimeout(t); window.removeEventListener('ft:mutated', soon); document.removeEventListener('visibilitychange', vis); };
  }, [path]);
  return { data, loading, error, reload };
}

/** A counter that bumps (debounced) whenever data changes anywhere – add it to effect deps for live refresh. */
export function useMutationTick(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | null = null;
    const on = () => { if (t) clearTimeout(t); t = setTimeout(() => setN((x) => x + 1), 200); };
    window.addEventListener('ft:mutated', on);
    return () => { if (t) clearTimeout(t); window.removeEventListener('ft:mutated', on); };
  }, []);
  return n;
}

/** Whether a CSS media query matches, kept up to date. */
export function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => { const mq = matchMedia(query); const on = () => setMatches(mq.matches); on(); mq.addEventListener('change', on); return () => mq.removeEventListener('change', on); }, [query]);
  return matches;
}

/** Touch devices: first tap previews (tooltip), second tap opens. Mouse: hover previews, click opens. */
export const isTouch = () => typeof window !== 'undefined' && window.matchMedia?.('(hover: none)').matches;

export interface Category {
  id: string;
  parent_id: string | null;
  name: string;
  system_key: string | null;
  stats_behavior: 'expense' | 'income' | 'exclude';
  essentiality: 'essential' | 'important' | 'flexible';
  default_fixed: boolean;
  is_savings: boolean;
  color: string;
  icon: string;
  sort_order: number;
  archived_at: string | null;
  txn_count?: number;
}

let catCache: Promise<Category[]> | null = null;
let catLoader: () => Promise<Category[]> = () => get<Category[]>('/api/categories');
/** The Mini App loads categories from its own (initData-authenticated) endpoint. */
export function setCategoriesLoader(fn: () => Promise<Category[]>): void { catLoader = fn; catCache = null; }
export function invalidateCategories(): void { catCache = null; }
export function useCategories(): { cats: Category[]; byId: Map<string, Category>; reload: () => void } {
  const [cats, setCats] = useState<Category[]>([]);
  const [n, setN] = useState(0);
  useEffect(() => {
    catCache ??= catLoader();
    catCache.then(setCats).catch(() => { catCache = null; });
  }, [n]);
  useEffect(() => {
    const on = () => { invalidateCategories(); setN((x) => x + 1); };
    window.addEventListener('ft:mutated', on);
    return () => window.removeEventListener('ft:mutated', on);
  }, []);
  return { cats, byId: new Map(cats.map((c) => [c.id, c])), reload: () => { invalidateCategories(); setN((x) => x + 1); } };
}
