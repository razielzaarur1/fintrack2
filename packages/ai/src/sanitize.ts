/**
 * What may leave the server (plan §15.3). Rich data is sent on purpose (raw JSON, decisions,
 * traces) so Gemini can really analyze – but identifiers are always stripped:
 * credentials/tokens, full account/card numbers (only last 4), national IDs, phone numbers,
 * e-mails, street addresses, and balances unless enabled.
 */

const BLOCKED_KEYS = /pass|secret|token|credential|cookie|otp|auth|session|card6|nationalid|usercode|username|email|phone|address|accountnumber/i;
const ALLOWED_RAW_KEYS = new Set(['type', 'date', 'processedDate', 'originalAmount', 'originalCurrency', 'chargedAmount', 'chargedCurrency', 'description', 'memo', 'status', 'installments', 'category', 'identifier']);

/** Mask long digit runs (account/card/ID numbers) keeping the last 4 digits. */
export function maskDigits(s: string): string {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)) return s; // our own ids
  return s
    .replace(/\b\d[\d -]{7,}\d\b/g, (m) => {
      if (/^(19|20)\d\d-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(m)) return m; // a date, not an identifier
      const d = m.replace(/\D/g, '');
      return d.length >= 8 ? `****${d.slice(-4)}` : m;
    })
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
    .replace(/\b0(?:5\d|[2-489])[- ]?\d{3}[- ]?\d{4}\b/g, '[phone]');
}

export function sanitizeValue(v: unknown, depth = 0): unknown {
  if (depth > 6) return null;
  if (typeof v === 'string') return maskDigits(v);
  // 33.300000000000004 looks like a long number to the final guard; a real one is an identifier.
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) >= 1e8 ? maskDigits(String(Math.abs(v))) : Number(v.toFixed(4));
  // The list we were asked to send (depth 0) is never cut – dropping transactions silently hid most of a batch.
  // Nested arrays (inside a transaction) stay capped.
  if (Array.isArray(v)) return (depth === 0 ? v : v.slice(0, 200)).map((x) => sanitizeValue(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (BLOCKED_KEYS.test(k)) continue;
      out[k] = sanitizeValue(x, depth + 1);
    }
    return out;
  }
  return v;
}

/** Scraper raw transaction → only known, safe fields. `identifier` is hashed-looking ids → masked. */
export function sanitizeRaw(raw: unknown): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALLOWED_RAW_KEYS.has(k)) continue;
    out[k] = k === 'identifier' ? (v === null || v === undefined ? null : `ref-${String(v).slice(-4)}`) : sanitizeValue(v);
  }
  return out;
}

/** Final guard used by tests and before every request: throws if something forbidden slipped through. */
export function assertSafePayload(payload: unknown, forbidden: string[]): void {
  // UUIDs are our own opaque ids, not personal numbers – ignore them for the long-number check.
  const s = JSON.stringify(payload).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, 'uuid');
  for (const f of forbidden) if (f && f.length >= 4 && s.includes(f)) throw new Error('payload contains a forbidden value');
  if (/\b\d{9,}\b/.test(s)) throw new Error('payload contains a long number (possible account/ID)');
}
