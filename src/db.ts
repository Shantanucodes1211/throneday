import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';

pg.types.setTypeParser(20, Number); // int8: cents and counters stay far below 2^53
pg.types.setTypeParser(1082, (v) => v); // date: keep YYYY-MM-DD, never a local-midnight Date

export type Db = pg.Pool;
export type Tx = pg.PoolClient;
export type Queryable = Pick<pg.ClientBase, 'query'>;

export function connect(databaseUrl: string): Db {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 20, statement_timeout: 15_000, idle_in_transaction_session_timeout: 30_000 });
  pool.on('error', (e) => console.error('idle database connection failed', e.message));
  return pool;
}

export async function tx<T>(db: Db, fn: (c: Tx) => Promise<T>): Promise<T> {
  const c = await db.connect();
  let broken: Error | undefined;
  try {
    await c.query('begin');
    const out = await fn(c);
    await c.query('commit');
    return out;
  } catch (e) {
    await c.query('rollback').catch((err: Error) => { broken = err; });
    throw e;
  } finally {
    c.release(broken);
  }
}

/** Test-only time travel. Production always reads the database clock unmodified. */
let offsetMs = 0;
export function setClockOffset(ms: number) {
  if (process.env.NODE_ENV === 'production') throw new Error('The clock cannot be moved in production');
  offsetMs = ms;
}

/**
 * Authoritative time: the database clock, read when called. Not now(), which is frozen at
 * transaction start and would be stale after waiting for the auction lock.
 */
export async function clock(q: Queryable): Promise<Date> {
  const { rows } = await q.query(
    `select date_trunc('milliseconds', clock_timestamp() + $1 * interval '1 millisecond') as now`, [offsetMs]);
  return rows[0].now;
}

export async function migrate(db: Db) {
  await tx(db, async (c) => {
    await c.query(`select pg_advisory_xact_lock(727001)`);
    await c.query(`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`);
    const dir = new URL('../migrations/', import.meta.url);
    const done = new Set((await c.query('select name from schema_migrations')).rows.map((r) => r.name));
    for (const name of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue;
      await c.query(await readFile(new URL(name, dir), 'utf8'));
      await c.query('insert into schema_migrations (name) values ($1)', [name]);
    }
  });
}
