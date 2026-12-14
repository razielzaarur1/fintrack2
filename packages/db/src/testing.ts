/** PGlite-backed Db for tests and local experiments. Same interface as createPgDb. */
import { PGlite, types } from '@electric-sql/pglite';
import type { Db, Queryable } from './client.ts';
import { migrate } from './migrate.ts';

export async function createTestDb(opts: { migrate?: boolean } = {}): Promise<Db> {
  const lite = new PGlite({
    parsers: {
      [types.DATE]: (v: string) => v,
      [types.NUMERIC]: (v: string) => v,
      [types.TIMESTAMPTZ]: (v: string) => v,
    },
  });
  let chain: Promise<unknown> = Promise.resolve();
  const run = async <T>(sql: string, params: unknown[] = []) => {
    const r = params.length ? await lite.query<T>(sql, params) : await lite.exec(sql).then((rs) => rs[rs.length - 1] ?? { rows: [], affectedRows: 0 });
    return { rows: (r.rows ?? []) as T[], rowCount: (r as { affectedRows?: number }).affectedRows || r.rows?.length || 0 };
  };
  const db: Db = {
    query: <T>(sql: string, params: unknown[] = []) => run<T>(sql, params),
    async tx<R>(fn: (q: Queryable) => Promise<R>): Promise<R> {
      // PGlite is single-connection: serialize transactions.
      const p = chain.then(() => lite.transaction(async (t) => {
        const q: Queryable = {
          async query<T>(sql: string, params: unknown[] = []) {
            const r = params.length ? await t.query<T>(sql, params) : await t.exec(sql).then((rs) => rs[rs.length - 1] ?? { rows: [] });
            return { rows: (r.rows ?? []) as T[], rowCount: (r as { affectedRows?: number }).affectedRows || r.rows?.length || 0 };
          },
        };
        return fn(q);
      }));
      chain = p.catch(() => {});
      return p as Promise<R>;
    },
    async close() {
      await lite.close();
    },
  };
  if (opts.migrate !== false) await migrate(db);
  return db;
}
