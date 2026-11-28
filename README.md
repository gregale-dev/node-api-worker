# Node.js API + background worker that scale to zero

[![Deploy on Gregale](https://gregale.dev/deploy-badge.svg)](https://gregale.dev/deploy?repo=https://github.com/gregale-dev/node-api-worker)

An Express API and a separate worker, with a durable job queue in Postgres.
There's no Redis, and nothing runs while there's no work:

- **Durable:** `POST /jobs` stores a job in Postgres, so it survives a crash
  or a redeploy.
- **Runs right away:** after storing the job, the API calls the worker's
  private `POST /drain`, and the worker runs the queue.
- **Private worker:** the worker has no public URL. Only the API calls it.
- **Concurrency-safe:** jobs are claimed with `FOR UPDATE SKIP LOCKED`, so
  any number of worker processes can drain the queue without taking the same
  job twice.
- **Retries:** a failed job retries with exponential backoff, from 10 seconds
  up to an hour, then stops at `failed`.
- **Leases:** a claimed job holds a 5-minute lease. If the worker dies, a
  sweep puts the job back in the queue.
- **Idle means idle:** nothing polls the database. When no requests arrive,
  the API, the worker and the database all stop.

It's a plain Compose project, so it runs anywhere that runs Docker Compose.
`gregale deploy --project` deploys it to [Gregale](https://gregale.dev) as two
apps and a managed database that each stop when idle.

```text
client ──► api ──POST /drain──► worker
            │                     │
            └──────► Postgres ◄───┘
```

## Endpoints

The API (port 3000):

| Method | Path | What it does |
|---|---|---|
| `POST` | `/jobs` | Queue a job: `{"kind": "checksum", "payload": {"text": "hello"}}`. Returns `202` with its `id`. |
| `GET` | `/jobs/:id` | The job's `status` (`queued`, `running`, `done`, `failed`), `attempts`, `result` and `last_error`. |
| `POST` | `/internal/jobs/sweep` | Requeue expired leases and run ready jobs. Only a cron may call it. |
| `GET` | `/healthz` | Health check. Never touches the database. |

The worker (port 8080, private) serves `POST /drain`, `POST /sweep` and
`GET /healthz`. Both answer `202` at once and then work through the queue;
a call during a drain makes the worker look once more when it finishes.

## Run it locally

With Docker:

```sh
docker compose up --build
```

Without Docker, you need Node.js 22 or later and a Postgres database:

```sh
export DATABASE_URL=postgresql://postgres:dev@localhost:5432/postgres
npm install
npm run migrate
PORT=8080 npm run worker &
WORKER_URL=http://localhost:8080 npm run api
```

Queue a job and read it back:

```sh
curl -s -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -d '{"kind": "checksum", "payload": {"text": "hello"}}'
curl -s localhost:3000/jobs/1
```

Run the tests. The queue tests need a database they may empty, and are
skipped without one:

```sh
TEST_DATABASE_URL=$DATABASE_URL npm test
```

## Add your own job

Add a handler for a new kind in `src/jobs.js`:

```js
export const handlers = {
  // ...
  send_welcome_email: async ({ email }) => {
    await sendEmail({ to: email, template: 'welcome' });
    return { sent: true };
  },
};
```

Its return value is stored as the job's `result`. A thrown error retries the
job. Keep each job well under the 5-minute lease (`LEASE_SECONDS`), and make
it safe to run twice: a job whose worker dies mid-run runs again.

## Deploy to Gregale

```sh
gregale deploy --project
```

Gregale reads `compose.yaml` and deploys:

- **api** as an app with a public URL. `migrate` becomes its release command:
  it runs before each new API version takes traffic, and if it fails, the
  previous version keeps serving.
- **worker** as a private app. It has no public URL. `WORKER_URL` is
  rewritten to its private address, and `depends_on` lets the API call it.
- **db** as a managed PostgreSQL 17 database, bound to both apps as
  `DATABASE_URL`.

Run `gregale deploy --project --dry-run` first to see the plan. The API's URL
needs a Gregale API key; set `x-gregale-access: public` on the `api` service
to open it to everyone, who can then queue jobs.

Then add the sweep, which recovers jobs that a crash or redeploy interrupted:

```sh
gregale cron create --app node-api-worker-api --schedule "17 */6 * * *" --path /internal/jobs/sweep
```

Every six hours is enough, because jobs normally run as soon as they're
queued. Each sweep wakes the database, so a sweep every minute would keep it
running all month. The endpoint accepts only requests that carry
`X-Faas-Invocation-Source: cron`. Gregale removes that header from visitors'
requests, so only your cron can send it. Set `ALLOW_MANUAL_SWEEP=1` to call
the sweep yourself elsewhere.

Managed PostgreSQL and crons need the Hobby plan or higher, and a free
database slot on your plan. See
[Deploy an Express app](https://gregale.dev/docs/deploy-express),
[Multi-service apps](https://gregale.dev/docs/multi-service),
[Internal services](https://gregale.dev/docs/internal-services),
[Managed PostgreSQL](https://gregale.dev/docs/postgres) and
[Crons](https://gregale.dev/docs/crons).

## Deploy your own Compose project to production

This repo is a worked example of taking a `compose.yaml` to production
unchanged. Your own Compose project deploys the same way, with
`gregale deploy` in its folder:

| In `compose.yaml` | On Gregale |
|---|---|
| A service with `build:` or a stateless `image:` | Its own app |
| `ports:` | A public URL, on the container side of the first mapping |
| No `ports:`, called by another service | A private service that stops when idle and wakes when called |
| A `postgres` service | A managed PostgreSQL database named `<project>-<service>` |
| `depends_on` a step with `condition: service_completed_successfully` | That step runs as the release command, before each release goes live |
| `environment`, `env_file` | Listed under **Needs a value**; plain values are imported only with `x-gregale-env-import: true` |
| `volumes` | A warning: there are no persistent volumes, so keep data in the database or object storage |

The plan shows every service before anything is created, and names any key
it can't apply. The full mapping, and how Railway, Fly.io and Render handle
Compose files, is in
[How to deploy a Docker Compose app to production](https://gregale.dev/articles/deploy-docker-compose-app-to-production).

## Why the worker waits to be called

A worker that polls the queue, or holds a `LISTEN` connection, keeps itself
and the database awake all the time, and it runs, and costs, even when nobody
uses the app. Here, the API wakes the worker only when there's work, and the
sweep wakes it a few times a day. The worker stays running while it drains
the queue, then stops.

Long batch work belongs in a [job](https://gregale.dev/docs/jobs) instead.

## Using a coding agent

`AGENTS.md` tells Codex, Cursor, Claude Code and other agents how to deploy
and check this project with the `gregale` CLI. To let an agent manage your
Gregale account through MCP, see
[Use Gregale from coding agents](https://gregale.dev/docs/agents).

## License

MIT
