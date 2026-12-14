/**
 * Field encryption for text stored in the DB.
 * Format v2: "e2:" + base64(iv(12) || tag(16) || ciphertext)  – AES-256-GCM (authenticated).
 * Format v1 ("e1:", AES-256-CBC, from the old FinTrack) is decrypt-only, for the import tool.
 * Amounts, dates, ids and flags are never encrypted, so SQL statistics keep working.
 */
import crypto from 'node:crypto';

const V2 = 'e2:';
const V1 = 'e1:';
const J2 = 'j2:';

export type DataKey = Buffer & { readonly __brand?: 'DataKey' };

export function parseDataKey(hex: string): DataKey {
  const s = String(hex ?? '').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error('data key must be 64 hex characters');
  return Buffer.from(s, 'hex');
}

/** Derive independent sub-keys so one leaked purpose key does not expose the others. */
export function deriveKey(master: DataKey, purpose: 'field' | 'index' | 'token' | 'backup' | 'setup'): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', master, Buffer.alloc(0), `fintrack2:${purpose}`, 32));
}

/** The first-run wizard's one-time link: derived from this install's data key, so it is unknown elsewhere and nothing new is stored. */
export function setupToken(dataKeyHex: string): string {
  return crypto.createHmac('sha256', deriveKey(parseDataKey(dataKeyHex), 'setup')).update('setup-link').digest('base64url').slice(0, 24);
}

export class FieldCipher {
  readonly #enc: Buffer;
  readonly #idx: Buffer;
  readonly #legacy: Buffer | null;

  constructor(master: DataKey, legacyKey: Buffer | null = null) {
    this.#enc = deriveKey(master, 'field');
    this.#idx = deriveKey(master, 'index');
    this.#legacy = legacyKey;
  }

  encrypt(plain: string | null | undefined): string | null {
    if (plain === null || plain === undefined || plain === '') return plain === '' ? '' : null;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', this.#enc, iv);
    const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
    return V2 + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
  }

  /** Throws on tampered data: a wrong value must never be shown silently. */
  decrypt(value: string | null | undefined): string | null {
    if (value === null || value === undefined) return null;
    if (value.startsWith(V2)) {
      const buf = Buffer.from(value.slice(V2.length), 'base64');
      if (buf.length < 28) throw new Error('ciphertext too short');
      const d = crypto.createDecipheriv('aes-256-gcm', this.#enc, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
    }
    if (value.startsWith(V1)) {
      if (!this.#legacy) throw new Error('legacy (e1) value but no legacy key configured');
      const buf = Buffer.from(value.slice(V1.length), 'base64');
      const d = crypto.createDecipheriv('aes-256-cbc', this.#legacy, buf.subarray(0, 16));
      return Buffer.concat([d.update(buf.subarray(16)), d.final()]).toString('utf8');
    }
    return value; // plaintext (should not exist in production; the integrity check reports it)
  }

  encryptJson(obj: unknown): string | null {
    if (obj === null || obj === undefined) return null;
    const e = this.encrypt(JSON.stringify(obj));
    return e ? J2 + e.slice(V2.length) : null;
  }

  decryptJson<T = unknown>(value: string | null | undefined): T | null {
    if (value === null || value === undefined) return null;
    if (value.startsWith(J2)) return JSON.parse(this.decrypt(V2 + value.slice(J2.length)) ?? 'null') as T;
    if (value.startsWith('j1:')) return JSON.parse(this.decrypt(V1 + value.slice(3)) ?? 'null') as T; // old FinTrack
    return JSON.parse(value) as T;
  }

  /** Deterministic blind index (HMAC) for equality search/grouping without exposing the text. */
  blindIndex(normalized: string | null | undefined): string | null {
    if (!normalized) return null;
    return crypto.createHmac('sha256', this.#idx).update(normalized, 'utf8').digest('base64url').slice(0, 32);
  }
}

export function isEncryptedValue(v: unknown): boolean {
  return typeof v === 'string' && (v.startsWith(V2) || v.startsWith(J2) || v.startsWith(V1));
}
