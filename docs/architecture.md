# Architecture

**Architecture** = the big pieces of the system, what each one is responsible for, and how they talk to each other.

> ✅ **Complete (Day 7).** The API accepts jobs (safely repeatable with an `Idempotency-Key`), workers claim and run them, a crashed worker's job is rescued by another worker, failed jobs are retried with growing, random waits, and every failure is kept in an error history. A crash demo and a speed test are in `scripts/`.

Technical terms are in the [Glossary](#glossary).

---

## The big picture

```
                    ┌──────────────────────────┐
   your app ──────► │  API server (Fastify)    │   "the waiter"
   (HTTP calls)     │  POST /jobs       ✅     │   takes orders, answers
                    │  GET  /jobs/:id   ✅     │   status questions
                    │  GET  /jobs?status= ✅   │
                    │  GET  /health     ✅     │
                    └────────────┬─────────────┘
                                 │ SQL
                                 ▼
                    ┌──────────────────────────┐
                    │  PostgreSQL              │   "the ticket rail"
                    │  jobs table   ✅         │   every job is a row;
                    │  schema_migrations ✅    │   nothing is lost on a crash
                    └────────────▲─────────────┘
                                 │ SQL (claim, heartbeat, finish)
                 ┌───────────────┼────────────────┐
                 │               │                │
          ┌──────┴─────┐  ┌──────┴─────┐   ┌──────┴─────┐
          │  Worker 1  │  │  Worker 2  │   │  Worker N  │   "the cooks"
          │     ✅     │  │     ✅     │   │     ✅     │   run the jobs
          └────────────┘  └────────────┘   └────────────┘
```

**The key idea:** the API and the workers **never talk to each other directly**. They only communicate through the database. That's what makes the system *durable*:
- If the API crashes, accepted jobs are already safely in Postgres.
- If a worker crashes, its job is still in Postgres, and once its lease runs out another worker takes it over.
- You can run any number of API servers and workers. They're all independent.

---

## Components

### 1. API server: `src/app.ts`, `src/server.ts`
- `app.ts` **builds** the web app: it defines the endpoints (URLs) and what each one does.
- Unexpected errors get a plain `500`; the details go only to the server log ([D25](decisions.md#d25-unexpected-errors-get-a-plain-500-the-details-go-to-the-log)).
- `server.ts` **starts** it: reads settings, opens the database pool, listens on a port, and shuts down cleanly on Ctrl+C.
- They're split so **tests can build the app without starting a real server** (see `app.inject()` in the tests).
- The database pool is **passed into** `buildApp` rather than created inside it. This is called **dependency injection**: tests can hand in a test database, or a deliberately broken one to test the 503 error.

### 2. Jobs module: `src/jobs/`
Split in two so web code and database code don't mix (the **repository pattern**, [D13](decisions.md#d13-routes-and-sql-are-kept-apart-responses-list-exactly-what-goes-out)):
- `routes.ts`: the three job endpoints. Each declares a **JSON Schema** (a description of valid input), so Fastify rejects bad requests with `400` before our code runs ([D12](decisions.md#d12-strict-input-checking-with-json-schemas-unknown-fields-rejected)). Response schemas list exactly which fields go out.
- `backoff.ts`: the retry-wait math (exponential backoff with full jitter), as pure functions ([D22](decisions.md#d22-retries-wait-with-exponential-backoff-and-full-jitter)).
- `repository.ts`: every SQL query for jobs (`insertJob`, `findJob`, `listJobs`, `listJobErrors`) and the worker (`claimJob`, `completeJob`, `failJob`, `renewLease`, `reapExpiredLeases`), plus `toJob()`, which turns a database row (`max_attempts`, `Date` objects) into the API's shape (`maxAttempts`, ISO date text).

| Endpoint | Reply |
|---|---|
| `POST /jobs` `{ type, payload, maxAttempts? }`, optional `Idempotency-Key` header | `202` `{ id, status, statusUrl }` + `Location` header; a repeat with the same key gets the same job plus `Idempotent-Replayed: true`; `422` if the key was used for a different request; `400` on bad input ([D24](decisions.md#d24-idempotency-keys-the-databases-unique-rule-decides-on-conflict-answers)) |
| `GET /jobs/:id` | `200` the job, with its error history as `errors`; `404` if none; `400` if the id isn't a UUID |
| `GET /jobs?status=dead&limit=50` | `200` `{ jobs: [...] }`, newest first; `400` on an unknown status or bad limit |

### 3. Configuration: `src/config.ts`
- Reads `DATABASE_URL`, `PORT` and `HOST` from environment variables (locally from `.env`), and `LEASE_MS` for workers.
- Refuses to start with a clear error if something is missing or invalid.

### 4. Database access: `src/db/`
- `pool.ts`: creates a **connection pool**, a small set of open database connections that get reused. Opening a fresh connection per query would be slow.
- `migrate.ts`: applies the SQL files in `migrations/` in order, each exactly once (see [decisions.md D4](decisions.md#d4-a-small-hand-written-migration-runner)).
- `migrate-cli.ts`: lets you run migrations from the terminal with `npm run migrate`.

### 5. Database: PostgreSQL in Docker
- Started with `npm run db:up` (defined in `docker-compose.yml`), on port 5433.
- Tables: `schema_migrations` (which migrations have run), `jobs` (the queue itself: one row per job, from `001_create_jobs.sql`) and `job_errors` (one row per failed try, from `002_create_job_errors.sql`, [D23](decisions.md#d23-every-failed-try-is-kept-in-a-separate-job_errors-table)).
- The `jobs` table protects itself with **CHECK constraints** (database-enforced rules, e.g. status must be one of four values) and a **UNIQUE** rule on the idempotency key ([D8](decisions.md#d8-job-status-is-a-text-column-with-a-check-rule-not-a-postgres-enum)).
- It has three **indexes** (lookup structures for fast searching), two of them **partial** (covering only queued or only running jobs) so the worker and reaper stay fast as history grows ([D10](decisions.md#d10-indexes-for-tomorrows-queries-are-created-today)).

### 6. Worker: `src/worker/worker.ts`, `src/worker-cli.ts`
A separate program that loops: **claim** a job → run its **handler** (the function registered for that job type) → **record** the result. See [D16](decisions.md#d16-the-worker-one-job-at-a-time-more-workers-for-more-speed).
- `worker.ts`: the `Worker` class. `register(type, handler)`, `start()`, `stop()`, and `runOnce()` / `reapOnce()` (one step, used by tests).
- While a job runs, a **heartbeat** renews its lease every `leaseMs / 3` ([D18](decisions.md#d18-heartbeats-renew-the-lease-every-third-of-its-length)). `stop()` waits at most 30 s for the job in hand ([D20](decisions.md#d20-shutdown-waits-at-most-30-s-then-behaves-like-a-crash)).
- Claiming uses `FOR UPDATE SKIP LOCKED`, so many workers never take the same job and never wait on each other ([D14](decisions.md#d14-claiming-a-job-for-update-skip-locked-in-one-statement)).
- Finishing uses **guarded updates**: a worker can only record an outcome for a job it still holds ([D15](decisions.md#d15-every-state-change-checks-is-this-job-still-mine)).
- `worker-cli.ts`: `npm run worker` starts one worker with the demo handlers in `src/examples/handlers.ts` (`echo`, `sleep`, `fail`, and `send-receipt`, which shows how to be safe to run twice, [D26](decisions.md#d26-demo-handlers-show-how-to-be-safe-to-run-twice)). Start it in several terminals to run several workers.
- The worker and the API **share no memory**. Both just read and write the `jobs` table.

### 7. Reaper: inside every worker
A second loop in each worker. Every 5 s it runs `reapExpiredLeases`: `running` jobs whose lease has run out (their worker stopped heartbeating, so it probably crashed) go back to `queued`, or to `dead` on their last try, with `last_error = "lease expired: …"`. Several workers can reap at once without taking the same job, thanks to `FOR UPDATE SKIP LOCKED` ([D19](decisions.md#d19-the-reaper-runs-inside-every-worker-every-5-seconds)). The full story, step by step, is [Flow 9](how-it-works.md#flow-9-a-worker-crashes-mid-job-heartbeats-and-the-reaper).


### 8. Demos: `scripts/`
- `crash-demo.ts` starts 3 real worker processes, kills one with `kill -9` mid-job, and checks every job finishes with exactly one receipt each (Flow 12).
- `bench.ts` measures jobs per second for 1–16 workers and `POST /jobs` per second (Flow 13).
- Both work in a throwaway schema and delete it afterwards ([D27](decisions.md#d27-the-crash-demo-and-the-speed-test-run-in-a-throwaway-schema)).
---

## Folder layout

```
durable-job-queue/
├── src/                  the application code
│   ├── app.ts            builds the web API (endpoints)
│   ├── server.ts         starts the API server
│   ├── config.ts         reads settings from the environment
│   ├── worker-cli.ts     `npm run worker`: starts one worker
│   ├── jobs/
│   │   ├── routes.ts     job endpoints + their input/output schemas
│   │   ├── repository.ts all SQL for jobs (API and worker)
│   │   └── backoff.ts    how long to wait before a retry
│   ├── worker/
│   │   └── worker.ts     the Worker: claim → run handler → record
│   ├── examples/
│   │   └── handlers.ts   demo handlers: echo, sleep, fail, send-receipt
│   └── db/
│       ├── pool.ts       database connection pool
│       ├── migrate.ts    applies migrations
│       └── migrate-cli.ts  `npm run migrate`
├── migrations/           numbered SQL files that create tables (001 jobs, 002 job_errors, 003 demo_receipts)
├── scripts/
│   ├── crash-demo.ts     `npm run demo:crash`: kill a worker mid-job, watch the job survive
│   └── bench.ts          `npm run bench`: jobs per second with 1–16 workers
├── test/                 automated tests
│   ├── helpers/          shared test setup (isolated schema, a ready-made app, job helpers)
│   └── fixtures/         sample files used only by tests
├── docs/                 PRD, architecture (this file), decisions, how-it-works
├── docker-compose.yml    runs Postgres locally
├── .github/workflows/ci.yml  CI: runs lint, types, build and tests on GitHub
└── .env.example          which settings exist (copy to .env)
```

---

## Glossary

| Term | Plain meaning |
|---|---|
| **Architecture** | The big pieces of a system and how they connect. |
| **CHECK constraint** | A rule the database enforces on every write, e.g. "status must be one of these four." |
| **Connection pool** | A few reusable open database connections, so each query doesn't open a new one. |
| **Dependency injection** | Passing a component what it needs (like the database pool) instead of it creating it itself. This makes testing easy. |
| **Durable** | Survives crashes and restarts, because everything is saved to disk. |
| **Endpoint** | One specific API address, like `GET /health`. |
| **Guarded update** | An `UPDATE` whose `WHERE` also checks the row is still in the state we expect. |
| **Handler** | The function that does the real work for one job type. |
| **Health check** | An endpoint that answers "am I alive, and can I reach my dependencies?" |
| **Index** | A lookup structure, like a book's index, that makes finding rows fast. |
| **ISO 8601** | The standard text format for dates and times, e.g. `2026-12-09T07:01:36.198Z`. |
| **JSON Schema** | A standard way to describe what valid JSON looks like: fields, types, ranges. |
| **Migration** | A numbered SQL file that creates or changes tables, applied once, in order. |
| **Partial index** | An index that only includes rows matching a condition, so it stays small. |
| **Repository pattern** | Keeping all database code in one module, separate from the web code. |
| **SKIP LOCKED** | Skip rows another worker has locked, instead of waiting for them. |
| **UNIQUE constraint** | A database rule that no two rows may share a value in a column. |
| **Worker** | A background program that takes jobs from the queue and runs them. |
