/** The additional users' site tells its server what was opened, for the owner's list. Nothing is sent from the main site. */
import { useEffect, useRef } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { api } from './api.ts';
import { MEMBER } from './mode.ts';

type Seen = 'open' | 'push_open' | 'page' | 'tab' | 'txn' | 'receipt' | 'details' | 'search';

/** One after the other, so the list keeps the order in which things were opened. */
let last: Promise<unknown> = Promise.resolve();
export function seen(what: Seen, about: { page?: string; txnId?: string; text?: string } = {}): void {
  if (!MEMBER) return;
  const body = { what, ...about, ...(about.text ? { text: about.text.slice(0, 300) } : {}) };
  last = last.then(() => api('/api/seen', { body, quiet: true })).catch(() => {});
}

/** Reports something once, when it appears on the screen. */
export function useSeen(what: Seen, about: { txnId?: string; text?: string } | null): void {
  const key = about && JSON.stringify(about);
  useEffect(() => { if (about) seen(what, about); }, [what, key]);
}

const monthName = (m: string) => new Date(`${m}-15T12:00:00`).toLocaleDateString('he-IL', { month: 'long', year: 'numeric' });
/** Back after this long in the background counts as opening the site again. */
const AWAY_MS = 5 * 60_000;

export function SeenPages(): null {
  const loc = useLocation();
  const navigate = useNavigate();
  const opened = useRef(false);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.exec(new URLSearchParams(loc.search).get('m') ?? '')?.[0];
  const about = { page: loc.pathname, ...(month ? { text: `חודש: ${monthName(month)}` } : {}) };
  const now = useRef(about);
  now.current = about;
  useEffect(() => {
    const q = new URLSearchParams(loc.search);
    if (opened.current) seen('page', about);
    else if (q.has('push')) {
      seen('push_open');
      // Taken off the address, so a refresh does not count as opening the message again.
      q.delete('push');
      void navigate({ pathname: loc.pathname, search: q.toString() }, { replace: true });
    } else seen('open', about);
    opened.current = true;
  }, [loc.pathname, month]);
  useEffect(() => {
    let left = 0;
    const on = () => {
      if (document.visibilityState === 'hidden') left = Date.now();
      else if (left && Date.now() - left >= AWAY_MS) seen('open', now.current);
    };
    document.addEventListener('visibilitychange', on);
    return () => document.removeEventListener('visibilitychange', on);
  }, []);
  return null;
}

const YES: Record<string, string> = { unreviewed: 'לא נבדקו', needsReview: 'לבדיקה', uncategorized: 'ללא סיווג', flagged: 'מסומנות', installments: 'תשלומים', foreign: 'מט"ח' };
const SORT: Record<string, string> = { date_asc: 'ישנות קודם', amount_desc: 'סכום גבוה קודם', amount_asc: 'סכום נמוך קודם' };
const day = (d: string) => d.split('-').reverse().join('/');

/** The search and the filters of the transactions screen in words, empty for none. */
export function filterText(q: URLSearchParams, names: { account: (id: string) => string | undefined; category: (id: string) => string | undefined }): string {
  const v = (k: string) => q.get(k) ?? '';
  const list = (k: string, name: (id: string) => string | undefined) => v(k).split(',').filter(Boolean).map((id) => name(id) ?? 'אחר').join(', ');
  return [
    v('q') && `חיפוש: ${v('q')}`,
    v('from') && `מתאריך ${day(v('from'))}`, v('to') && `עד תאריך ${day(v('to'))}`, v('month') && `חודש: ${monthName(v('month'))}`,
    v('accounts') && `חשבון: ${list('accounts', names.account)}`, v('categories') && `קטגוריה: ${list('categories', names.category)}`, v('trip') && 'טיול',
    ...Object.entries(YES).map(([k, he]) => v(k) === 'true' && he),
    v('direction') && (v('direction') === 'debit' ? 'רק חיובים' : 'רק זיכויים'), SORT[v('sort')],
  ].filter(Boolean).join(' · ');
}
