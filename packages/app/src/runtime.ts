/**
 * Process bootstrap shared by api / worker / bot / mcp: read key files (fail closed), connect
 * with the role's own DB user, build the cipher and the owner context.
 */
import { FieldCipher, parseDataKey, readKey, type KeyName } from '@fintrack/crypto';
import { bootstrap, createPgDb, listMigrations, migrate, type Db } from '@fintrack/db';
import type { AppContext, Logger } from './context.ts';

export type Role = 'api' | 'worker' | 'bot' | 'mcp' | 'member';

const DB_USER: Record<Role, { user: string; key: KeyName }> = {
  api: { user: 'fintrack_app', key: 'db_app_password' },
  worker: { user: 'fintrack_worker', key: 'db_worker_password' },
  bot: { user: 'fintrack_app', key: 'db_app_password' },
  mcp: { user: 'fintrack_app', key: 'db_app_password' },
  // The additional user's site: its own database user, which cannot read secrets or bank logins (migration 023).
  member: { user: 'fintrack_member', key: 'db_member_password' },
};

const MEMBER_DB_OPTIONS = '-c timezone=Asia/Jerusalem -c search_path=member,public -c statement_timeout=20000';

export function jsonLogger(role: Role): Logger {
  const line = (level: string) => (obj: unknown, msg?: string) => {
    const base = typeof obj === 'object' && obj !== null ? obj : { value: obj };
    process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level, role, msg, ...base })}\n`);
  };
  return { info: line('info'), warn: line('warn'), error: line('error') };
}

async function ownerId(db: Db): Promise<string> {
  for (;;) {
    const id = (await db.query<{ id: string }>('SELECT id FROM users ORDER BY created_at LIMIT 1')).rows[0]?.id;
    if (id) return id;
    await new Promise((r) => setTimeout(r, 2000));
  }
}

export async function createRuntime(role: Role, opts: { runMigrations?: boolean } = {}): Promise<{ ctx: AppContext; db: Db; readonlyDb: Db | null }> {
  const log = jsonLogger(role);
  const dataKey = readKey('data_key', { required: true })!;
  const dbUser = DB_USER[role];
  const db = createPgDb({
    host: process.env.DB_HOST ?? 'postgres',
    port: Number(process.env.DB_PORT ?? 5432),
    database: process.env.DB_NAME ?? 'fintrack',
    user: process.env.DB_USER ?? dbUser.user,
    password: process.env.DB_PASSWORD_FILE_OVERRIDE ? undefined : readKey(dbUser.key, { required: true })!,
    options: role === 'member' ? MEMBER_DB_OPTIONS : '-c timezone=Asia/Jerusalem',
  });
  if (opts.runMigrations) {
    const applied = await migrate(db, (m) => log.info({}, m));
    if (applied.length) log.info({ applied }, 'migrations applied');
  } else {
    // Other services wait until the API has applied every migration this code expects.
    const want = Math.max(...listMigrations().map((m) => m.version));
    for (let i = 0; ; i++) {
      const v = await db.query<{ v: number | null }>(`SELECT max(version) AS v FROM schema_migrations`).then((r) => Number(r.rows[0]?.v ?? 0)).catch(() => 0);
      if (v >= want) break;
      if (i % 10 === 0) log.info({ have: v, want }, 'waiting for migrations');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  // The additional user's site may not create anything: it waits for the owner's record.
  const userId = role === 'member' ? await ownerId(db) : await db.tx((q) => bootstrap(q));
  const legacy = process.env.FINTRACK_LEGACY_KEY_HEX ? Buffer.from(process.env.FINTRACK_LEGACY_KEY_HEX, 'hex') : null;
  const ctx: AppContext = { db, cipher: new FieldCipher(parseDataKey(dataKey), legacy), userId, log, now: () => new Date() };
  let readonlyDb: Db | null = null;
  const roPass = readKey('db_readonly_password', { required: false });
  if (role === 'api' || role === 'mcp') {
    readonlyDb = roPass
      ? createPgDb({ host: process.env.DB_HOST ?? 'postgres', port: Number(process.env.DB_PORT ?? 5432), database: process.env.DB_NAME ?? 'fintrack', user: 'fintrack_readonly', password: roPass, max: 3, options: '-c statement_timeout=3000 -c default_transaction_read_only=on -c timezone=Asia/Jerusalem' })
      : null;
  }
  // Same user, but its charts run on connections that can only read.
  if (role === 'member') {
    readonlyDb = createPgDb({
      host: process.env.DB_HOST ?? 'postgres', port: Number(process.env.DB_PORT ?? 5432), database: process.env.DB_NAME ?? 'fintrack', user: dbUser.user, password: readKey(dbUser.key, { required: true })!, max: 3,
      options: '-c statement_timeout=3000 -c default_transaction_read_only=on -c timezone=Asia/Jerusalem -c search_path=member,public',
    });
  }
  return { ctx, db, readonlyDb };
}
