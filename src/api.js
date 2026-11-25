// The public API. It stores jobs and asks the worker to run them.
import express from 'express';
import { pathToFileURL } from 'node:url';
import { getPool } from './db.js';
import * as jobs from './jobs.js';

// On Gregale, depends_on: [worker] also injects GREGALE_SERVICE_WORKER_URL.
const defaultWorkerUrl = process.env.WORKER_URL ?? process.env.GREGALE_SERVICE_WORKER_URL;

export function createApi({ workerUrl = defaultWorkerUrl, db = getPool } = {}) {
  const app = express();
  app.use(express.json({ limit: '100kb' }));

  // Wake the worker and return at once: the worker answers 202 and drains
  // the queue after it responds. A failed kick is harmless, because the job
  // is already stored and the sweep runs it later.
  const kickWorker = (path = '/drain') => {
    if (!workerUrl) return Promise.resolve();
    return fetch(new URL(path, workerUrl), { method: 'POST', signal: AbortSignal.timeout(5_000) })
      .then((res) => res.body?.cancel())
      .catch((err) => console.warn(`worker kick failed: ${err.message}`));
  };

  // Cheap and database-free, so health checks never wake the database.
  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.get('/', (_req, res) =>
    res.json({ service: 'node-api-worker', job_kinds: Object.keys(jobs.handlers).sort() }),
  );

  app.post('/jobs', async (req, res) => {
    const { kind, payload = {}, max_attempts: maxAttempts = 5 } = req.body ?? {};
    if (!Object.hasOwn(jobs.handlers, kind)) {
      return res.status(422).json({ error: `unknown job kind ${JSON.stringify(kind)}` });
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      return res.status(422).json({ error: 'max_attempts must be an integer from 1 to 20' });
    }
    const id = await jobs.enqueue(db(), kind, payload, maxAttempts);
    res.status(202).json({ id, status: 'queued' });
    kickWorker();
  });

  app.get('/jobs/:id', async (req, res) => {
    const id = Number(req.params.id);
    const job = Number.isSafeInteger(id) ? await jobs.get(db(), id) : null;
    if (!job) return res.status(404).json({ error: 'job not found' });
    res.json(job);
  });

  // Called by a Gregale cron. Gregale strips X-Faas-* headers that visitors
  // send, so the header proves the request came from your cron.
  app.post('/internal/jobs/sweep', async (req, res) => {
    if (req.get('x-faas-invocation-source') !== 'cron' && process.env.ALLOW_MANUAL_SWEEP !== '1') {
      return res.status(403).json({ error: 'only the cron may sweep' });
    }
    await kickWorker('/sweep');
    res.status(202).json({ status: 'sweeping' });
  });

  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3000);
  createApi().listen(port, '0.0.0.0', () => console.log(`api listening on ${port}`));
}
