/**
 * Key material lives in files under FINTRACK_KEYS_DIR (default /run/fintrack-keys), mounted
 * read-only and normally on tmpfs (unsealed from the TPM at boot, see infra/keys/).
 * Fail closed: in production a missing required key stops the service.
 */
import fs from 'node:fs';
import path from 'node:path';

export const KEY_NAMES = [
  'data_key', 'jwt_secret', 'service_token', 'db_app_password', 'db_worker_password',
  'db_readonly_password', 'db_member_password', 'creds_public.pem', 'creds_private.pem', 'mcp_service_token',
  'bot_service_token', 'watchdog_service_token',
] as const;
export type KeyName = (typeof KEY_NAMES)[number];

export function keysDir(): string {
  return process.env.FINTRACK_KEYS_DIR || '/run/fintrack-keys';
}

export function readKey(name: KeyName, opts: { required?: boolean } = {}): string | null {
  const required = opts.required ?? process.env.NODE_ENV === 'production';
  const file = path.join(keysDir(), name);
  try {
    const v = fs.readFileSync(file, 'utf8').trim();
    if (v) return v;
  } catch {
    /* fall through */
  }
  if (required) {
    // Never print key contents, only the name.
    throw new Error(`required key "${name}" is missing in ${keysDir()} – refusing to start`);
  }
  return null;
}

export function keyExists(name: KeyName): boolean {
  try {
    return fs.statSync(path.join(keysDir(), name)).size > 0;
  } catch {
    return false;
  }
}
