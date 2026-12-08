# How it works

A step-by-step walk through what actually happens when you run things. This file grows each day as new pieces are added.

Terms are explained as they come up, and collected in the [Glossary](#glossary).

---

## Running it yourself

You need **Node.js 22+** and **Docker Desktop** (running, not paused).

```bash
npm install          # download the libraries the project uses
cp .env.example .env # create your local settings file
npm run db:up        # start Postgres in Docker (waits until it's ready)
npm run migrate      # create the tables
npm run dev          # start the API server on http://localhost:3000
```

In another terminal:

```bash
curl http://localhost:3000/health
# {"status":"ok","database":"ok"}
```

(`curl` is a command-line tool that sends a web request and prints the reply.)

Other commands:

| Command | What it does |
|---|---|
| `npm test` | Run all automated tests (needs Postgres running) |
| `npm run lint` | Check the code for likely mistakes and style problems |
| `npm run typecheck` | Check types without running anything |
| `npm run build` | Compile TypeScript into plain JavaScript in `dist/` |
| `npm run db:down` | Stop Postgres (your data is kept) |

---

## Flow 1: Starting the server (`npm run dev`)

1. **`server.ts` runs.** It loads `.env` into the environment.
2. **`loadConfig()`** reads `DATABASE_URL` and `PORT`. If either is missing or invalid, it stops immediately with a clear message.
3. **A connection pool is created.** No connection opens yet. Connections are opened lazily, on the first query.
4. **`buildApp()`** creates the Fastify app and registers the endpoints (today just `/health`).
5. **`app.listen()`** starts accepting requests on port 3000.
6. **On Ctrl+C** (the `SIGINT` signal): the server stops taking new requests, finishes the ones in progress, closes the pool, and exits. That's a *graceful shutdown*.

## Flow 2: A health check (`GET /health`)

1. A request arrives for `/health`.
2. The app runs the simplest possible query, `SELECT 1`, just to prove the database answers.
3. **If it works:** reply `200` with `{"status":"ok","database":"ok"}`.
4. **If it fails** (database down or unreachable): log the error, and reply `503 Service Unavailable` with `{"status":"error","database":"unreachable"}`.

Why bother? Systems that route traffic (load balancers, Kubernetes) call `/health` repeatedly and stop sending users to a server that answers 503.

## Flow 3: Running migrations (`npm run migrate`)

1. Read settings and open a pool.
2. **Take the advisory lock.** If another migration run is in progress, wait here.
3. Create `schema_migrations` if it doesn't exist.
4. List the `.sql` files in `migrations/`, sorted by name.
5. For each file **not** already listed in `schema_migrations`:
   - `BEGIN` a transaction
   - run the file's SQL
   - insert the file name into `schema_migrations`
   - `COMMIT` (save it all). If anything failed, `ROLLBACK` (undo it all) and stop with an error naming the file.
6. Release the lock, print what was applied, and close the pool.

Running it twice is safe: the second run finds every file already recorded and does nothing. In other words, the migration runner is **idempotent** (running it twice has the same effect as running it once).

---

## What the tests prove (Day 1)

| Test file | What it proves |
|---|---|
| `test/config.test.ts` | Settings are read correctly, defaults work, and bad values fail with clear messages. |
| `test/health.test.ts` | `/health` returns 200 with a working database and 503 with a broken one. |
| `test/migrate.test.ts` | Migrations: (1) apply in order; (2) only once on re-runs; (3) **two runs at the same moment don't double-apply** (the advisory lock works); (4) a broken migration is fully undone, and the error names the file. |

Each database test runs in its **own empty schema** (a private folder of tables), so tests can run in parallel without stepping on each other. See [decisions.md D5](decisions.md#d5-each-test-gets-its-own-database-schema).

### How CI runs them

On every push to GitHub, `.github/workflows/ci.yml`:
1. starts a fresh Linux machine with a Postgres 17 container next to it;
2. installs exactly the library versions recorded in `package-lock.json` (`npm ci`);
3. runs lint → type check → build → tests. If any step fails, the commit gets a ❌ on GitHub.

---

## Glossary

| Term | Plain meaning |
|---|---|
| **`BEGIN` / `COMMIT` / `ROLLBACK`** | Start a transaction / save all its changes / undo all its changes. |
| **Compile** | Translate TypeScript into plain JavaScript that Node can run. |
| **curl** | A command-line tool that sends a web request and shows the reply. |
| **Graceful shutdown** | Stopping cleanly: finish current work, accept no new work, then exit. |
| **Idempotent** | Doing it twice has the same effect as doing it once. |
| **Load balancer** | A component that spreads incoming requests across several servers. |
| **`npm ci`** | Installs the exact library versions locked in `package-lock.json`, so builds are repeatable. |
| **SIGINT** | The signal sent when you press Ctrl+C, meaning "please stop". |
| **Status code 200 / 503** | 200 = OK. 503 = "I'm running but can't do my job right now." |
| **Transaction** | A group of database changes that all happen or none happen. |
