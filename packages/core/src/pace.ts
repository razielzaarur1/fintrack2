/** How a month usually fills up, day by day, and where the running month is heading. Works in agorot. */

export interface PaceMonth { days: number; byDay: Map<number, number> }   // spending on the 1st, 2nd… day of the financial month

export interface Pace {
  /** Cumulative, one value per day of the month. */
  actual: (number | null)[];
  usual: (number | null)[];
  projected: (number | null)[];
  /** What was usually spent by today, and what the month is expected to end at (null without earlier months). */
  usualByNow: number | null;
  end: number | null;
  spent: number;
  months: number;
}

function cumulative(m: PaceMonth, length: number): number[] {
  const out: number[] = [];
  let sum = 0;
  for (let d = 1; d <= length; d++) {
    sum += m.byDay.get(d) ?? 0;
    // A longer month's last days belong to this month's last day, so both end at the full total.
    if (d === length) for (const [day, v] of m.byDay) if (day > length) sum += v;
    out.push(sum);
  }
  return out;
}

/**
 * @param elapsed days that have started (the whole length for a finished month)
 * The end of the month = spent so far + what usually still came after this day. So rent that always falls on the
 * 28th is expected before it is charged, and a big purchase on the 3rd is not multiplied by ten.
 */
export function monthPace(current: PaceMonth, history: PaceMonth[], elapsed: number, averageOf: (values: number[]) => number): Pace {
  const n = current.days;
  const mine = cumulative(current, n);
  const past = history.map((h) => cumulative(h, n));
  const at = Math.min(Math.max(elapsed, 1), n) - 1;
  const running = elapsed < n;
  const spent = mine[at]!;
  const usual = past.length ? mine.map((_, d) => Math.round(averageOf(past.map((p) => p[d]!)))) : mine.map(() => null);
  // Charges already booked for later this month are a floor: they will come.
  const later = (d: number) => Math.max(past.length ? Math.round(averageOf(past.map((p) => p[d]! - p[at]!))) : 0, mine[d]! - spent);
  return {
    actual: mine.map((v, d) => (d <= at ? v : null)),
    usual,
    projected: mine.map((_, d) => (running && past.length && d >= at ? spent + later(d) : null)),
    usualByNow: past.length ? usual[at]! : null,
    end: !running ? mine[n - 1]! : past.length ? spent + later(n - 1) : null,
    spent, months: past.length,
  };
}
