// The worker. It runs jobs when the API asks, then goes quiet.
//
// It has no public URL: only the API calls it. Nothing polls, so when the
// queue is empty the worker and the database both stop until the next call.
import express from 'express';
import { pathToFileURL } from 'node:url';
import { getPool } from './db.js';
import * as jobs from './jobs.js';

export function createWorker({ db = getPool, budgetMs = 20_000 } = {}) {
  const app = express();
  let running = null;
  let again = false;

  // One drain at a time; a call during a drain makes it look again once it
  // finishes, so a job queued at the last moment is not left behind.
  const startDrain = (sweep = false) => {
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        if (sweep) await jobs.requeueExpired(db());
        do {
          again = false;
          await jobs.drain(db(), budgetMs);
        } while (again);
      } catch (err) {
        console.error(`drain failed: ${err.message}`);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  app.get('/healthz', (_req, res) => res.json({ ok: true }));

  app.post('/drain', (_req, res) => {
    startDrain();
    res.status(202).json({ status: 'draining' });
  });

  app.post('/sweep', (_req, res) => {
    startDrain(true);
    res.status(202).json({ status: 'sweeping' });
  });

  app.idle = () => running ?? Promise.resolve();
  return app;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8080);
  createWorker().listen(port, '0.0.0.0', () => console.log(`worker listening on ${port}`));
}
