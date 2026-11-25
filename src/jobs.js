// A durable job queue in Postgres.
//
// Jobs are claimed with FOR UPDATE SKIP LOCKED, so any number of worker
// processes can drain the queue without taking the same job twice. A claimed
// job holds a lease; if the worker dies, the lease expires and a sweep puts
// the job back. Failed jobs retry with exponential backoff.
import { createHash } from 'node:crypto';

export const LEASE_SECONDS = 300;

// Example handlers. Replace them with your own work: sending email, calling
// an API, resizing an image. Keep each job well under the lease.
export const handlers = {
  echo: async (payload) => payload,
  checksum: async ({ text = '' }) => ({
    sha256: createHash('sha256').update(String(text)).digest('hex'),
    length: String(text).length,
  }),
  fail: async ({ message = 'this job always fails' }) => {
    throw new Error(message);
  },
};

export async function enqueue(db, kind, payload = {}, maxAttempts = 5) {
  if (!Object.hasOwn(handlers, kind)) throw new RangeError(`unknown job kind ${kind}`);
  const { rows } = await db.query(
    'INSERT INTO jobs (kind, payload, max_attempts) VALUES ($1, $2, $3) RETURNING id',
    [kind, payload, maxAttempts],
  );
  return Number(rows[0].id);
}

export async function get(db, id) {
  const { rows } = await db.query(
    `SELECT id, kind, status, attempts, max_attempts, result, last_error, created_at, updated_at
       FROM jobs WHERE id = $1`,
    [id],
  );
  return rows[0] ? { ...rows[0], id: Number(rows[0].id) } : null;
}

export async function claim(db) {
  const { rows } = await db.query(
    `UPDATE jobs
        SET status = 'running', attempts = attempts + 1,
            locked_until = now() + make_interval(secs => $1), updated_at = now()
      WHERE id = (
            SELECT id FROM jobs
             WHERE status = 'queued' AND run_after <= now()
             ORDER BY run_after, id
             FOR UPDATE SKIP LOCKED
             LIMIT 1)
      RETURNING id, kind, payload, attempts, max_attempts`,
    [LEASE_SECONDS],
  );
  return rows[0] ?? null;
}

export async function finish(db, job, result) {
  await db.query(
    `UPDATE jobs SET status = 'done', result = $1, locked_until = NULL,
            last_error = NULL, updated_at = now() WHERE id = $2`,
    [JSON.stringify(result ?? null), job.id],
  );
}

// Back off 10 s, 20 s, 40 s… up to an hour, then give up.
export async function retryOrFail(db, job, error) {
  const final = job.attempts >= job.max_attempts;
  await db.query(
    `UPDATE jobs
        SET status = $1, last_error = $2, locked_until = NULL, updated_at = now(),
            run_after = now() + make_interval(secs => least(3600, 5 * power(2, attempts)))
      WHERE id = $3`,
    [final ? 'failed' : 'queued', String(error).slice(0, 2000), job.id],
  );
}

// Return jobs whose lease ran out (the worker died) to the queue.
export async function requeueExpired(db) {
  const { rowCount } = await db.query(
    `UPDATE jobs
        SET status = CASE WHEN attempts >= max_attempts THEN 'failed' ELSE 'queued' END,
            last_error = coalesce(last_error, 'lease expired'),
            locked_until = NULL, updated_at = now()
      WHERE status = 'running' AND locked_until < now()`,
  );
  return rowCount;
}

// Claim and run one job. Returns false when nothing is ready.
export async function runOne(db) {
  const job = await claim(db);
  if (!job) return false;
  try {
    await finish(db, job, await handlers[job.kind](job.payload));
  } catch (err) {
    await retryOrFail(db, job, `${err?.name ?? 'Error'}: ${err?.message ?? err}`);
  }
  return true;
}

// Run ready jobs until the queue is empty or the time budget is spent.
export async function drain(db, budgetMs = 20_000) {
  const deadline = Date.now() + budgetMs;
  let done = 0;
  while (Date.now() < deadline && (await runOne(db))) done += 1;
  return done;
}
