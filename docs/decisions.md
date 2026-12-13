# Decisions

Every important choice in this project, **why** we made it, and what we gave up. These are the "why did you…?" answers for an interview.

Each entry follows the same shape:
- **Decision:** what we chose
- **Why:** the reasons
- **Alternatives:** what else we could have done
- **Trade-off:** what we gave up

Technical terms are explained the first time they appear and collected in the [Glossary](#glossary) at the end.

---

## D1. PostgreSQL stores the queue (not Redis)

*Day 1 · from PRD §6.1*

**Decision:** All jobs live in a normal PostgreSQL table.

**Why:**
- **Durable by default.** Postgres writes data to disk before saying "saved", so a crash or restart loses nothing. That's the whole point of this project.
- **Transactions.** Postgres can group several changes so they all happen or none happen. A *transaction* is like a bank transfer: money leaves one account and arrives in the other, never just one half.
- **`SKIP LOCKED`.** Postgres has a built-in way for many workers to each grab a *different* job safely. This is the hardest part of a queue, and the database solves it for us (Day 3).
- **One less system.** Most apps already have a Postgres database. Adding Redis just for the queue means another thing to run, monitor and back up.

**Alternatives:** Redis (what BullMQ uses), Kafka, Amazon SQS.

**Trade-off:** Redis keeps data in memory, so it's faster. It has higher **peak throughput**, meaning more jobs per second at full load. A Postgres queue typically handles hundreds to a few thousand jobs per second on one machine, which is plenty for most apps and for this project. If we ever needed much more, see the scaling notes in the PRD (§10).

---

## D2. TypeScript on Node.js

*Day 1*

**Decision:** Write everything in TypeScript, run it on Node.js.

**Why:**
- **TypeScript is JavaScript plus types.** Types are labels like "this is a number" and "this is a string". The *type checker* (`tsc`) catches many mistakes before the code ever runs. For example, passing text where a number is expected.
- It's the owner's strongest language, so the code is easy to read and review.
- Node.js handles many simultaneous network and database calls well, which is exactly what a queue does all day.

**Alternatives:** Go (faster, great for concurrency, but newer to the owner), Python.

**Trade-off:** Node runs JavaScript on one main thread. Heavy number-crunching inside a job handler would block other work. Queue *coordination* is mostly waiting on the database, so this doesn't matter here.

---

## D3. Fastify for the web API

*Day 1 · from PRD §6.6*

**Decision:** Use Fastify as the web framework. A *framework* is a library that handles the plumbing of receiving HTTP requests and sending responses, so we only write the logic.

**Why:**
- **Built-in input validation.** We describe what a valid request looks like (a *schema*), and Fastify rejects anything else automatically. This arrives on Day 2.
- **Good TypeScript support.**
- **`app.inject()`** lets tests send fake requests directly into the app without starting a real server or using the network. That makes tests fast and simple.

**Alternatives:** Express (the most popular, but older, with no built-in validation), Hono.

**Trade-off:** It's slightly less common than Express, so there are fewer tutorials. That's not a real problem for a project this size.

---

## D4. A small, hand-written migration runner

*Day 1*

**Decision:** Write our own ~70-line migration runner instead of using a library.

**What's a migration?** A numbered SQL file that creates or changes tables, for example `001_create_jobs.sql`. Migrations are applied **in order** and **each only once**, so every machine (your laptop, CI, a server) ends up with exactly the same tables. Think of them as save points for the database's *shape*.

**How ours works:**
1. Make sure a `schema_migrations` table exists. It's our record of which files have been applied.
2. Read the `.sql` files from `migrations/` and sort them by name (`001_…`, `002_…`).
3. For each file not yet recorded, run it **inside a transaction** together with "record that it ran". If the SQL fails halfway, *everything* is undone (**rolled back**), so we never end up half-migrated.
4. Hold an **advisory lock** for the whole run. That's a named "only one at a time" lock that Postgres keeps for us. If two copies of the app start at the same moment, the second waits instead of both applying the same file, which would be a **race condition**.

**Why hand-written:** it's small, and it shows two ideas that matter for the queue itself: transactions and locks. A library would hide them.

**Alternatives:** node-pg-migrate, Knex, Prisma Migrate, Drizzle.

**Trade-off:** there are no "down" migrations (undoing a change) and no fancy tooling. To undo something, you write a new forward migration. Many teams work this way on purpose.

---

## D5. Each test gets its own database schema

*Day 1*

**Decision:** Every database test creates a fresh, empty **schema** and deletes it afterwards. A *schema* is a separate folder of tables inside the same database.

**Why:**
- **Tests can't interfere with each other**, even when several run at the same time (Vitest runs test files in parallel).
- **Tests can't touch your local data** in the main schema.
- It needs only one Postgres. There's no need for a separate test database.

**How:** the test helper creates `test_<random id>` and connects with `search_path` set to it. *search_path* tells Postgres which schema plain table names like `jobs` refer to.

**Alternatives:** one shared test database wiped between tests (slow, and can't run in parallel), or wrapping each test in a transaction and rolling it back (doesn't work once workers use their own connections, which ours will).

**Trade-off:** creating and dropping a schema per test adds a few milliseconds. Not noticeable.

---

## D6. Postgres runs in Docker; host port 5433

*Day 1*

**Decision:** Local Postgres runs from `docker-compose.yml` on port **5433**.

**Why:**
- **Docker** runs software in an isolated box called a *container*, with one command, identical on every machine. There's no need to install Postgres on your Mac.
- **Port 5433 instead of the usual 5432**, so it doesn't clash with any Postgres already installed on your machine. (A *port* is a numbered door on a computer that a program listens on.)
- CI uses the same Postgres version (17), so "works on my machine" also means "works in CI".

---

## D7. Settings come from environment variables

*Day 1*

**Decision:** The database address and port are read from **environment variables**: settings given to a program from outside its code. Locally they come from a `.env` file, which is **never committed**. `.env.example` shows what's needed.

**Why:** the same code runs on a laptop, in CI and on a server, with different settings and without editing code. Passwords never end up on GitHub.

**Detail:** the app **fails immediately with a clear message** if a setting is missing or invalid, for example a `PORT` of `"abc"`. That's better than starting and breaking confusingly later.

---

## D8. Job status is a text column with a CHECK rule (not a Postgres ENUM)

*Day 2*

**Decision:** `status` is a plain `TEXT` column with a **CHECK constraint**: a rule the database enforces on every insert and update. Ours says the value must be one of `queued`, `running`, `succeeded`, `dead`.

**Why:**
- The database itself refuses a bad status, even if a bug in our code tries to write `'paused'`. The test `rejects a status that is not one of the four allowed ones` proves it.
- Changing the list later is one small migration: drop the rule and add a new one.

**Alternatives:** a Postgres **ENUM type** (a custom type that only allows listed values), or a separate `statuses` lookup table.

**Trade-off:** an ENUM uses slightly less storage, and tools can show its values. But you can't easily *remove* a value from an ENUM, and adding one has had restrictions inside transactions. For a four-value list that may change, CHECK is simpler. The same goes for the other CHECK rules on the table: `type` must be 1–100 characters, `attempts` can't go below 0, and `max_attempts` must be between 1 and 25.

---

## D9. Job IDs are random UUIDs

*Day 2*

**Decision:** each job's `id` is a **UUID**, a 128-bit random ID like `3838645d-5e16-40be-9bf7-ddc6d232c77f`, generated by Postgres (`gen_random_uuid()`).

**Why:**
- **Can't be guessed or counted.** With numbers 1, 2, 3…, anyone could try `/jobs/41` to peek at someone else's job, or work out how many jobs you run per day. A random UUID reveals nothing.
- **Unique everywhere**, so IDs could be created by several servers without asking a central counter.

**Alternatives:** an auto-incrementing number (`BIGSERIAL`); **UUIDv7**, a newer UUID that starts with the creation time.

**Trade-off:** UUIDs are bigger (16 bytes vs 8) and, because they're random, new rows land all over the index instead of at the end. That makes inserts a bit slower at very large scale. UUIDv7 fixes that because new IDs are always "later"; Postgres 18 can generate them, but we're on 17. A good interview point, not a problem at our size.

---

## D10. Indexes for tomorrow's queries are created today

*Day 2 · from PRD §7*

**Decision:** the first migration creates three **indexes** (lookup structures that let Postgres find rows without reading the whole table). Two of them are **partial indexes**, which only include rows matching a condition:

| Index | Covers | Used by |
|---|---|---|
| `jobs_claimable_idx` | `run_at`, only rows with `status = 'queued'` | Workers asking "what's ready to run?" (Day 3) |
| `jobs_lease_idx` | `lease_expires_at`, only rows with `status = 'running'` | The reaper asking "whose lease ran out?" (Day 4) |
| `jobs_status_created_idx` | `status`, then `created_at` newest first | `GET /jobs?status=…` (today) |

**Why partial:** a busy queue has millions of finished (`succeeded`) jobs and only a few waiting ones. A partial index on just the waiting ones stays tiny, so the worker's most frequent question stays fast however much history piles up.

**Trade-off:** every index makes inserts and updates slightly slower, because the index must be updated too. Three is a reasonable number for the queries we know we'll run.

---

## D11. `POST /jobs` answers 202 Accepted with a status URL

*Day 2 · from PRD §5.1*

**Decision:** submitting a job returns **`202 Accepted`**, with `{ id, status, statusUrl }` in the body and the same URL in the **`Location` header** (the standard HTTP header meaning "the thing you created lives here").

**Why:**
- `202` is the honest code: "I've accepted your request, but the work isn't done yet." `201 Created` would also be defensible (a job record *was* created), but `202` tells the caller to come back and check.
- Returning `statusUrl` means callers don't have to build URLs themselves. They just follow the link, often by **polling** it (checking it every few seconds).

**Alternatives:** wait until the job finishes and return the result (that defeats the purpose of a queue); push the result to the caller via a webhook (out of scope, PRD §3).

---

## D12. Strict input checking with JSON Schemas, unknown fields rejected

*Day 2 · from PRD §6.6*

**Decision:** every route declares a **JSON Schema**: a description of what valid input looks like (which fields, which types, which ranges). Fastify checks each request against it **before our code runs** and answers `400 Bad Request` itself if something's wrong.

What we check:
- `POST /jobs` body: `type` is required, 1–100 characters, letters, digits and `. _ : -` only. `payload` is required and must be a JSON **object** (named fields, `{...}`). `maxAttempts` is optional, a whole number from 1 to 25.
- `GET /jobs/:id`: the id must look like a UUID.
- `GET /jobs`: `status` must be one of the four states; `limit` is 1–100 (default 50).

**Why:**
- **Handlers can trust their input.** No `if (typeof body.type !== 'string')` checks scattered through the code.
- **Bad input gets a clear 400, never a 500.** For example, `GET /jobs/not-a-uuid` would make Postgres throw "invalid input syntax for type uuid", which would surface as a confusing `500 Internal Server Error`. The schema catches it first.
- **Unknown fields are rejected, not ignored.** By default, Fastify's checker (a library called **Ajv**) quietly *deletes* fields it doesn't recognise. So a typo like `maxAttempt: 5` would vanish and the job would get the default of 3, with no warning. We turned that off (`removeAdditional: false` in `src/app.ts`), so the typo gets a 400 instead. A test proves it: switching the setting back makes two tests fail.
- **Why `payload` must be an object:** objects can gain new fields later without breaking handlers, and it rules out confusing payloads like a bare string or number. It also sidesteps a trap in the `pg` library: it turns a JavaScript *array* into a Postgres array, not JSON. We also call `JSON.stringify` ourselves before saving, to be safe either way.
- **The database rules (D8) still back this up.** Schemas protect the API; CHECK constraints protect the data from *any* code path, including future workers.

**Trade-off:** Fastify also **coerces** types by default (turns the text `"5"` into the number `5`). That's needed for query strings, where everything arrives as text, but it means a body with `"maxAttempts": "5"` is accepted too. That's harmless, so we kept the default.

---

## D13. Routes and SQL are kept apart; responses list exactly what goes out

*Day 2*

**Decision:**
- `src/jobs/routes.ts` handles HTTP (schemas, status codes). `src/jobs/repository.ts` holds **all** the SQL. This split is often called the **repository pattern**.
- Each route also has a **response schema**, which lists exactly which fields are sent back. Fields not listed are dropped.
- The database uses `snake_case` names (`max_attempts`). The API uses `camelCase` (`maxAttempts`), the norm in JSON. `toJob()` in the repository translates between them in one place.

**Why:**
- The worker (Day 3) will reuse the repository without touching any HTTP code.
- **Lease details stay internal.** `locked_by` and `lease_expires_at` are worker bookkeeping. Thanks to the response schema they can't leak into the API by accident, even if someone later selects `*`.
- **No SQL injection.** Every query uses placeholders (`$1`, `$2`). The values travel separately from the SQL text, so input like `'; DROP TABLE jobs; --` is treated as plain text, never as SQL code.

**Done on Day 6:** the `Idempotency-Key` header ([D24](#d24-idempotency-keys-the-databases-unique-rule-decides-on-conflict-answers)). Listing has a `limit` but no "next page" link yet; that would be **keyset pagination** (asking for "the 50 jobs older than the last one I saw"), and it's future work.

---

## D14. Claiming a job: `FOR UPDATE SKIP LOCKED`, in one statement

*Day 3 · from PRD §5.3*

**The problem:** ten workers all ask "what's the next job?" at the same moment. Without care, two of them get the same answer and the job runs twice. That's a **race condition**: the result depends on who wins a race.

**Decision:** one SQL statement both finds the next job and marks it as ours (`claimJob` in `src/jobs/repository.ts`):

```sql
WITH next AS (                         -- step 1: pick a candidate
  SELECT id FROM jobs
  WHERE status = 'queued' AND run_at <= now() AND type = ANY($2)
  ORDER BY run_at, id                  -- oldest first
  LIMIT 1
  FOR UPDATE SKIP LOCKED               -- lock it; skip rows someone else has locked
)
UPDATE jobs SET status = 'running', locked_by = $1,     -- step 2: make it ours
  attempts = attempts + 1, lease_expires_at = now() + …
FROM next WHERE jobs.id = next.id
RETURNING …
```

- **`FOR UPDATE`** puts a **row lock** on the chosen job: a "this row is taken" marker that Postgres holds until our statement finishes. Nobody else can change or lock that row meanwhile.
- **`SKIP LOCKED`** tells other workers: "if a row is locked, don't wait for it; just pick the next unlocked one."
- **`WITH next AS (…)`** is a **CTE** (*Common Table Expression*): a named sub-query, used here to keep "pick" and "update" readable as two steps inside one statement.

**Why each part matters (we tested this by breaking it on purpose):**

| What we removed | What happened |
|---|---|
| Nothing (the real code) | 10 workers × 500 jobs: every job ran exactly once. |
| All of `FOR UPDATE SKIP LOCKED` | **Jobs ran twice.** Two workers read the same id, and both updates went through. The concurrency test failed every time. |
| Only `SKIP LOCKED` | Still exactly once, but workers **wait in line** behind a locked row instead of taking the next one. The "skips a locked row" test hung until it timed out. |

So `FOR UPDATE` gives **correctness** (no double claims), and `SKIP LOCKED` gives **speed** (no waiting).

**Why "in one statement":** a single statement is **atomic**: it happens completely or not at all. There's no gap between "I picked job 7" and "job 7 is mine" for another worker to slip into.

**Ordering:** `ORDER BY run_at, id` means roughly first-in, first-out. It's not strict: a job whose row is locked for a moment gets skipped, so a newer job can start first. Queues almost never promise strict order once there are several workers.

**Alternatives:**
- *Optimistic claim:* `UPDATE … WHERE id = $1 AND status = 'queued'`, and if 0 rows changed, try another. That works, but under load most workers keep losing and retrying.
- *Advisory locks* (D4) keyed by job: fiddlier, and easy to leak.
- *Redis* (e.g. BullMQ's atomic list moves): very fast, but not our design (D1).

**Trade-off:** each claim is one database round trip for one job. At high volume you'd claim a **batch** (`LIMIT 10`) per trip. That's in the PRD's scaling notes.

---

## D15. Every state change checks "is this job still mine?"

*Day 3 · from PRD §5.2*

**Decision:** when a worker finishes a job, its `UPDATE` includes `WHERE id = $1 AND status = 'running' AND locked_by = $2` (the worker's own id). If the job isn't running, or isn't ours any more, **nothing changes**, and the worker logs that its result was not saved.

**Why:** from Day 4, a worker that's too slow can lose its **lease** (its time-limited reservation of the job), and another worker takes over. If the slow worker then finishes and writes "succeeded", it could overwrite the new worker's progress. The extra conditions stop that.

This is called a **guarded update**, a form of **optimistic concurrency control**: don't lock in advance; instead, check at write time that things are still as you left them, and back off if not. A test fakes a takeover (it changes `locked_by` to another worker) and checks that the late `complete` and `fail` calls change nothing.

**Trade-off:** the slow worker's work is thrown away even if it was fine. That's the price of at-least-once delivery (PRD §6.4): the new worker runs the job again, so handlers must be safe to run twice.

---

## D16. The worker: one job at a time, more workers for more speed

*Day 3 · from PRD §5.3*

**Decision:** `Worker` (`src/worker/worker.ts`) runs a simple loop: claim one job → run its **handler** (the function registered for that job type) → record the outcome → repeat. Each worker holds **one job at a time**. To go faster, start more workers, in the same process or on other machines.

**Details and why:**
- **Handler registry.** `worker.register('send-email', fn)` stores handlers in a `Map` (a lookup table from type to function). Registering the same type twice is an error, so there's never doubt about which one runs. The worker only claims types it has handlers for (D14).
- **Handlers return or throw.** Whatever a handler returns is saved as the job's `result`. If it throws an error, that try counts as failed. A result that can't be saved as JSON (e.g. a circular object) also counts as a failed try, rather than crashing later and leaving the job stuck.
- **Polling with idle backoff.** When there's no work, the worker sleeps 500 ms and checks again, doubling the wait each time the queue is still empty, up to 5 s. As soon as it finds a job, it goes back to checking immediately. *Polling* (checking again and again) is simple and robust (PRD §6.3); the doubling stops an empty queue being asked "anything yet?" thousands of times a minute.
- **The loop never dies on an error.** If the database is briefly unreachable, the worker logs the error, waits, and tries again. A test renames the `jobs` table away and back to prove it.
- **`stop()` finishes the job in hand.** It stops taking new jobs, waits for the current handler to finish and its outcome to be saved, then returns. `npm run worker` calls it on Ctrl+C. Day 4 added a time limit ([D20](#d20-shutdown-waits-at-most-30-s-then-behaves-like-a-crash)).

**Alternatives:**
- *Several jobs at once per worker* (a **concurrency** setting, like BullMQ's). That's more throughput per process, but more to get right (tracking several leases). Running more workers gives the same effect for now.
- *Instant wake-up* with Postgres `LISTEN/NOTIFY` instead of polling: future work (PRD §6.3).

**Trade-off:** a new job can wait up to 5 s if every worker has been idle a long time. Fine for background work; a lower cap or `LISTEN/NOTIFY` fixes it if needed.

---

## D17. Day 3 failure rule: retry straight away, then `dead`

*Day 3 · replaced on Day 5 by [D22](#d22-retries-wait-with-exponential-backoff-and-full-jitter)*

**Decision:** when a handler fails, `failJob` saves the error message (`last_error`, cut to 2,000 characters so one huge error can't bloat the table). Then:
- if the job has tries left (`attempts < max_attempts`), it goes back to `queued` and can run again **immediately**;
- if that was the last try, it goes to `dead`, and `completed_at` is set (the job is finished, just unsuccessfully).

Both outcomes are decided inside the single `UPDATE` with a SQL `CASE` (an if/else inside a query), so there's no gap between reading the counts and writing the status.

**Why this for now:** it completes the job's life cycle (PRD §5.2) so tests can cover success, failure and `dead` today.

**What changes on Day 5:** retrying instantly is exactly the "hammering a service that's down" problem from PRD §5.5. Day 5 sets `run_at` into the future with **exponential backoff and jitter** (growing, randomised waits) and keeps a history of every error, not just the last one.

---

## D18. Heartbeats: renew the lease every third of its length

*Day 4 · from PRD §5.3 and §6.2*

**Decision:** while a handler runs, the worker renews the job's **lease** (its time-limited reservation) every `leaseMs / 3`. With the default 30 s lease, that's a renewal about every 10 s. `renewLease` is a **guarded update** (D15): it only pushes `lease_expires_at` forward if the job is still `running` and still `locked_by` this worker.

**Why:**
- **Crashes can only be detected by silence.** A program that crashes can't announce "I crashed." So a healthy worker keeps saying "still alive" (a **heartbeat**), and silence means it's gone.
- **Why a third.** If one renewal is slow or fails (say the database blips for a few seconds), two more chances remain before the lease runs out. Renewing more often adds database writes for little gain.
- **One renewal at a time.** Each renewal is scheduled only after the previous one finishes (a chain of `setTimeout`s, not a `setInterval`), so slow renewals never pile up.
- **Lost lease → stop.** If a renewal returns `false`, someone else has taken the job (maybe this process was frozen longer than the lease). The worker fires the handler's **abort signal** (`context.signal`, a standard JavaScript "please stop" flag) and logs it. Its result won't be saved anyway, because `completeJob` is guarded too.
- **A failed renewal is not fatal.** It's logged and retried on schedule; the lease may still be valid.

**Alternatives:**
- *No leases: hold a database lock or transaction open for the whole job.* A crash releases it automatically, but a 10-minute job would hold a connection and a transaction for 10 minutes. With many workers that exhausts the pool and blocks database cleanup (vacuum). Leases need no open connection between heartbeats.
- *A fixed, very long lease (say 1 hour) and no heartbeats.* Simpler, but a crashed worker's job waits up to an hour to be rescued.

**Trade-off:** a crashed worker's job sits idle for up to one lease length (30 s by default) before it's rescued. A shorter lease means faster rescue but more heartbeat writes, and more risk that a long pause (e.g. heavy garbage collection) costs a healthy worker its job.

**JavaScript limitation:** the abort signal is a request, not a command. JavaScript can't force a running function to stop, so a handler must check `signal.aborted` or pass the signal on (e.g. to `fetch`). A handler that ignores it keeps running, but its result is thrown away.

---

## D19. The reaper runs inside every worker, every 5 seconds

*Day 4 · from PRD §5.4*

**Decision:** each worker runs a second loop alongside its job loop: every `reapIntervalMs` (default 5 s) it calls `reapExpiredLeases`. That one SQL statement finds `running` jobs whose `lease_expires_at` has passed, and puts each back to `queued` with `last_error = "lease expired: …"`, or to `dead` if that was its last try.

**Why:**
- **No extra program to run or monitor.** As long as any worker is alive, crashed jobs are rescued. A separate reaper process would itself need watching (what rescues the rescuer?).
- **Its own loop, not part of the job loop.** A worker busy with a 10-minute job still reaps on time.
- **Several reapers at once are safe.** Like claiming (D14), the statement uses `FOR UPDATE SKIP LOCKED`, so simultaneous reapers split the expired jobs instead of grabbing the same one. A test runs 4 reapers over 40 expired jobs: each job is reaped exactly once. Removing the lock made that test fail every time (two reapers took the same job).
- **A crash counts as a failed try.** The try was already counted when the job was claimed. Without this, a job that crashes its worker every time (a **poison pill**, e.g. one that runs out of memory) would be retried forever, taking workers down one after another.
- **At most 100 jobs per pass,** so one pass stays short even after a big outage; the next pass takes the rest. The partial index `jobs_lease_idx` (D10) makes finding them fast.

**Alternatives:**
- *Reap in the claim query* ("claim a queued job, or a running job with an expired lease"). One query fewer, but it mixes two ideas, and expired jobs would only be rescued by workers that handle their type.
- *A separate cron job or process.* Common in bigger systems; more moving parts here.

**Trade-off:** every worker queries for expired leases every 5 s, even when there are none. With the partial index that's very cheap, but with hundreds of workers you'd reap less often or elect one reaper.

---

## D20. Shutdown waits at most 30 s, then behaves like a crash

*Day 4 · from PRD §5.3*

**Decision:** `stop()` stops taking new jobs and waits for the job in hand, but only for `shutdownTimeoutMs` (default 30 s). If the job isn't done by then, the worker gives up on it: it fires the handler's abort signal, **stops the heartbeat**, and `stop()` resolves `false`. `npm run worker` then exits with code 1. With no more heartbeats, the lease runs out and the reaper hands the job to another worker.

**Why:**
- **Shutdown must be bounded.** Deploy systems (Kubernetes, ECS) send **SIGTERM** ("please stop"), wait a grace period (often 30 s), then send **SIGKILL** (forced, uncatchable). Stopping on our own terms is better than being killed mid-write.
- **One recovery path.** A timed-out shutdown leaves the job exactly like a crash would, so the well-tested crash path handles it. There's no separate "hand the job back" code to get wrong.

**Alternative:** *hand the job back straight away* (set it to `queued` on timeout). It would be rescued sooner, but the handler may still be running in this process and writing things, so another worker could start the same job while the first copy is still going. Waiting for the lease to run out shrinks that overlap.

**Trade-off:** a job abandoned at shutdown waits up to one lease (30 s) before another worker picks it up.

**Repeated signals are ignored** (found while testing for real): one Ctrl+C in a terminal reaches every process in the chain (npm, tsx, node), and npm and tsx also pass it on. So the worker often receives the same SIGINT two or three times. An earlier version treated a second SIGINT as "quit now" and abandoned the job it had promised to finish. Now only the first signal counts, and the 30 s limit is the safety net. (In Node, a signal with no listener kills the process at once, so the listener must stay attached, not be removed after the first signal.)

---

## D21. The crash test kills a real process with SIGKILL

*Day 4 · PRD §8 "done" test*

**Decision:** `test/crash.test.ts` starts a worker in a **separate operating-system process** (`test/fixtures/crash-worker.ts`), waits until it reports it is mid-job, kills it with `SIGKILL`, and then starts a healthy worker in the test. It checks the healthy worker rescues and finishes the job: `succeeded`, `attempts = 2`, the reaper logged the rescue, and the job finished only **after** the dead worker's lease ran out.

**Why a real process and SIGKILL:** SIGKILL can't be caught: no `finally` blocks run, no "goodbye" reaches the database. That's what a power cut, an out-of-memory kill or a pulled cable looks like. Faking a crash inside the test process (e.g. stopping a worker's timers) would only test our idea of a crash.

**How it shares the database:** each test has its own schema (D5). The test passes the schema name to the child process in an environment variable, so both use the same `jobs` table.

**Trade-off:** starting a second Node process makes this test slower (about 1 s) than the others. Short timings (a 600 ms lease, reaping every 50 ms) keep it quick.

---

## D22. Retries wait with exponential backoff and full jitter

*Day 5 · from PRD §5.5 and §6.5 · replaces D17's "retry straight away"*

**Decision:** when a handler fails and tries are left, `failJob` sets `run_at` to **now + a random wait**. Workers only claim jobs whose `run_at` has passed (D14), so nothing else is needed to make the job wait. The wait comes from `retryDelayMs` in `src/jobs/backoff.ts`:

> wait = random number from 0 up to **min(60 s, 1 s × 2^(try − 1))**

| After try | Upper limit | Actual wait |
|---|---|---|
| 1 | 1 s | random, 0–1 s |
| 2 | 2 s | random, 0–2 s |
| 3 | 4 s | random, 0–4 s |
| 7 and later | 60 s (the cap) | random, 0–60 s |

**Why:**
- **Exponential backoff** (the limit doubles each time): if the failure is caused by something outside the job, like a service being down, retrying instantly just hammers it. Waiting longer and longer gives it room to recover, while a brief blip is still retried quickly.
- **The cap** stops waits from growing absurdly (try 20 would otherwise wait 6 days).
- **Full jitter** (a random wait anywhere from 0 to the limit): if 1,000 jobs failed in the same second and all waited exactly 4 s, they'd all retry in the same instant and knock the service over again. That's the **thundering herd**. Random waits spread them out. A test fails 50 jobs at once and checks they get 50 different retry times spread over the whole window.
- **The worker computes the wait, the database stores it.** The random math lives in one small pure function (no database, no clock), which is easy to unit-test with a fake random number. The worker passes the result to `failJob`, which writes `run_at` in the same single statement as the status change.
- **Settings per worker:** `new Worker({ backoff: { baseMs, capMs } })`. Tests use small values (or 0) to run fast.

**Alternatives:**
- *Plain exponential, no jitter* (exactly 1 s, 2 s, 4 s…): predictable, but causes the thundering herd. A deliberate-bug test confirmed that removing the randomness makes the spread test fail.
- *"Equal jitter"* (half the limit fixed, plus a random half): guarantees some minimum wait, but spreads retries less. The well-known AWS analysis ("Exponential Backoff And Jitter", 2015) found full jitter does the least total work.
- *"Decorrelated jitter"* (each wait based on the previous wait): similar results, but needs the last wait stored. Full jitter needs only the try number, which we already have.
- *Fixed delay* (always 5 s): simple, but too slow for blips and too fast for outages.

**Trade-offs:**
- With full jitter, a retry can come almost immediately (the random number can be near 0), even late in the sequence. Only the *upper limit* grows. On average the waits still grow.
- Every failure is retried the same way. Some errors will never succeed on a retry (e.g. "invalid email address"). Real systems let a handler say "don't retry this", which is future work.

**The reaper doesn't add backoff.** A job taken back from a crashed worker has already sat idle for a whole lease (30 s), longer than the first five backoff limits. So it's queued to run straight away.

---

## D23. Every failed try is kept in a separate `job_errors` table

*Day 5 · PRD U2 and U7: "what went wrong?"*

**Decision:** migration `002_create_job_errors.sql` adds a table with one row per failed try: `job_id`, `attempt`, `error`, `worker_id` (which worker was running it) and `created_at`. `failJob` and the reaper both add a row. `GET /jobs/:id` returns the history as `errors: [{ attempt, error, workerId, at }]`, oldest first. `last_error` stays on the job too, for a quick look and for the list endpoint.

**Why:**
- **`last_error` alone hides patterns.** "Timeout, timeout, invalid data" tells a different story from "invalid data" on its own. And once a job succeeds, `last_error` is cleared, so earlier problems would vanish.
- **Recorded in the same statement as the failure.** `failJob` is one SQL statement with two parts chained by `WITH`: an `UPDATE` of the job, then an `INSERT` into `job_errors` using what the update returned (a **data-modifying CTE**). One statement is all-or-nothing, so a failure is never recorded without its history row, or the other way round. Because the insert only uses rows the guarded `UPDATE` returned, a stale worker (D15) adds no history either.
- **Separate table, not a growing list in the job row.** Postgres never edits a row in place: every update writes a whole new copy of the row. The job row is updated on every heartbeat (D18), so a big error list stored inside it would be copied again and again. A separate table is only ever appended to. It also makes questions across all jobs easy, like "which errors happened most today?".
- **The database protects it.** `job_id` is a **foreign key** (it must point at a real job), and `ON DELETE CASCADE` removes a job's history if the job is ever deleted. An index on `(job_id, id)` makes "this job's errors, in order" fast.

**Alternatives:**
- *A JSONB array column on `jobs`* (`errors = errors || new_error`): one table and no join, but it's rewritten on every heartbeat, as above.
- *Only logs* (print errors, keep nothing in the database): logs get rotated away and aren't linked to the job.

**Trade-off:** one more table and one more query for `GET /jobs/:id`. History is never cleaned up yet; at most 25 rows per job (the `max_attempts` limit), but a cleanup of old finished jobs is future work.

**The "dead pile"** (often called a **dead-letter queue**) needs no new code: dead jobs simply stay in the `jobs` table with `status = 'dead'`, are never claimed again, and are listed by `GET /jobs?status=dead`. Their full history explains why. A "retry this dead job" endpoint is future work.

---

## D24. Idempotency keys: the database's UNIQUE rule decides, `ON CONFLICT` answers

*Day 6 · from PRD §5.6*

**Decision:** `POST /jobs` accepts an optional **`Idempotency-Key`** header: any 1–255 visible characters (no spaces), e.g. a UUID or `order-1234`. `insertJob` runs:

```sql
INSERT INTO jobs (type, payload, max_attempts, idempotency_key) VALUES (...)
ON CONFLICT (idempotency_key) DO NOTHING
RETURNING ...
```

- A row comes back → **new job**: `202`, as before.
- Nothing comes back → the key was used before. We fetch that job and ask Postgres whether it matches this request (same `type`, `payload` and `maxAttempts`):
  - **same request** → a repeat: `202` with the **same** body as the first time (current status included) and the header `Idempotent-Replayed: true`;
  - **different request** → `422 Unprocessable Entity`, "this key was already used for a different request", and nothing is saved.
- No header → no key → every request makes a new job, as before. (Postgres doesn't count NULLs as equal, so jobs without keys never conflict.)

**Why:**
- **The database is the referee.** The `UNIQUE` rule on `idempotency_key` (from Day 2) is checked inside Postgres, even for requests arriving in the same microsecond. If two inserts with the same key race, the second **waits** until the first finishes, then sees the conflict. So there can never be two jobs with one key.
- **`ON CONFLICT DO NOTHING` turns the conflict into an answer, not an error.** Without it, the losers of the race hit the UNIQUE rule and crash with a `500`. We proved this by breaking the code on purpose: with a naive "check if the key exists, then insert", **19 of 20 simultaneous requests got a 500** (the UNIQUE rule still kept it to one job, but every other client saw a failure).
- **Why not "check first, then insert"?** Between the check and the insert, another request can do the same check. Both see "no job yet" and both insert. That's a **race condition** (PRD §5.6).
- **Comparing in Postgres, as JSONB.** JSONB equality ignores the order of keys and spacing, so `{"a":1,"b":2}` matches `{"b":2,"a":1}`. Comparing the JSON as text would wrongly call those different (a deliberate-bug test confirmed this). Leaving out `maxAttempts` counts as sending the default, 3.
- **Why 422 for a different request?** Reusing one key for two different jobs is almost always a bug in the caller (e.g. reusing an order number). Silently returning the old job would hide the bug; creating a second job would break the promise. 422 means "I understood the request, but I can't do it". It's what the IETF's draft standard for this header recommends; Stripe answers similarly.
- **The 422 doesn't reveal the other job's id.** Knowing (or guessing) a key shouldn't hand you someone else's job.
- **`Idempotent-Replayed: true`** (Stripe uses the same header name) lets a caller tell "created now" from "already existed" if it cares, while callers that don't care see the same `202` either way.
- **Why the stored job, not a stored response?** Some systems save the exact first response and replay it byte for byte. Here the job itself *is* the record, so replaying from it is simpler, and it shows the current status (e.g. `succeeded`), which is more useful.

**Alternatives:**
- *Check first, then insert:* the race condition above.
- *Catch the unique-violation error (`23505`) and then fetch:* works, but uses an error for normal control flow, and inside a transaction an error aborts the whole transaction.
- *`ON CONFLICT DO UPDATE ... RETURNING`* (a dummy update so the existing row comes back in one query): saves a round trip, but writes to the existing row on every repeat (a new row version, triggers, `updated_at`). A second, read-only query is clearer.
- *Lock on the key first (an advisory lock)*: more moving parts for the same result.

**Trade-offs and limits:**
- **Keys are global and never expire.** In a real system with many customers, keys would be unique per customer (`UNIQUE (customer_id, idempotency_key)`), and old keys would expire (Stripe forgets them after 24 hours). This project has no customers or log-ins, so that's future work.
- **A repeat costs two queries** (the insert that does nothing, then the lookup). Repeats are rare, so that's fine.
- **Idempotent submission isn't idempotent processing.** This stops duplicate *jobs*. A job can still *run* twice after a crash (at-least-once delivery, PRD §6.4), so handlers still need to be safe to repeat.

---

## D25. Unexpected errors get a plain `500`; the details go to the log

*Day 7 · found on Day 6*

**Decision:** a custom Fastify **error handler** (`app.setErrorHandler` in `src/app.ts`). For an unexpected error (a bug, the database going away) the caller gets only `{"statusCode":500,"error":"Internal Server Error","message":"Something went wrong on our side."}`, and the full error is written to the server's log. Errors that are the caller's fault (4xx, like a failed schema check) still explain what to fix.

**Why:** Fastify's default reply includes the raw error message. On Day 6 a deliberate bug produced replies like `duplicate key value violates unique constraint "jobs_idempotency_key_key"`, and a test that renames the table shows `relation "jobs" does not exist`. Messages like these tell an outsider your table and constraint names, which helps someone probing for weaknesses, and they're no use to a legitimate caller anyway. This is **information leakage**: a small but standard thing security reviews check.

**Trade-off:** a caller reporting a problem can't quote the real error. The usual fix is a **request id** in the reply that matches a log line; Fastify already logs one per request, and returning it is future work.

---

## D26. Demo handlers show how to be safe to run twice

*Day 7 · from PRD §5.6 ("the demo handlers show how")*

**Decision:** a new demo handler, `send-receipt`, stands in for a job with an outside effect (sending an email). It records the email in a `demo_receipts` table whose **primary key is the job id**, with `INSERT … ON CONFLICT (job_id) DO NOTHING`. Run the job twice, and the second run finds the receipt already there and sends nothing. It returns `{"receipt":"sent"}` or `{"receipt":"already sent on an earlier run"}`.

**Why:** the queue promises **at-least-once** delivery (PRD §6.4). The risky moment: a worker sends the email, then dies before recording "succeeded". Another worker runs the job again. Unless the handler is idempotent, the customer gets two emails. The handler sends the email *first* and then does its other work, so the crash demo usually kills a worker in exactly that dangerous window.

**In real life** you don't own the email provider's database, but good providers accept an idempotency key (Stripe, most payment APIs, many email APIs). You'd pass the job id as that key: the same idea, enforced on their side. The job id is perfect for this: it's unique, and it stays the same on every retry.

**Trade-off:** the table exists only for the demo. It lives in a numbered migration like the real tables (so tests and demos get it for free), and its comment says so.

---

## D27. The crash demo and the speed test run in a throwaway schema

*Day 7 · PRD §8 and §9*

**Decision:**
- **`npm run demo:crash`** creates a temporary schema, adds 60 `send-receipt` jobs, starts 3 real worker processes (`src/worker-cli.ts`) with a 2 s lease, kills one with `SIGKILL` after 2 s, waits for all jobs to finish, and checks: 60/60 succeeded, the dead worker's job was rescued (try 2), and exactly 60 receipts were sent. Then it stops the other workers politely and deletes the schema.
- **`npm run bench`** creates a temporary schema and measures (1) how many no-op jobs per second 1, 2, 4, 8 and 16 workers process, and (2) how many `POST /jobs` per second the API accepts over real HTTP.

**Why:**
- **A throwaway schema** (like the tests, D5) means the demo can't touch your dev data, and two runs can't collide. A connection-string option, `options=-c search_path=<schema>`, points every connection, including the child worker processes, at it.
- **Real processes and a real `kill -9`** for the same reason as the crash test (D21): that's what a crash really looks like.
- **A short lease, via a new `LEASE_MS` setting** for `npm run worker` (validated: 1 s to 10 min), so the demo takes ~15 s instead of waiting 30 s for a lease.
- **No-op jobs for speed:** a handler that does nothing measures the queue's own cost per job: two database round trips (claim, then record success). Real throughput is lower when handlers do real work.
- **Connections opened before timing,** so connection setup isn't counted (the Day 6 lesson).
- **Honest labelling:** the output prints the CPU, Node and Postgres versions and says these are laptop numbers (PRD §9).

**Trade-off:** in the speed test, all workers run in one Node process. That's fine because they spend nearly all their time waiting on the database, but separate processes on separate machines would behave a little differently.

---

## D28. Limits, and how to scale further

*Day 7 · PRD §9 ("how you'd make it handle much more load") and §10*

**What the speed test shows** (README, "Speed"): about 960 no-op jobs per second with 1 worker, nearly doubling with 2, about 3,400 with 4, then flattening to about 5,100 with 16.

**Why it flattens** (likely causes, not yet profiled):
- **Each job costs 2 round trips and 2 commits:** claim, then record success. One worker manages about 1,000 per second, so a round trip plus commit takes about 0.5 ms. Every commit waits for Postgres to write to its log (the **WAL**, write-ahead log) on disk.
- **Workers compete for the same rows and index pages:** they all start from the oldest queued jobs, so `SKIP LOCKED` has to step over more locked rows as workers are added.
- **Postgres runs in Docker** inside a virtual machine on the Mac, which adds overhead to every round trip.

**How to go further, roughly in order of payoff:**
1. **Claim in batches.** `LIMIT 10` instead of `LIMIT 1`: one round trip and one commit claims 10 jobs. The worker then needs to track 10 leases.
2. **Finish and claim in one statement.** "Mark job A succeeded and claim the next one" in a single query halves the round trips.
3. **`LISTEN/NOTIFY` instead of polling,** so idle workers wake the moment a job arrives instead of checking every 0.5–5 s. This helps response time more than throughput.
4. **Keep the jobs table small.** Finished jobs pile up, and Postgres keeps old row versions until **vacuum** cleans them; both slow queries down. Move or delete finished jobs after a while, or **partition** the table (split it into, say, one table per day, so old days can be dropped instantly).
5. **Connection pooling** (e.g. PgBouncer) once there are hundreds of workers, because each Postgres connection is a whole process.
6. **Trade some safety for speed where it's acceptable:** `synchronous_commit = off` lets commits return before the disk write. A crash could lose the last fraction of a second of changes, so it's acceptable for some job types and not others.
7. **Beyond one Postgres:** at tens of thousands of jobs per second, a system built for it (Redis Streams, Kafka, SQS) or several queue databases. That gives up the simple guarantees here (one transactional system), so it's a step to take only when the numbers require it.

**Honest limits today:** one job per worker at a time; polling; finished jobs are never cleaned up; idempotency keys are global and never expire; no authentication.

---

## Glossary

| Term | Plain meaning |
|---|---|
| **202 Accepted** | HTTP status meaning "I've taken your request; the work will happen later." |
| **400 Bad Request** | HTTP status meaning "your input is wrong", with a message saying what. |
| **404 Not Found** | HTTP status meaning "there's nothing at that address." |
| **Abort signal (`AbortSignal`)** | A standard JavaScript flag that says "please stop"; code that receives it should check it and give up. |
| **Advisory lock** | A named lock Postgres holds for us so only one process does something at a time. |
| **Ajv** | The library Fastify uses to check data against JSON Schemas. |
| **Atomic** | Happens completely or not at all; nothing can see it half-done. |
| **`CASE`** | SQL's if/else: picks a value based on a condition, inside a query. |
| **CHECK constraint** | A rule the database enforces on every write, e.g. "status must be one of these four." |
| **CI (Continuous Integration)** | A robot (GitHub Actions) that runs lint, type checks and tests on every push. |
| **Coerce (types)** | Automatically convert a value's type, e.g. the text `"5"` into the number `5`. |
| **Concurrency** | Several things happening at the same time, e.g. many workers running together. |
| **Container (Docker)** | An isolated box that runs a program the same way on any machine. |
| **CTE (`WITH … AS`)** | A named sub-query inside a bigger SQL statement, used for readability. |
| **ENUM type (Postgres)** | A custom column type that only allows a fixed list of values. |
| **Dead-letter queue (dead pile)** | Where jobs go after failing too many times, for a human to look at. Here: jobs with `status = 'dead'`. |
| **Data-modifying CTE** | A `WITH` part that changes data (`UPDATE`, `INSERT`) and passes its results on, so several changes happen in one statement. |
| **Environment variable** | A setting passed to a program from outside its code. |
| **Exponential backoff** | Waiting longer after each failure, doubling the limit each time. |
| **Foreign key** | A column that must point at an existing row in another table; the database enforces it. |
| **Full jitter** | Waiting a random time between 0 and the backoff limit, so retries spread out. |
| **`FOR UPDATE`** | Locks the selected rows so no one else can change or lock them until we're done. |
| **Framework** | A library that handles common plumbing (like HTTP) so you write only your logic. |
| **Guarded update** | An `UPDATE` whose `WHERE` also checks the row is still in the state we expect. |
| **Handler** | The function that does the real work for one job type. |
| **Heartbeat** | A regular "I'm still alive" signal; here, renewing a job's lease. |
| **Idempotency key** | A unique string the caller sends with a request so that sending it again doesn't do the work twice. |
| **Information leakage** | Revealing internal details (table names, error text, versions) that help an attacker and don't help users. |
| **Index** | A lookup structure, like a book's index, that makes finding rows fast. |
| **422 Unprocessable Entity** | HTTP status meaning "I understood your request, but I can't do it"; here, a reused idempotency key with a different request. |
| **JSON Schema** | A standard way to describe what valid JSON looks like: fields, types, ranges. |
| **Keyset pagination** | Paging through a list by asking for "the next N after the last item I saw." |
| **Lease** | A time-limited reservation of a job by one worker. |
| **`LISTEN/NOTIFY`** | A Postgres feature that pushes a message to waiting programs, instead of them polling. |
| **Location header** | An HTTP response header pointing to where a newly created thing can be found. |
| **Map** | A lookup table from keys to values; here from job type to handler. |
| **Migration** | A numbered SQL file that changes the database's tables, applied once, in order. |
| **Optimistic concurrency control** | Not locking ahead of time, but checking at write time that nothing changed, and backing off if it did. |
| **Partitioning** | Splitting one big table into several smaller ones (e.g. one per day) that still act like one table. |
| **Partial index** | An index that only includes rows matching a condition, so it stays small. |
| **Poison pill** | A job that crashes whatever runs it, every time. Without a try limit it would take down worker after worker. |
| **PgBouncer** | A small program that shares a few Postgres connections among many clients. |
| **Peak throughput** | The most work (e.g. jobs per second) a system can handle at full load. |
| **Placeholder (`$1`)** | A slot in a SQL query that's filled with a value sent separately, preventing SQL injection. |
| **Polling** | Checking for new work again and again, like refreshing your inbox. |
| **Port** | A numbered "door" on a computer that a program listens on (e.g. 3000, 5433). |
| **`ON CONFLICT DO NOTHING`** | Postgres: "if this insert would break a UNIQUE rule, skip it instead of raising an error." |
| **Race condition** | A bug where the result depends on which of two simultaneous actions happens first. |
| **Reaper** | A cleanup loop that takes back jobs whose lease ran out (their worker died) and queues them again. |
| **Read committed** | Postgres's default isolation level: each statement sees everything committed before it started. |
| **Repository pattern** | Keeping all database code in one module, separate from the web code. |
| **Response schema** | A list of the fields an endpoint sends back; anything else is dropped. |
| **Request id** | A unique id per request, written in the log, so a user's report can be matched to the log line. |
| **Rollback** | Undoing every change in a transaction, as if it never happened. |
| **Row lock** | A "this row is taken" marker Postgres holds until the transaction ends. |
| **SIGKILL** | A signal that ends a program instantly; it can't be caught or cleaned up after. |
| **SIGTERM** | The standard "please shut down" signal sent by deploy tools; a program can catch it and stop cleanly. |
| **Schema (database)** | A named folder of tables inside a database. |
| **Schema (validation)** | A description of what valid input looks like. |
| **search_path** | The setting that tells Postgres which schema plain table names refer to. |
| **SKIP LOCKED** | Skip rows another transaction has locked, instead of waiting for them. |
| **SQL injection** | An attack where input is crafted to run as SQL code. Placeholders prevent it. |
| **Thundering herd** | Many clients retrying at the same instant and overloading a service again. |
| **Throughput** | How much work gets done per second, here jobs per second. |
| **Vacuum** | Postgres's cleanup process that frees space left by old row versions. |
| **WAL (write-ahead log)** | Postgres's on-disk log; every commit is written there first, so committed data survives a crash. |
| **Transaction** | A group of database changes that all happen or none happen. |
| **Type checker** | A tool (`tsc`) that checks values are used consistently with their declared types. |
| **Unit test** | A test of one small piece of code on its own, with no database or network. |
| **UUID / UUIDv7** | A 128-bit random ID. UUIDv7 starts with a timestamp so new IDs sort last. |
