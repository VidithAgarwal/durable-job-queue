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

Submit a job and look it up:

```bash
curl -i -X POST localhost:3000/jobs \
  -H 'content-type: application/json' \
  -d '{"type":"send-email","payload":{"to":"a@example.com"}}'
# HTTP/1.1 202 Accepted
# location: /jobs/3838645d-…
# {"id":"3838645d-…","status":"queued","statusUrl":"/jobs/3838645d-…"}

curl localhost:3000/jobs/3838645d-…           # the full job
curl 'localhost:3000/jobs?status=queued'      # newest queued jobs (up to 50)
```

(`-i` tells curl to also print the response's status line and headers. `-H` adds a request header; `content-type: application/json` tells the server the body is JSON. `-d` is the body.)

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

## Flow 4: Submitting a job (`POST /jobs`)

1. A request arrives with a JSON body, e.g. `{"type":"send-email","payload":{"to":"a@example.com"}}`.
2. **Fastify parses the body.** If it isn't valid JSON, it answers `400` straight away.
3. **Fastify checks the body against the route's JSON Schema** (the description of valid input in `src/jobs/routes.ts`): `type` present and well-formed, `payload` an object, `maxAttempts` (if given) a whole number from 1 to 25, and **no unknown fields**. Anything wrong → `400 Bad Request` with a message like `body must have required property 'type'`. Our handler never runs, and nothing is saved.
4. **The handler calls `insertJob()`** in `src/jobs/repository.ts`, which runs one `INSERT … RETURNING` query. `RETURNING` hands back the new row in the same trip to the database, so we learn the ID Postgres generated without a second query.
5. Postgres fills in the defaults: a random UUID, `status = 'queued'`, `attempts = 0`, `max_attempts = 3`, `run_at = now()`. Its CHECK rules make a last check on the values.
6. **The reply is `202 Accepted`** with `{ id, status: "queued", statusUrl }` and a `Location` header pointing to the same URL.

The job is now saved on disk. Even if the server crashed right after replying, the job would still be there. (Today nothing picks it up; workers arrive on Day 3.)

## Flow 5: Checking on a job (`GET /jobs/:id`)

1. **The schema checks the id looks like a UUID.** `GET /jobs/not-a-uuid` gets `400` here. Without this check, Postgres would throw an error and the caller would see a confusing `500`.
2. `findJob()` runs `SELECT … WHERE id = $1`. The `$1` is a **placeholder**: the id travels to Postgres separately from the SQL text, so it can never be run as SQL code (that attack is called *SQL injection*).
3. No row → `404 Not Found`. Otherwise `toJob()` renames the columns to camelCase (`max_attempts` → `maxAttempts`) and turns dates into ISO text (`2026-12-09T07:01:36.198Z`).
4. The **response schema** sends only the listed fields. Lease bookkeeping (`locked_by`, `lease_expires_at`) stays private.

## Flow 6: Listing jobs (`GET /jobs?status=dead&limit=20`)

1. The schema checks the **query string** (the `?status=…&limit=…` part of the URL): `status` must be one of `queued`, `running`, `succeeded`, `dead`, and `limit` must be 1–100. Query values always arrive as text, so Fastify converts `"20"` into the number `20`. If `limit` is missing, it fills in `50`.
2. `listJobs()` runs `SELECT … WHERE status = $1 ORDER BY created_at DESC, id DESC LIMIT $2`. Newest first; `id` breaks ties between jobs created at the same instant, so the order never changes between calls.
3. Postgres uses the `jobs_status_created_idx` index (status, then newest first), so it jumps straight to the right rows instead of reading the whole table.
4. Reply: `200` with `{ "jobs": [ … ] }`. No matches is an empty list, not an error.

---

## Flow 7: How a worker claims a job (`claimJob`)

Imagine jobs A (oldest), B and C are queued, and two workers ask for work at the same instant.

1. **Worker 1** runs the claim statement. Its inner `SELECT` finds A (oldest ready job of a type it handles) and **locks A's row**.
2. **Worker 2** runs the same statement a moment later. Its `SELECT` also looks at A first, sees A is locked and, because of `SKIP LOCKED`, **moves straight on to B** and locks it. No waiting.
3. Each worker's `UPDATE` (same statement) marks its job: `status = 'running'`, `locked_by = <worker id>`, `attempts + 1`, `lease_expires_at = now + 30 s`.
4. The statements finish and the locks are released. A and B are now `running`, so later claims won't even consider them. C is still waiting.

Rules baked into the query:
- Only `queued` jobs whose `run_at` has passed. (`run_at` in the future means "not yet"; Day 5 uses that for retry waits.)
- Only types this worker has a handler for, so you can run specialised workers (e.g. one for `send-email`, another for `resize-image`).
- Oldest first (`ORDER BY run_at, id`).

Finishing uses **guarded updates** ([D15](decisions.md#d15-every-state-change-checks-is-this-job-still-mine)): `completeJob` and `failJob` only change the row if it's still `running` and still `locked_by` this worker.

## What the tests prove (Day 1)

| Test file | What it proves |
|---|---|
| `test/config.test.ts` | Settings are read correctly, defaults work, and bad values fail with clear messages. |
| `test/health.test.ts` | `/health` returns 200 with a working database and 503 with a broken one. |
| `test/migrate.test.ts` | Migrations: (1) apply in order; (2) only once on re-runs; (3) **two runs at the same moment don't double-apply** (the advisory lock works); (4) a broken migration is fully undone, and the error names the file. |

## What the tests prove (Day 2)

| Test file | What it proves |
|---|---|
| `test/jobs-migration.test.ts` | The `jobs` table fills in the right defaults; the database itself rejects a bad status or `max_attempts`; two jobs can't share an idempotency key (but many can have none); the three indexes exist. |
| `test/jobs-api.test.ts` | `POST /jobs` returns 202, an id, `statusUrl` and `Location`, and saves the job. **Ten kinds of bad input** each get 400 and save nothing, including an unknown field like `maxAttempt`. `GET /jobs/:id` returns the job without lease fields, 404 for an unknown id, and 400 for a non-UUID. `GET /jobs` filters by status, sorts newest first, respects `limit`, returns `[]` when nothing matches, and rejects bad query values. |

The API tests use a helper (`test/helpers/app.ts`) that creates an isolated schema, runs the **real** migrations from `migrations/`, and builds the app on top. So the tests exercise the same table the app uses in real life.

To check that a test really tests something, we broke the code on purpose: switching Fastify back to silently dropping unknown fields made the two "unknown field" tests fail. That's called **mutation testing** (done by hand here).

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
| **202 / 400 / 404** | Accepted for later / your input is wrong / nothing at that address. |
| **`BEGIN` / `COMMIT` / `ROLLBACK`** | Start a transaction / save all its changes / undo all its changes. |
| **Compile** | Translate TypeScript into plain JavaScript that Node can run. |
| **curl** | A command-line tool that sends a web request and shows the reply. |
| **Fastify coercion** | Fastify converting text like `"20"` to the number `20`, needed because URL values are always text. |
| **Graceful shutdown** | Stopping cleanly: finish current work, accept no new work, then exit. |
| **Guarded update** | An `UPDATE` whose `WHERE` also checks the row is still in the state we expect. |
| **Idempotent** | Doing it twice has the same effect as doing it once. |
| **ISO 8601** | The standard text format for dates and times, e.g. `2026-12-09T07:01:36.198Z`. |
| **JSON Schema** | A standard way to describe what valid JSON looks like: fields, types, ranges. |
| **Lease** | A time-limited reservation of a job by one worker. |
| **Load balancer** | A component that spreads incoming requests across several servers. |
| **Mutation testing** | Breaking the code on purpose to check that the tests notice. |
| **`npm ci`** | Installs the exact library versions locked in `package-lock.json`, so builds are repeatable. |
| **Placeholder (`$1`)** | A slot in a SQL query filled with a value sent separately, which prevents SQL injection. |
| **Query string** | The part of a URL after `?`, e.g. `status=dead&limit=20`. |
| **Response schema** | The list of fields an endpoint sends back; anything else is dropped. |
| **`RETURNING`** | Makes an `INSERT` or `UPDATE` hand back the affected rows in the same query. |
| **Row lock** | A "this row is taken" marker Postgres holds until the transaction ends. |
| **SIGINT** | The signal sent when you press Ctrl+C, meaning "please stop". |
| **SKIP LOCKED** | Skip rows another transaction has locked, instead of waiting for them. |
| **SQL injection** | An attack where input is crafted to run as SQL code. |
| **Status code 200 / 503** | 200 = OK. 503 = "I'm running but can't do my job right now." |
| **Transaction** | A group of database changes that all happen or none happen. |
