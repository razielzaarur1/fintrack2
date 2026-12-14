/** Shared application context used by api, worker, bot and tests. */
import type { FieldCipher } from '@fintrack/crypto';
import type { Db, Queryable } from '@fintrack/db';
import type { AiProvider } from '@fintrack/ai';

export interface Logger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface AppContext {
  db: Db;
  cipher: FieldCipher;
  userId: string;
  log: Logger;
  now: () => Date;
  /** Injected AI provider (tests); production resolves Gemini from the encrypted secrets table. */
  ai?: AiProvider | null;
  /** Injected wait (tests); production waits for real. */
  sleep?: (ms: number) => Promise<void>;
}

/** `member:<id>`: one of the additional users. */
export type Actor = 'web' | 'tma' | 'bot' | 'mcp' | 'system' | 'worker' | `member:${string}`;

export const silentLogger: Logger = { info() {}, warn() {}, error() {} };

export type Q = Queryable;
