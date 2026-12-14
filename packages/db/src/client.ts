/**
 * Minimal DB abstraction shared by api/worker/tests.
 * - pg in production, PGlite in tests (same SQL, real Postgres semantics).
 * - DATE (oid 1082) is returned as 'YYYY-MM-DD' text – never as a JS Date (avoids the day-shift trap).
 * - NUMERIC is returned as text; callers convert with toAgorot()/Number() explicitly.
 */
import pg from 'pg';

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
}

export interface Db extends Queryable {
  tx<R>(fn: (q: Queryable) => Promise<R>): Promise<R>;
  close(): Promise<void>;
}

pg.types.setTypeParser(1082, (v: string) => v);           // date
pg.types.setTypeParser(1114, (v: string) => v);           // timestamp without tz (unused, safety)

export function createPgDb(config: pg.PoolConfig): Db {
  const pool = new pg.Pool({ max: 10, ...config });
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      const r = await pool.query(sql, params as unknown[]);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
    async tx<R>(fn: (q: Queryable) => Promise<R>): Promise<R> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const q: Queryable = {
          async query<T>(sql: string, params: unknown[] = []) {
            const r = await client.query(sql, params as unknown[]);
            return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
          },
        };
        const out = await fn(q);
        await client.query('COMMIT');
        return out;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}
