// Queue, API and worker tests. Tests that need Postgres run when
// TEST_DATABASE_URL points at a database they may write to.
import { readFile } from 'node:fs/promises';
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createApi } from '../src/api.js';
import { createWorker } from '../src/worker.js';
import * as jobs from '../src/jobs.js';

const url = process.env.TEST_DATABASE_URL;

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () =>
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` }),
    );
  });
}

describe('without a database', () => {
  test('health check does not touch the database', async () => {
    const { server, base } = await listen(createApi({ db: () => assert.fail('no db') }));
    try {
      assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true });
    } finally {
      server.close();
    }
  });

  test('unknown kinds and visitor sweeps are refused', async () => {
    delete process.env.ALLOW_MANUAL_SWEEP;
    const { server, base } = await listen(createApi({ db: () => assert.fail('no db') }));
    try {
      const post = (path, body) =>
        fetch(`${base}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        });
      assert.equal((await post('/jobs', { kind: 'nope' })).status, 422);
      assert.equal((await post('/internal/jobs/sweep')).status, 403);
    } finally {
      server.close();
    }
  });
});

describe('with Postgres', { skip: !url && 'set TEST_DATABASE_URL to run' }, () => {
  let pool;
  before(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query(await readFile(new URL('../schema.sql', import.meta.url), 'utf8'));
  });
  beforeEach(() => pool.query('TRUNCATE jobs RESTART IDENTITY'));
  after(() => pool?.end());

  test('the API queues a job and the worker runs it', async () => {
    const worker = createWorker({ db: () => pool });
    const w = await listen(worker);
    const a = await listen(createApi({ db: () => pool, workerUrl: w.base }));
    try {
      const created = await fetch(`${a.base}/jobs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'checksum', payload: { text: 'hello' } }),
      });
      assert.equal(created.status, 202);
      const { id } = await created.json();
      let job;
      for (let i = 0; i < 50 && job?.status !== 'done'; i += 1) {
        await new Promise((r) => setTimeout(r, 20));
        job = await (await fetch(`${a.base}/jobs/${id}`)).json();
      }
      assert.equal(job.status, 'done');
      assert.equal(job.result.length, 5);
    } finally {
      await worker.idle();
      a.server.close();
      w.server.close();
    }
  });

  test('a failing job retries, then fails', async () => {
    const id = await jobs.enqueue(pool, 'fail', { message: 'boom' }, 2);
    assert.equal(await jobs.runOne(pool), true);
    assert.equal((await jobs.get(pool, id)).status, 'queued');
    await pool.query('UPDATE jobs SET run_after = now() WHERE id = $1', [id]);
    await jobs.runOne(pool);
    const job = await jobs.get(pool, id);
    assert.deepEqual([job.status, job.attempts, job.last_error], ['failed', 2, 'Error: boom']);
  });

  test('two workers never take the same job', async () => {
    await jobs.enqueue(pool, 'echo', {});
    await jobs.enqueue(pool, 'echo', {});
    const [a, b] = await Promise.all([pool.connect(), pool.connect()]);
    try {
      await a.query('BEGIN');
      await b.query('BEGIN');
      const first = await jobs.claim(a);
      const second = await jobs.claim(b);
      assert.notEqual(first.id, second.id);
      await a.query('COMMIT');
      await b.query('COMMIT');
    } finally {
      a.release();
      b.release();
    }
  });

  test('a sweep requeues an expired lease and runs it', async () => {
    const id = await jobs.enqueue(pool, 'echo', { n: 1 });
    await jobs.claim(pool);
    await pool.query("UPDATE jobs SET locked_until = now() - interval '1 second' WHERE id = $1", [id]);
    const worker = createWorker({ db: () => pool });
    const w = await listen(worker);
    try {
      assert.equal((await fetch(`${w.base}/sweep`, { method: 'POST' })).status, 202);
      await worker.idle();
      assert.equal((await jobs.get(pool, id)).status, 'done');
    } finally {
      w.server.close();
    }
  });
});
