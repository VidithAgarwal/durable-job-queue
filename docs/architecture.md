# Architecture

**Architecture** = the big pieces of the system, what each one is responsible for, and how they talk to each other.

> 📅 **Day 2:** the API can accept jobs and report their status, and the `jobs` table exists. Nothing runs the jobs yet: the worker parts are marked *(coming)* and fill in over Days 3–6.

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
          │  (Day 3)   │  │  (Day 3)   │   │  (Day 3)   │   run the jobs
          └────────────┘  └────────────┘   └────────────┘
```

**The key idea:** the API and the workers **never talk to each other directly**. They only communicate through the database. That's what makes the system *durable*:
- If the API crashes, accepted jobs are already safely in Postgres.
- If a worker crashes, its job is still in Postgres, and another worker takes it over (Day 4).
- You can run any number of API servers and workers. They're all independent.

---

## Components

### 1. API server: `src/app.ts`, `src/server.ts`
- `app.ts` **builds** the web app: it defines the endpoints (URLs) and what each one does.
- `server.ts` **starts** it: reads settings, opens the database pool, listens on a port, and shuts down cleanly on Ctrl+C.
- They're split so **tests can build the app without starting a real server** (see `app.inject()` in the tests).
- The database pool is **passed into** `buildApp` rather than created inside it. This is called **dependency injection**: tests can hand in a test database, or a deliberately broken one to test the 503 error.

### 2. Jobs module: `src/jobs/`
Split in two so web code and database code don't mix (the **repository pattern**, [D13](decisions.md#d13-routes-and-sql-are-kept-apart-responses-list-exactly-what-goes-out)):
- `routes.ts`: the three job endpoints. Each declares a **JSON Schema** (a description of valid input), so Fastify rejects bad requests with `400` before our code runs ([D12](decisions.md#d12-strict-input-checking-with-json-schemas-unknown-fields-rejected)). Response schemas list exactly which fields go out.
- `repository.ts`: every SQL query for jobs (`insertJob`, `findJob`, `listJobs`), plus `toJob()`, which turns a database row (`max_attempts`, `Date` objects) into the API's shape (`maxAttempts`, ISO date text). The worker will reuse these from Day 3.

| Endpoint | Reply |
|---|---|
| `POST /jobs` `{ type, payload, maxAttempts? }` | `202` `{ id, status, statusUrl }` + `Location` header; `400` on bad input |
| `GET /jobs/:id` | `200` the job; `404` if none; `400` if the id isn't a UUID |
| `GET /jobs?status=dead&limit=50` | `200` `{ jobs: [...] }`, newest first; `400` on an unknown status or bad limit |

### 3. Configuration: `src/config.ts`
- Reads `DATABASE_URL`, `PORT` and `HOST` from environment variables (locally from `.env`).
- Refuses to start with a clear error if something is missing or invalid.

### 4. Database access: `src/db/`
- `pool.ts`: creates a **connection pool**, a small set of open database connections that get reused. Opening a fresh connection per query would be slow.
- `migrate.ts`: applies the SQL files in `migrations/` in order, each exactly once (see [decisions.md D4](decisions.md#d4-a-small-hand-written-migration-runner)).
- `migrate-cli.ts`: lets you run migrations from the terminal with `npm run migrate`.

### 5. Database: PostgreSQL in Docker
- Started with `npm run db:up` (defined in `docker-compose.yml`), on port 5433.
- Tables: `schema_migrations` (which migrations have run) and `jobs` (the queue itself: one row per job), created by `migrations/001_create_jobs.sql`.
- The `jobs` table protects itself with **CHECK constraints** (database-enforced rules, e.g. status must be one of four values) and a **UNIQUE** rule on the idempotency key ([D8](decisions.md#d8-job-status-is-a-text-column-with-a-check-rule-not-a-postgres-enum)).
- It has three **indexes** (lookup structures for fast searching), two of them **partial** (covering only queued or only running jobs) so the worker and reaper stay fast as history grows ([D10](decisions.md#d10-indexes-for-tomorrows-queries-are-created-today)).

### 6. Worker *(coming, Day 3)*
A separate program that loops: claim a job → run its handler → record the result.

### 7. Reaper *(coming, Day 4)*
A cleanup loop that frees jobs whose worker died.

---

## Folder layout

```
durable-job-queue/
├── src/                  the application code
│   ├── app.ts            builds the web API (endpoints)
│   ├── server.ts         starts the API server
│   ├── config.ts         reads settings from the environment
│   ├── jobs/
│   │   ├── routes.ts     job endpoints + their input/output schemas
│   │   └── repository.ts all SQL for jobs
│   └── db/
│       ├── pool.ts       database connection pool
│       ├── migrate.ts    applies migrations
│       └── migrate-cli.ts  `npm run migrate`
├── migrations/           numbered SQL files that create tables (001_create_jobs.sql)
├── test/                 automated tests
│   ├── helpers/          shared test setup (isolated schema per test, a ready-made app)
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
| **Health check** | An endpoint that answers "am I alive, and can I reach my dependencies?" |
| **Index** | A lookup structure, like a book's index, that makes finding rows fast. |
| **ISO 8601** | The standard text format for dates and times, e.g. `2026-12-09T07:01:36.198Z`. |
| **JSON Schema** | A standard way to describe what valid JSON looks like: fields, types, ranges. |
| **Migration** | A numbered SQL file that creates or changes tables, applied once, in order. |
| **Partial index** | An index that only includes rows matching a condition, so it stays small. |
| **Repository pattern** | Keeping all database code in one module, separate from the web code. |
| **UNIQUE constraint** | A database rule that no two rows may share a value in a column. |
| **Worker** | A background program that takes jobs from the queue and runs them. |
