# Architecture

**Architecture** = the big pieces of the system, what each one is responsible for, and how they talk to each other.

> 📅 **Day 1:** only the foundation exists: the API server with a health check, and the database setup. The worker parts are marked *(coming)* and fill in over Days 2–6.

Technical terms are in the [Glossary](#glossary).

---

## The big picture

```
                    ┌──────────────────────────┐
   your app ──────► │  API server (Fastify)    │   "the waiter"
   (HTTP calls)     │  POST /jobs   (Day 2)    │   takes orders, answers
                    │  GET  /jobs/:id (Day 2)  │   status questions
                    │  GET  /health  ✅        │
                    └────────────┬─────────────┘
                                 │ SQL
                                 ▼
                    ┌──────────────────────────┐
                    │  PostgreSQL              │   "the ticket rail"
                    │  jobs table   (Day 2)    │   every job is a row;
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

### 2. Configuration: `src/config.ts`
- Reads `DATABASE_URL`, `PORT` and `HOST` from environment variables (locally from `.env`).
- Refuses to start with a clear error if something is missing or invalid.

### 3. Database access: `src/db/`
- `pool.ts`: creates a **connection pool**, a small set of open database connections that get reused. Opening a fresh connection per query would be slow.
- `migrate.ts`: applies the SQL files in `migrations/` in order, each exactly once (see [decisions.md D4](decisions.md#d4-a-small-hand-written-migration-runner)).
- `migrate-cli.ts`: lets you run migrations from the terminal with `npm run migrate`.

### 4. Database: PostgreSQL in Docker
- Started with `npm run db:up` (defined in `docker-compose.yml`), on port 5433.
- Tables today: `schema_migrations` (which migrations have run). `jobs` arrives on Day 2.

### 5. Worker *(coming, Day 3)*
A separate program that loops: claim a job → run its handler → record the result.

### 6. Reaper *(coming, Day 4)*
A cleanup loop that frees jobs whose worker died.

---

## Folder layout

```
durable-job-queue/
├── src/                  the application code
│   ├── app.ts            builds the web API (endpoints)
│   ├── server.ts         starts the API server
│   ├── config.ts         reads settings from the environment
│   └── db/
│       ├── pool.ts       database connection pool
│       ├── migrate.ts    applies migrations
│       └── migrate-cli.ts  `npm run migrate`
├── migrations/           numbered SQL files that create tables (first one on Day 2)
├── test/                 automated tests
│   ├── helpers/          shared test setup (e.g. isolated database schema per test)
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
| **Connection pool** | A few reusable open database connections, so each query doesn't open a new one. |
| **Dependency injection** | Passing a component what it needs (like the database pool) instead of it creating it itself. This makes testing easy. |
| **Durable** | Survives crashes and restarts, because everything is saved to disk. |
| **Endpoint** | One specific API address, like `GET /health`. |
| **Health check** | An endpoint that answers "am I alive, and can I reach my dependencies?" |
| **Migration** | A numbered SQL file that creates or changes tables, applied once, in order. |
| **Worker** | A background program that takes jobs from the queue and runs them. |
