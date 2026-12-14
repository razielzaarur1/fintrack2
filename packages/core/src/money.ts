/** Money is handled as integer agorot inside the engines – never floats. */
export type Agorot = number;

export function toAgorot(v: string | number | null | undefined): Agorot {
  if (v === null || v === undefined || v === '') return 0;
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) throw new Error(`invalid amount: ${v}`);
  return Math.round(n * 100);
}

export function fromAgorot(a: Agorot): number {
  return Math.round(a) / 100;
}

export function fmtILS(a: Agorot): string {
  const v = fromAgorot(a);
  return `₪${v.toLocaleString('he-IL', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
}

/** The one money format of alerts and findings: ₪1,234.50, −₪120. */
export function formatIls(a: Agorot): string {
  const agorot = Math.round(a);
  const digits = agorot % 100 ? 2 : 0;
  return `${agorot < 0 ? '−' : ''}₪${(Math.abs(agorot) / 100).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

/** The one date format of alerts and findings: 05/11/26. */
export function formatDay(iso: string): string {
  return `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(2, 4)}`;
}

export function pctDiff(a: number, b: number): number {
  if (b === 0) return a === 0 ? 0 : Infinity;
  return Math.abs(a - b) / Math.abs(b) * 100;
}

export function median(values: number[]): number {
  if (!values.length) return 0;
  const s = [...values].sort((x, y) => x - y);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

/** Split an amount into n parts that sum exactly to the total (remainder goes to the first parts). */
export function splitEven(total: Agorot, n: number): Agorot[] {
  const base = Math.trunc(total / n);
  let rem = total - base * n;
  return Array.from({ length: n }, () => {
    const step = rem === 0 ? 0 : Math.sign(rem);
    rem -= step;
    return base + step;
  });
}
