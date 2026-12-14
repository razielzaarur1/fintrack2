/**
 * Dates are plain 'YYYY-MM-DD' strings (calendar dates, no time zone). All arithmetic in UTC
 * on those strings, so the server time zone can never shift a day.
 */
export type IsoDate = string;

const RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertDate(d: string): IsoDate {
  if (!RE.test(d)) throw new Error(`invalid date: ${d}`);
  return d;
}

function toUtc(d: IsoDate): Date {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, day));
}

function fromUtc(dt: Date): IsoDate {
  return dt.toISOString().slice(0, 10);
}

export function addDays(d: IsoDate, n: number): IsoDate {
  const dt = toUtc(d);
  dt.setUTCDate(dt.getUTCDate() + n);
  return fromUtc(dt);
}

export function diffDays(a: IsoDate, b: IsoDate): number {
  return Math.round((toUtc(a).getTime() - toUtc(b).getTime()) / 86400000);
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** Day-of-month clamped to the month length (31 in February → 28/29). */
export function dateInMonth(y: number, m: number, day: number): IsoDate {
  const d = Math.min(day, daysInMonth(y, m));
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function ym(d: IsoDate): { y: number; m: number; day: number } {
  const [y, m, day] = d.split('-').map(Number) as [number, number, number];
  return { y, m, day };
}

export function addMonths(y: number, m: number, n: number): { y: number; m: number } {
  const idx = y * 12 + (m - 1) + n;
  return { y: Math.floor(idx / 12), m: (idx % 12) + 1 };
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(d: IsoDate): number {
  return toUtc(d).getUTCDay();
}

/** Israeli business day: Friday (5) and Saturday (6) are not business days. Holidays: optional list. */
export function isBusinessDay(d: IsoDate, holidays: ReadonlySet<string> = new Set()): boolean {
  const w = weekday(d);
  return w !== 5 && w !== 6 && !holidays.has(d);
}

export function nextBusinessDay(d: IsoDate, holidays?: ReadonlySet<string>): IsoDate {
  let x = d;
  while (!isBusinessDay(x, holidays)) x = addDays(x, 1);
  return x;
}

export function businessDaysBetween(a: IsoDate, b: IsoDate, holidays?: ReadonlySet<string>): number {
  const [from, to, sign] = a <= b ? [a, b, 1] : [b, a, -1];
  let n = 0;
  for (let x = from; x < to; x = addDays(x, 1)) if (isBusinessDay(addDays(x, 1), holidays)) n++;
  return n * sign;
}

/**
 * Financial month. With startDay=10 the month "2026-11" runs 2026-11-10 … 2026-12-09.
 * A start day of 29–31 is clamped to the last day of short months.
 * The key is the calendar month in which the period STARTS.
 */
export function financialMonthKey(d: IsoDate, startDay: number): string {
  const { y, m, day } = ym(d);
  const startThis = Math.min(startDay, daysInMonth(y, m));
  const p = day >= startThis ? { y, m } : addMonths(y, m, -1);
  return `${p.y}-${String(p.m).padStart(2, '0')}`;
}

export function financialMonthRange(key: string, startDay: number): { start: IsoDate; end: IsoDate } {
  const [y, m] = key.split('-').map(Number) as [number, number];
  const start = dateInMonth(y, m, startDay);
  const n = addMonths(y, m, 1);
  const end = addDays(dateInMonth(n.y, n.m, startDay), -1);
  return { start, end };
}

export function shiftMonthKey(key: string, n: number): string {
  const [y, m] = key.split('-').map(Number) as [number, number];
  const r = addMonths(y, m, n);
  return `${r.y}-${String(r.m).padStart(2, '0')}`;
}

export function todayIn(tz: string, now: Date = new Date()): IsoDate {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
