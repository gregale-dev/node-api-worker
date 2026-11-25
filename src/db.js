// One small pool per process. Idle connections close after 10 seconds, so a
// managed database that suspends when idle can do so.
import pg from 'pg';

let pool;

export function getPool() {
  pool ??= new pg.Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.DATABASE_POOL_SIZE ?? 5),
    idleTimeoutMillis: 10_000,
  });
  return pool;
}

export async function closePool() {
  if (pool) {
    const p = pool;
    pool = undefined;
    await p.end();
  }
}
