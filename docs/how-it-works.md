# How it works

A step-by-step walk through what actually happens when you run things: the API, the workers, crashes, retries, repeats, the crash demo and the speed test.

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

Nothing runs that `send-email` job yet, because no worker has a handler for it. Start a worker in a third terminal and send it jobs it knows (the demo handlers are `echo`, `sleep`, `fail` and `send-receipt`):

```bash
npm run worker:dev   # starts one worker; run it in more terminals for more workers

curl -s -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -d '{"type":"echo","payload":{"hi":1}}'
curl -s -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -d '{"type":"fail","payload":{},"maxAttempts":2}'
```

The worker prints what happens:

```
job 2cad… (echo) succeeded on try 1
job 2b3c… (fail) failed on try 1/2, retrying in 0.6 s: demo failure on try 1 of 2
job 2b3c… (fail) failed on try 2/2, no tries left → dead: demo failure on try 2 of 2
```

Then `curl 'localhost:3000/jobs?status=dead'` shows the failed job with its `lastError`, and `GET /jobs/<id>` shows both errors. Press Ctrl+C in the worker's terminal: it finishes the job in hand, then exits.

Other commands:

| Command | What it does |
|---|---|
| `npm run worker` | Start one worker from the compiled code (after `npm run build`). `LEASE_MS=2000 npm run worker` uses a 2 s lease. |
| `npm run demo:crash` | The crash demo: 3 workers, one killed mid-job (Flow 12) |
| `npm run bench` | The speed test (Flow 13) |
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
4. **The handler calls `insertJob()`** in `src/jobs/repository.ts`, which runs one `INSERT … ON CONFLICT (idempotency_key) DO NOTHING RETURNING` query. (With an `Idempotency-Key` header, a repeat takes a different path: Flow 11.) `RETURNING` hands back the new row in the same trip to the database, so we learn the ID Postgres generated without a second query.
5. Postgres fills in the defaults: a random UUID, `status = 'queued'`, `attempts = 0`, `max_attempts = 3`, `run_at = now()`. Its CHECK rules make a last check on the values.
6. **The reply is `202 Accepted`** with `{ id, status: "queued", statusUrl }` and a `Location` header pointing to the same URL.

The job is now saved on disk. Even if the server crashed right after replying, the job would still be there. A worker picks it up next (Flows 7 and 8).

## Flow 5: Checking on a job (`GET /jobs/:id`)

1. **The schema checks the id looks like a UUID.** `GET /jobs/not-a-uuid` gets `400` here. Without this check, Postgres would throw an error and the caller would see a confusing `500`.
2. `findJob()` runs `SELECT … WHERE id = $1`. The `$1` is a **placeholder**: the id travels to Postgres separately from the SQL text, so it can never be run as SQL code (that attack is called *SQL injection*).
3. No row → `404 Not Found`. Otherwise `toJob()` renames the columns to camelCase (`max_attempts` → `maxAttempts`) and turns dates into ISO text (`2026-12-09T07:01:36.198Z`).
4. `listJobErrors()` fetches the job's **error history** from the `job_errors` table, oldest first, and it's returned as `errors` (an empty list if the job never failed). See Flow 10.
5. The **response schema** sends only the listed fields. Lease bookkeeping (`locked_by`, `lease_expires_at`) stays private.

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
- Only `queued` jobs whose `run_at` has passed. (`run_at` in the future means "not yet"; that's how retry waits work, Flow 10.)
- Only types this worker has a handler for, so you can run specialised workers (e.g. one for `send-email`, another for `resize-image`).
- Oldest first (`ORDER BY run_at, id`).

Finishing uses **guarded updates** ([D15](decisions.md#d15-every-state-change-checks-is-this-job-still-mine)): `completeJob` and `failJob` only change the row if it's still `running` and still `locked_by` this worker.

## Flow 8: A worker's life (`npm run worker`)

1. **Start.** `worker-cli.ts` reads settings, opens a connection pool, creates a `Worker`, registers handlers (`echo`, `sleep`, `fail`) and calls `start()`. The worker gets a name like `my-laptop:27539:edda59fe` (machine : process id : random), which it writes into `locked_by` on every job it claims.
2. **Loop.** Over and over:
   - **Claim** one job (Flow 7). If there's none, sleep 500 ms, then 1 s, 2 s, 4 s, 5 s, 5 s… (the wait doubles while the queue stays empty, capped at 5 s). As soon as a job turns up, go back to checking straight away.
   - **Run** the handler with the job's `payload` and a small *context*: `{ jobId, attempt, maxAttempts, signal }`. While it runs, a **heartbeat** renews the lease every 10 s (Flow 9).
   - **Record** the outcome with a guarded update:
     - handler returned a value → `succeeded`, the value saved as `result`, `completed_at` set;
     - handler threw an error, tries left → back to `queued`, error saved in `last_error` and in the history, and `run_at` set a random 0–1 s, 0–2 s, 0–4 s… into the future (Flow 10);
     - handler threw an error on the last try → `dead`, error saved, `completed_at` set.
   - In all three cases `locked_by` and `lease_expires_at` are cleared: the job is no longer anyone's.
3. **If the database has a hiccup**, the error is logged and the loop carries on after a short sleep. One bad moment doesn't kill the worker.
4. **Reap.** Every 5 s, on a separate timer, the worker also runs the reaper (Flow 9).
5. **Stop** (Ctrl+C or SIGTERM). `stop()` wakes the loop from any sleep, lets the current job finish and be recorded (for up to 30 s), then the pool closes and the process exits. If the job takes longer, the worker abandons it and exits with code 1; the job's lease runs out and another worker takes it over ([D20](decisions.md#d20-shutdown-waits-at-most-30-s-then-behaves-like-a-crash)).

```
          claim ok                handler returns
 queued ───────────► running ───────────────────────► succeeded
   ▲                    │
   │  handler throws,   │ handler throws on
   │  tries left        │ the last try
   └────────────────────┤
                        ▼
                       dead
```

Since Day 4, a worker that is killed mid-job no longer leaves its job stuck as `running`: see Flow 9.

## Flow 9: A worker crashes mid-job (heartbeats and the reaper)

The story, with the default timings (30 s lease, heartbeat every 10 s, reaper every 5 s):

| Time | What happens |
|---|---|
| 10:00:00 | Worker A claims job J. J's row: `running`, `locked_by = A`, `attempts = 1`, lease until **10:00:30**. |
| 10:00:10 | A's heartbeat renews the lease: now until **10:00:40**. |
| 10:00:20 | Renewed again: until **10:00:50**. |
| 10:00:25 | 💥 A's machine loses power. No error, no goodbye. J's row still says `running`, locked by A. |
| 10:00:30 – 10:00:50 | Nothing happens. Worker B's reaper checks every 5 s, but J's lease is still valid, so J still belongs to A. (A might just be slow.) |
| 10:00:50 | The lease runs out. |
| 10:00:5x | B's reaper finds J: `running`, lease in the past. It sets J back to `queued`, clears `locked_by`, and records `last_error = "lease expired: …"` (plus a history row naming A). The crashed try still counts, so `attempts` stays 1. |
| right after | B (or any worker) claims J as a normal queued job: `attempts = 2`. It runs and succeeds. |

If J had been on its **last** try, the reaper would have marked it `dead` instead, so a job that crashes every worker that touches it (a *poison pill*) can't loop forever.

**What if A wasn't dead, just frozen?** Say A was paused for 40 s and wakes up after B took over. A's next heartbeat (`renewLease`, a guarded update) finds `locked_by` is no longer A, so it changes nothing and returns `false`. A fires the handler's abort signal and gives up. Even if A's handler finishes anyway, `completeJob` is guarded too, so A's late result is never saved over B's work. The job ran twice, which is why handlers must be safe to run twice (*at-least-once delivery*, PRD §6.4).

```
          claim ok                handler returns
 queued ───────────► running ───────────────────────► succeeded
   ▲                  │  │
   │  handler throws  │  │ handler throws, or lease
   │  or lease runs   │  │ runs out, on the last try
   │  out, tries left │  │
   └──────────────────┘  ▼
                        dead
```

## Flow 10: A job fails and is retried (backoff, jitter, history)

Say a `send-email` job fails because the email service is down. Default settings: 3 tries, backoff base 1 s, cap 60 s.

| Time | What happens |
|---|---|
| 12:00:00.0 | Worker A claims the job: try 1. The handler throws `connect ECONNREFUSED`. |
| 12:00:00.1 | The worker picks a wait: random between 0 and **1 s** → say 0.7 s. `failJob` runs **one SQL statement** that sets the job to `queued`, sets `run_at = 12:00:00.8`, saves `last_error`, **and** adds history row #1 (try 1, the error, worker A). |
| until 12:00:00.8 | The job is `queued`, but no worker will claim it: claiming only takes jobs whose `run_at` has passed. |
| 12:00:01.0 | Worker B (or A) claims it: try 2. Fails again. Wait: random between 0 and **2 s** → 1.6 s. History row #2. |
| 12:00:02.7 | Try 3 (the last). Fails again. No tries left → `dead`, `completed_at` set, history row #3. |

Now `GET /jobs/<id>` shows `"status": "dead"` and `errors` with all three tries: when, which worker, and what went wrong. `GET /jobs?status=dead` lists it in the **dead pile** for a human to look at ([D23](decisions.md#d23-every-failed-try-is-kept-in-a-separate-job_errors-table)).

If the service had come back before try 3, the job would have succeeded: `last_error` is cleared, but the history keeps tries 1 and 2.

**Why random?** Imagine the email service was down for 10 seconds and 1,000 jobs failed during that time. Without the randomness, every job that failed at the same moment would retry at exactly the same moment, a crowd rushing the door (a *thundering herd*). With it, they arrive spread out ([D22](decisions.md#d22-retries-wait-with-exponential-backoff-and-full-jitter)).

You can watch it: with `npm run dev` and `npm run worker:dev` running, submit a job of type `fail` (a demo handler that always throws). The worker prints `failed on try 1/3, retrying in 0.9 s`, then try 2, then `no tries left → dead`.

## Flow 11: Sending the same request twice (`Idempotency-Key`)

Your shop's checkout sends `POST /jobs` with `Idempotency-Key: order-1234` to email a receipt. The network drops the reply, so the checkout doesn't know whether it worked, and sends the same request again.

1. **First request.** `INSERT … ON CONFLICT (idempotency_key) DO NOTHING` saves the job and returns it. Reply: `202`, job `J`.
2. **The repeat.** The same `INSERT` hits the `UNIQUE` rule on `idempotency_key`, and `ON CONFLICT DO NOTHING` makes it quietly do nothing: no row comes back.
3. **Find the original.** `insertJob` fetches the job with key `order-1234` and, in the same query, asks Postgres: same `type`? same `payload` (compared as JSONB, so key order doesn't matter)? same `maxAttempts` (a missing one counts as 3)? Yes.
4. **Reply:** `202` with job `J`'s id, its **current** status, and the header `Idempotent-Replayed: true`. Still one job, so one receipt email.

**If the two requests arrive at the same instant**, both `INSERT`s run at once. Postgres lets the first one claim the key and makes the second **wait** until the first commits; the second then sees the conflict and does nothing, and continues at step 3. A test sends 20 at once: 1 job, 20 × `202`, 19 marked as replays.

**If the key is reused for a different job** (say the checkout reused `order-1234` for another order), step 3 finds a mismatch, and the reply is `422`: "this key was already used for a different request". Nothing is saved. See [D24](decisions.md#d24-idempotency-keys-the-databases-unique-rule-decides-on-conflict-answers).

```bash
curl -i -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-1234' -d '{"type":"echo","payload":{"order":1234}}'
# run it again: same id, plus "idempotent-replayed: true"
# change the payload and run it again: 422
```

## Flow 12: The crash demo (`npm run demo:crash`)

1. **A throwaway schema.** The script creates a schema with a random name (e.g. `demo_a47da8f2`), runs the migrations in it, and builds a connection string with `options=-c search_path=demo_a47da8f2`, so every connection that uses it (including the worker processes) sees only the demo's tables. Your dev data is untouched.
2. **60 jobs** of type `send-receipt`, each with an email address and 300–700 ms of "other work".
3. **3 worker processes** (`src/worker-cli.ts`, the same program as `npm run worker`) with `LEASE_MS=2000`.
4. **After 2 s, `kill -9` worker A.** First the script asks the database which jobs A holds (`locked_by` contains A's process id), so it can name them.
5. **Watch.** A's job still says `running`. About 2 s later its lease runs out; within the next reaper pass (every 5 s), worker B or C puts it back in the queue, and someone runs it again.
6. **Check.** All 60 succeeded; the job A held finished on try 2 with `"receipt": "already sent on an earlier run"`; and `demo_receipts` has exactly 60 rows for 60 jobs.
7. **Clean up.** The other workers get `SIGTERM` and stop politely, and the schema is dropped.

**Why "already sent on an earlier run"?** `send-receipt` sends the email *first*, then does its other work. So when A was killed mid-job, the email for that job had usually already gone out. The second run tried to insert the same receipt, `ON CONFLICT (job_id) DO NOTHING` skipped it, and the customer got one email. That's at-least-once delivery made safe by an idempotent handler ([D26](decisions.md#d26-demo-handlers-show-how-to-be-safe-to-run-twice)).

## Flow 13: The speed test (`npm run bench`)

1. A throwaway schema, as in Flow 12.
2. **Processing**, for 1, 2, 4, 8 and 16 workers: insert 3,000 `noop` jobs (handler: `() => null`) in one SQL statement, open all connections, start the workers in this process, and time until all 3,000 have succeeded. Jobs per second = 3,000 ÷ seconds.
3. **Submitting:** start the real API on a free port, send 50 warm-up requests, then time 2,000 `POST /jobs` over HTTP, 16 at a time.
4. Print the machine, the Node and Postgres versions, and the numbers, then drop the schema.

The results and what they mean are in the README and [D28](decisions.md#d28-limits-and-how-to-scale-further).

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

## What the tests prove (Day 3)

| Test file | What it proves |
|---|---|
| `test/claim.test.ts` | Claiming takes the **oldest ready** job and marks it `running`, ours, `attempts = 1`, with a ~30 s lease. It ignores future `run_at`s and types the worker can't handle, and never hands out the same job twice. **SKIP LOCKED**: with another connection holding a lock on the oldest job, the claim returns the *next* job immediately instead of waiting. **Guarded updates**: once a job has been taken over by another worker, the old worker's `complete` or `fail` changes nothing. |
| `test/worker.test.ts` | A handler's return value is saved as the result (or `null` if it returns nothing). A failure with tries left goes back to `queued` with the error saved; the last failure makes the job `dead`; a flaky handler that fails twice then works ends up `succeeded` after 3 tries. An unsaveable result counts as a failure. The running loop picks up jobs added after it started, `stop()` waits for the job in hand, and the loop survives a database error. |
| `test/worker.test.ts` → **Concurrency** | **10 workers, 500 jobs, all running at once: every job runs exactly once**, all succeed on the first try, and the work is shared between workers. Each handler pauses for a random 0–2 ms so the workers really overlap. |

**Did the tests really check anything?** We broke the claim query on purpose (*mutation testing*):
- Removing `FOR UPDATE SKIP LOCKED` made the concurrency test fail every time: some jobs ran twice.
- Removing just `SKIP LOCKED` kept jobs exactly-once, but the SKIP LOCKED test hung, because workers waited behind the locked row.

See [D14](decisions.md#d14-claiming-a-job-for-update-skip-locked-in-one-statement) for what that teaches.

## What the tests prove (Day 4)

| Test file | What it proves |
|---|---|
| `test/lease.test.ts` | `renewLease` pushes the lease forward, but only for the worker that holds a running job. The reaper puts an expired job back in the queue (error recorded, crashed try counted, claimable again at once) or marks it `dead` on its last try. It leaves valid leases and non-running jobs alone, respects its per-pass limit, and after it takes a job back, the old worker can't save a result. **4 reapers at once over 40 expired jobs reap each exactly once.** |
| `test/worker-lease.test.ts` | **Heartbeats work:** a job that runs for more than 3 lease lengths isn't taken away, even with another worker reaping every 20 ms. **A lost lease** fires the handler's abort signal and the late result isn't saved. **The reaper timer** runs by itself and rescues a job left by a vanished worker. **Shutdown:** `stop()` returns `true` when the job finishes in time; with a handler that never ends, it gives up after `shutdownTimeoutMs`, fires the abort signal, stops heartbeating, and a fresh worker finishes the job. |
| `test/crash.test.ts` | **The PRD's Day 4 test:** a worker in a separate process is killed with SIGKILL mid-job; a healthy worker rescues it and finishes it (`attempts = 2`), and only after the dead worker's lease ran out ([D21](decisions.md#d21-the-crash-test-kills-a-real-process-with-sigkill)). |

**Mutation testing** again. Each of these deliberate bugs made at least one test fail:
- a heartbeat that never really renews → the slow-job test fails (the job is taken away mid-run);
- a reaper that ignores the lease time → the "leaves valid leases alone" test fails;
- a reaper without `FOR UPDATE SKIP LOCKED` → the 4-reapers test fails every time (jobs reaped twice);
- `stop()` with no time limit → the shutdown test hangs.

**Tried for real, too:** with `npm run worker`, Ctrl+C during a 2.5 s job let the job finish before exiting. That test found a bug (D20: repeated signals). The job the buggy version abandoned was then rescued by the next worker's reaper and succeeded on try 2.

Each database test runs in its **own empty schema** (a private folder of tables), so tests can run in parallel without stepping on each other. See [decisions.md D5](decisions.md#d5-each-test-gets-its-own-database-schema).

## What the tests prove (Day 5)

| Test file | What it proves |
|---|---|
| `test/backoff.test.ts` | **Unit tests** of the wait math (no database): limits of 1, 2, 4, 8, 16, 32, then 60 s and no further; custom base and cap work; a huge try number can't overflow; bad try numbers are rejected. With a fake random number the wait is exactly `random × limit`; with real randomness, 2,000 waits all fall inside the window and every quarter of it gets a fair share. |
| `test/retry.test.ts` | `failJob` pushes `run_at` into the future by the wait, and the job **can't be claimed** before then; it writes a history row in the same statement; on the last try it marks the job `dead` and still records the error; a stale worker changes nothing and adds no history. The reaper's history row names the worker that went silent. **The PRD's Day 5 tests:** a flaky handler fails twice and succeeds on try 3, with both failures in its history; an always-failing handler is `dead` after exactly 3 tries, with 3 history rows, and shows up in `GET /jobs?status=dead`. **Jitter:** 50 jobs failing at once get 50 different retry times spread across the window. `GET /jobs/:id` returns the history oldest first (`[]` if none). The database refuses history for a job that doesn't exist and deletes history along with its job. |

**Mutation testing.** Each deliberate bug made tests fail:
- the worker ignoring the backoff (retry wait always 0) → the jitter test fails;
- no randomness (always wait the full limit) → 3 tests fail;
- `failJob` not writing history → 5 tests fail;
- no 60 s cap → 3 unit tests fail.

**Tried for real:** a `fail` job submitted through the API failed on tries 1, 2 and 3 with waits of 0.9 s and 1.9 s, ended up `dead`, and `GET /jobs/:id` showed all three errors.

## What the tests prove (Day 6)

| Test file | What it proves |
|---|---|
| `test/idempotency.test.ts` | Without a key, two requests make two jobs (unchanged). With a key, a repeat returns the **same** job with `Idempotent-Replayed: true` and the same `Location`, and only one job exists; the key is shown on the job. Payload keys in a different order, or leaving out `maxAttempts` versus sending 3, still count as the same request. A repeat after the job finished reports its current status. Reusing a key with a different payload, type or `maxAttempts` gets `422`, saves nothing, and doesn't reveal the other job's id. Bad keys (empty, 256 characters, containing a space) get `400`; a 255-character key and common formats work. **The PRD's Day 6 test: 20 identical requests sent at the same moment create exactly 1 job**: all 20 get `202` with the same id, and 19 are marked as replays. **10 different requests racing for one key:** exactly one wins, the other 9 get `422`. |

**Mutation testing, and a test that had to be fixed.**
- **Naive "check if the key exists, then insert":** at first, the concurrency tests **still passed**, 3 runs out of 3. They weren't really racing. Only one database connection was open before the test; the first request used it and finished in about 2 ms, while the other 19 were still opening new connections (logging in to Postgres takes several ms). Now the test opens all 20 connections first. With that fix, the naive version fails every time: **19 of the 20 requests crash with a `500`** (the UNIQUE rule blocks their insert), while the real version passes. Lesson: a concurrency test must prove it can catch the bug it's meant to catch.
- **Never detecting a different request** (always "same request") → 9 tests fail.
- **Comparing payloads as text instead of JSONB** → 5 tests fail, because text comparison depends on key order and spacing.

**Tried for real:** with `npm run dev` and curl, the same key sent twice gave the same job id (the second marked `idempotent-replayed: true`), and a changed payload with that key got `422`.

## What the tests prove (Day 7)

| Test file | What it proves |
|---|---|
| `test/jobs-api.test.ts` → Error replies | An unexpected error (the table renamed away) gives a plain `500` with no table or error names in it; a caller's mistake (`400`) still says what to fix. |
| `test/demo-handlers.test.ts` | `send-receipt` sends one receipt; when the same job runs again, as after a crash, it reports "already sent on an earlier run" and sends no second receipt; a bad email fails the job without sending. `echo`, `sleep` and `fail` do what they say. |
| `test/config.test.ts` | `LEASE_MS` defaults to 30 s and rejects values that aren't whole numbers from 1,000 to 600,000. |

**Mutation testing:** removing the error handler leaks `relation "jobs" does not exist` and the test fails; removing `ON CONFLICT` from `send-receipt` makes the "runs again" test fail.

**The demos as tests:** `npm run demo:crash` passed on all 5 runs (every time: 60/60 succeeded, one job rescued on try 2, exactly 60 receipts). `npm run bench` gave numbers within 5% across 3 runs.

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
| **Concurrency** | Several things happening at the same time, e.g. many workers running together. |
| **curl** | A command-line tool that sends a web request and shows the reply. |
| **Fastify coercion** | Fastify converting text like `"20"` to the number `20`, needed because URL values are always text. |
| **Abort signal** | A standard JavaScript "please stop" flag passed to a handler; the handler should check it and give up. |
| **At-least-once delivery** | Every job runs at least once, and occasionally twice (e.g. after a false crash alarm). |
| **Backoff (exponential)** | Waiting longer after each failure; here the limit doubles each time, up to 60 s. |
| **Dead pile (dead-letter queue)** | Jobs that failed too many times, kept for a human to look at (`status = 'dead'`). |
| **Graceful shutdown** | Stopping cleanly: finish current work, accept no new work, then exit. |
| **Guarded update** | An `UPDATE` whose `WHERE` also checks the row is still in the state we expect. |
| **Handler** | The function that does the real work for one job type. |
| **History (error)** | Every failed try of a job, kept in the `job_errors` table. |
| **Heartbeat** | A regular "I'm still alive" signal; here, renewing a job's lease every 10 s. |
| **Idempotent** | Doing it twice has the same effect as doing it once. |
| **Idempotent handler** | A handler that's safe to run twice: the second run has no extra effect (e.g. no second email). |
| **Idempotency key** | A unique string sent with a request (e.g. `order-1234`) so repeating the request doesn't create a second job. |
| **Jitter (full)** | A random wait between 0 and the backoff limit, so retries don't bunch up. |
| **ISO 8601** | The standard text format for dates and times, e.g. `2026-12-09T07:01:36.198Z`. |
| **422 Unprocessable Entity** | "I understood your request but can't do it"; here, a reused key with a different request. |
| **JSON Schema** | A standard way to describe what valid JSON looks like: fields, types, ranges. |
| **Lease** | A time-limited reservation of a job by one worker. |
| **Load balancer** | A component that spreads incoming requests across several servers. |
| **Mutation testing** | Breaking the code on purpose to check that the tests notice. |
| **`npm ci`** | Installs the exact library versions locked in `package-lock.json`, so builds are repeatable. |
| **Placeholder (`$1`)** | A slot in a SQL query filled with a value sent separately, which prevents SQL injection. |
| **Polling** | Checking for new work again and again, like refreshing your inbox. |
| **Process id (pid)** | The number the operating system gives each running program. |
| **`ON CONFLICT DO NOTHING`** | Postgres: if an insert would break a UNIQUE rule, skip it quietly instead of raising an error. |
| **Query string** | The part of a URL after `?`, e.g. `status=dead&limit=20`. |
| **Reaper** | A cleanup loop in every worker that takes back jobs whose lease ran out (their worker died) and queues them again. |
| **Response schema** | The list of fields an endpoint sends back; anything else is dropped. |
| **`RETURNING`** | Makes an `INSERT` or `UPDATE` hand back the affected rows in the same query. |
| **Row lock** | A "this row is taken" marker Postgres holds until the transaction ends. |
| **Poison pill** | A job that crashes whatever runs it, every time. |
| **SIGINT** | The signal sent when you press Ctrl+C, meaning "please stop". |
| **SIGKILL** | Ends a program instantly; it can't be caught, so no cleanup runs. Like a power cut. |
| **SIGTERM** | The standard "please shut down" signal from deploy tools. |
| **SKIP LOCKED** | Skip rows another transaction has locked, instead of waiting for them. |
| **SQL injection** | An attack where input is crafted to run as SQL code. |
| **Status code 200 / 503** | 200 = OK. 503 = "I'm running but can't do my job right now." |
| **Thundering herd** | Many retries hitting a service at the same instant and knocking it over again. |
| **Throughput** | How much work gets done per second, here jobs per second. |
| **Transaction** | A group of database changes that all happen or none happen. |
