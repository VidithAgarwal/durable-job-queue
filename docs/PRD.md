# PRD: Durable Job Queue

> **PRD** = *Product Requirements Document*: a plan written **before** coding that says what we're building, why, what's in and out, and how we'll know it's done.

**Status:** Draft, awaiting review
**Owner:** Vidith Agarwal
**Timebox:** 1 week (7 daily sessions)
**Tools:** TypeScript (Node.js), PostgreSQL, Fastify, Vitest, Docker Compose (all explained in the [Glossary](#glossary))

New terms are explained the first time they appear, and everything is collected in the **[Glossary](#glossary)** at the end.

---

## 1. The problem, in plain words

Some work is **too slow to do while the user waits**: rendering a video, uploading files, sending 1,000 emails, calling a slow outside service.

Normally a web server works like a shop counter: a request comes in, the server does the work, and it sends back a response. If the work takes a minute:

- the user sits staring at a spinner, and the request may **time out** (give up waiting);
- if the server crashes or the user closes the tab halfway, **the work is lost**;
- if it fails, retrying is risky. Maybe the first attempt half-worked, and running it again **does it twice** (two emails sent, two charges made).

**The usual fix is a job queue.** Think of a restaurant:
- The waiter (**the API**) takes your order, writes it on a ticket, and immediately says "Got it, order #42." They don't stand at your table while the food cooks.
- The ticket goes on a rail (**the queue**).
- Cooks (**workers**) take tickets off the rail and cook them.
- You can ask "What's the status of order #42?" at any time.

A **durable** queue is one where **tickets never get lost**, even if the power goes out or a cook walks off mid-order. Every accepted ticket eventually gets cooked or is clearly marked "couldn't be done, here's why."

Popular tools already do this (BullMQ, which we used at Adobe; Sidekiq; Amazon SQS). **This project builds the core of one from scratch**, to really understand the hard parts.

## 2. Goals

1. **No accepted job is ever lost.** Once the API says "accepted", the job is saved in the database and will finish, either successfully or with a recorded failure.
2. **Only one worker works on a job at a time**, even with many workers running together. (Two cooks must never cook the same ticket.)
3. **If a worker crashes mid-job, another worker automatically picks the job up.**
4. **Failed jobs are retried, with growing waits between tries.** Jobs that keep failing are moved to a "dead" pile with the reason, so a human can look.
5. **Sending the same request twice doesn't create two jobs.** (If your phone retries "place order" because the network blipped, you still get one order.)
6. **We can show it working:** a demo that kills a worker mid-job and shows the job recovering, plus a speed test.
7. **The docs explain every decision** simply enough that the owner can explain it in an interview.

## 3. Not doing this week (out of scope)

- A visual dashboard
- Live progress updates pushed to the browser, and webhooks (*webhook* = our system calling **your** URL to say "job done")
- Job priorities (urgent jobs first), scheduled or repeating jobs ("every day at 9am")
- **Exactly-once** processing. We promise **at-least-once** instead. See §6.4 for what that means and why.
- Logins or permissions, multiple databases, cloud deployment
- Publishing it as a reusable package

These go in a "Future work" list in the README.

## 4. Who uses it, and for what

**User:** a backend developer who wants slow work to run in the background.

| # | What they want to do |
|---|---|
| U1 | Send a job (a **type**, like `"send-email"`, plus some data) and get a job ID back right away. |
| U2 | Look up a job by ID: is it waiting, running, done, or failed? How many tries? What went wrong? |
| U3 | Write a function that does the actual work for one job type (called a **handler**). |
| U4 | Run several workers at once; they share the work and never double up. |
| U5 | Kill a worker at any moment; its job gets finished by another worker. |
| U6 | Safely re-send a job request (e.g. after a timeout) without creating a duplicate. |
| U7 | See the jobs that failed for good, and why. |

## 5. What it must do

### 5.1 The API (the "waiter")

> **API** = the set of web addresses (endpoints) other programs call to talk to our system.
> **HTTP status code** = a number in every web response that says how it went. `200` = OK, `202` = "accepted, will do it later", `404` = not found.

| Endpoint | What it does |
|---|---|
| `POST /jobs` | Send a new job: `{ type, payload, maxAttempts? }` (`payload` = the job's data). Optionally include an `Idempotency-Key` header (see §5.6). The job is saved as `queued`, and the reply is **`202 Accepted`** with `{ id, status, statusUrl }`. If that idempotency key was used before, it returns the **existing** job instead of making a new one. |
| `GET /jobs/:id` | Get one job's details: status, number of tries, result, last error, timestamps. `404` if there's no such job. |
| `GET /jobs?status=dead` | List jobs with a given status (default 50 at a time). Mainly used to see the failed ones. |
| `GET /health` | "Are you alive?" Checks the server is up and the database is reachable. |

### 5.2 The life of a job

A job is always in exactly one of four **states**:

- `queued`: waiting for a worker (ticket on the rail)
- `running`: a worker is working on it right now
- `succeeded`: done
- `dead`: failed too many times; we've stopped trying

```
              a worker picks it up          it worked
 queued ─────────────────────────► running ─────────────► succeeded
   ▲                                  │
   │   wait a bit, then try again     │ it failed, and we still have tries left
   └──────────────────────────────────┤
                                      │ it failed, and that was the last try
                                      ▼
                                     dead

 running ── worker went silent (probably crashed) ──► queued   (counts as a try)
```

Every change of state is done in **one single database update** that also checks the job is still in the state we expect. This prevents two workers from overwriting each other's changes.

### 5.3 The worker (the "cook")

A **worker** is a separate program that loops forever: find a waiting job, claim it, do it, record the result.

- **Claiming safely.** Postgres has a feature for exactly this: `SELECT … FOR UPDATE SKIP LOCKED`.
  - `FOR UPDATE` = "lock this row; I'm taking it."
  - `SKIP LOCKED` = "if another worker already locked a row, skip it and take the next one."
  - Result: two workers can never grab the same job, and they don't wait on each other.
- **When it claims a job,** the worker marks it `running`, writes its own name on it, adds 1 to the try count, and takes out a **lease** (explained next).
- **Lease.** Like renting the job for a short time, say 30 seconds. The job says "Worker A has this until 10:00:30." If that time passes and Worker A hasn't renewed, everyone assumes Worker A is dead and the job is up for grabs again.
- **Heartbeat.** A regular "I'm still alive!" signal. While working, the worker renews its lease every ~10 seconds (a third of the lease time). A slow but healthy job keeps its lease; a crashed worker stops heartbeating and its lease runs out.
- **Handlers** are just functions you register for each job type:
  `worker.register('send-email', async (payload) => { ... })`
- **On success,** it saves the result and marks the job `succeeded`. **On error,** it schedules a retry (§5.5) or marks the job `dead`.
- **Graceful shutdown.** When asked to stop (e.g. you press Ctrl+C, or the system sends **SIGTERM**, the standard "please shut down" signal), it stops taking new jobs, finishes the ones in hand (up to a time limit), then exits.
- **Polling.** Every 500 ms the worker asks the database "any jobs?" (*polling* = repeatedly checking, like refreshing your inbox). When there's nothing to do, it checks less often to save effort.

### 5.4 Crash recovery (the "reaper")

> **Reaper** = a cleanup task that finds jobs whose worker has died.

Every few seconds, each worker also checks for jobs that are `running` but **whose lease has run out**, meaning their worker stopped heartbeating, probably because it crashed. Those jobs are put back to `queued` so someone else picks them up, or marked `dead` if they've used up all their tries. The error is recorded as "lease expired".

### 5.5 Retries: try again, but wait longer each time

If a job fails, we don't retry instantly. If the cause is "the email service is down", hammering it every millisecond just makes things worse.

- **Exponential backoff:** each wait is double the last. Try 1 fails → wait ~1s. Try 2 fails → wait ~2s. Then ~4s, ~8s, and so on, capped at 60s. (*Exponential* = it keeps multiplying, not adding.)
- **Jitter:** add **randomness** to each wait. If 1,000 jobs all failed at the same moment and all waited exactly 4s, they'd all retry at the same instant and overload the service again. That's called a *thundering herd* (everyone rushing the door at once). With jitter, each waits a random time between 0 and the limit, so retries spread out. We use the "full jitter" version.
- **How it's stored:** each job has a `run_at` time meaning "don't start me before this". A retry just sets `run_at` into the future. Workers only claim jobs whose `run_at` has passed.
- **Maximum tries** (`maxAttempts`) is 3 by default, and can be changed per job.

### 5.6 Idempotency: doing it twice = doing it once

> **Idempotent** = doing something twice has the same effect as doing it once.
> *Everyday example:* pressing an elevator button 5 times still calls **one** elevator. That's idempotent. Ordering a pizza 5 times gets you **five** pizzas. That's *not* idempotent.

Why we need it: your app sends "create job", the network hiccups, you never see the reply, so you send it again. Without protection, that's **two** jobs.

- The caller can attach an **`Idempotency-Key`** (any unique string, like an order number they made up) to the request.
- The database has a **unique constraint** on that key: a rule that **no two rows may have the same key**. The database itself enforces it, even if two requests arrive at the exact same moment.
- So the second request can't create a duplicate. It gets back the job that already exists.
- **Why not just check first, then insert?** Because two requests could both check ("no job yet!") at the same moment, and both insert. That timing bug is called a **race condition**: the result depends on who wins a race. Letting the database rule decide avoids it.

**Also note:** we promise **at-least-once** processing (§6.4), so in rare crash cases a job's handler may run twice. Handlers should be written so running twice is harmless. The demo handlers show how.

## 6. Key decisions (short version)

Each gets a full explanation in `docs/decisions.md`.

| # | Decision | Why, in plain words |
|---|---|---|
| 6.1 | **Store the queue in PostgreSQL**, not Redis | Postgres saves everything safely to disk by default and has `SKIP LOCKED` for safe claiming. It's also one less system to run. **Trade-off:** Redis keeps data in memory, so it has higher **peak throughput** (the maximum number of jobs per second it can handle at full load). We don't need that speed here. |
| 6.2 | **Leases + heartbeats** to detect crashed workers | A crashed program can't announce "I crashed." So we detect crashes by **silence**: no heartbeat means the lease expires, and the job is reassigned. |
| 6.3 | **Polling** (checking every 500 ms) instead of instant notifications | Simpler and hard to break. The cost is that a new job may wait up to half a second before a worker notices it. That's fine here. Postgres's instant-notify feature (`LISTEN/NOTIFY`) is future work. |
| 6.4 | **At-least-once**, not exactly-once | **At-least-once** = every job definitely runs, but in rare cases it may run twice. **Exactly-once** = it runs precisely one time, guaranteed. Exactly-once is impossible here: if a worker finishes the work and crashes **one millisecond before** saving "done", nobody can know the work happened, so it must be redone. We accept rare repeats and make them harmless with idempotency. |
| 6.5 | **Backoff with full jitter** | Prevents all failed jobs retrying at the same instant (the thundering herd). |
| 6.6 | **Fastify** (instead of Express) as the web framework | Both help build web APIs in Node.js. Fastify checks incoming data against a description of what's allowed, and works nicely with TypeScript. |

**Quality bar:**
- **Unit tests** (tests of one small piece in isolation) for the retry-wait math and the state rules.
- **Integration tests** (tests of pieces working together, here against a real Postgres database in Docker) for claiming, leases, retries and idempotency. This includes a **concurrency** test: many workers running at the same time, proving no job is ever processed twice.
- Tests and **lint** (an automatic style and mistake checker for code) run on GitHub on every push. That's **CI** (*Continuous Integration*): a robot that checks every change automatically.
- No passwords or secrets in the code. Settings come from **environment variables** (settings passed to a program from outside, not written in the code). A `.env.example` file shows which ones exist.

## 7. The database table (draft)

One table holds all jobs. Each line below is a column. Comments explain what each one is for.

```sql
CREATE TABLE jobs (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(), -- unique random ID for each job
  type             TEXT        NOT NULL,          -- which handler runs it, e.g. 'send-email'
  payload          JSONB       NOT NULL,          -- the job's input data (JSON)
  status           TEXT        NOT NULL CHECK (status IN ('queued','running','succeeded','dead')),
  attempts         INT         NOT NULL DEFAULT 0, -- how many tries so far
  max_attempts     INT         NOT NULL DEFAULT 3, -- give up after this many
  run_at           TIMESTAMPTZ NOT NULL DEFAULT now(), -- don't start before this time (used for retry waits)
  locked_by        TEXT,                           -- which worker has it right now
  lease_expires_at TIMESTAMPTZ,                    -- when that worker's lease runs out
  result           JSONB,                          -- output, if it succeeded
  last_error       TEXT,                           -- why it last failed
  idempotency_key  TEXT UNIQUE,                    -- no two jobs can share a key
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

-- Indexes: like a book's index, so the database finds rows fast without reading the whole table.
-- Quickly find jobs that are waiting and ready to run:
CREATE INDEX jobs_claimable_idx ON jobs (run_at) WHERE status = 'queued';
-- Quickly find running jobs whose lease may have expired (for the reaper):
CREATE INDEX jobs_lease_idx ON jobs (lease_expires_at) WHERE status = 'running';
```

## 8. Day-by-day plan

Each day ends with a commit where all tests pass.

| Day | What gets built | "Done" means |
|---|---|---|
| 1 | Project setup: TypeScript, Fastify, Postgres running in Docker, database setup scripts (**migrations** = versioned scripts that create or change tables), tests, lint, CI. Plus this PRD and empty docs. | Starting Postgres and running the tests works, locally and on GitHub. |
| 2 | Jobs table, `POST /jobs`, `GET /jobs/:id`, `GET /jobs?status=` | Tests cover creating a job, fetching it, bad input, and "not found". |
| 3 | Worker: safe claiming with `SKIP LOCKED`, handler registry, recording success and failure | Test: 10 workers and 500 jobs, and every job is processed exactly once. |
| 4 | Leases, heartbeats, the reaper, graceful shutdown | Test: a worker "dies" mid-job, and another worker finishes it. |
| 5 | Retries with backoff + jitter, the dead pile, error history | Tests: a flaky handler succeeds after retries; an always-failing one ends up `dead` after 3 tries. |
| 6 | Idempotency keys | Test: 20 identical requests sent at the same moment create exactly 1 job. |
| 7 | Crash demo script, speed test, final README + architecture + decisions + how-it-works docs | The README shows the demo and the speed numbers, and lists future work. |

## 9. How we'll know it's a success

- All 7 days done, merged to `main`, and CI passing.
- The crash demo reliably shows a job surviving a killed worker.
- Speed numbers recorded: **throughput** (how many jobs per second it completes) with N workers on a laptop. They're labelled honestly as laptop numbers, not production claims.
- **You can explain, without notes:**
  - how claiming prevents two workers taking the same job
  - what happens when a worker dies
  - why at-least-once and not exactly-once
  - why jitter
  - why Postgres over Redis
  - how you'd make it handle much more load

## 10. Risks

| Risk | Plan |
|---|---|
| Running out of time | Days 1–5 are the must-haves; days 6–7 can slip a day. |
| Timing-based tests that randomly pass or fail (**flaky tests**) | Use very short leases in tests and make the timing settings adjustable. |
| Postgres gets slow at very high load | Fine for this project's scope. `decisions.md` will note the limits and how to scale further: split the table into smaller tables (*partitioning*), claim jobs in batches, or move to Redis/Kafka. |

## 11. Questions for you

1. **Repo name:** `durable-job-queue` OK?
2. **Public on GitHub from day 1**, or private until the core works?
3. **License:** MIT? (*License* = the legal note saying what others may do with your code. MIT is the most common choice and means "use it freely, just keep my name on it.")

---

## Glossary

| Term | Plain meaning |
|---|---|
| **API** | The web addresses other programs call to use our system. |
| **At-least-once** | Every job definitely runs, but rarely it may run twice. |
| **Backoff (exponential)** | Waiting longer after each failure, doubling each time (1s, 2s, 4s…). |
| **CI (Continuous Integration)** | A robot (here, GitHub Actions) that runs tests on every change automatically. |
| **Concurrency** | Many things happening at the same time, e.g. several workers running together. |
| **Dead / dead-letter** | Where jobs go after failing too many times, kept for a human to inspect. |
| **Docker / Docker Compose** | Tools to run software (like Postgres) in an isolated box with one command, the same on every machine. |
| **Durable** | Survives crashes and restarts, because it's saved to disk. |
| **Endpoint** | One specific API address, like `POST /jobs`. |
| **Environment variables** | Settings given to a program from outside its code (e.g. the database address). |
| **Exactly-once** | A job runs precisely one time, guaranteed. Not possible here (see §6.4). |
| **Fastify** | A Node.js library for building web APIs. |
| **Flaky test** | A test that sometimes passes and sometimes fails without any code change, usually due to timing. |
| **Graceful shutdown** | Stopping cleanly: finish current work, take no new work, then exit. |
| **Handler** | The function that does the real work for one type of job. |
| **Heartbeat** | A regular "I'm still alive" signal from a worker, which renews its lease. |
| **HTTP status code** | A number in each web response: 200 OK, 202 accepted for later, 404 not found. |
| **Idempotent** | Doing it twice has the same effect as doing it once (the elevator button). |
| **Idempotency key** | A unique ID the caller attaches so repeated requests are recognised as the same one. |
| **Index (database)** | A lookup structure, like a book's index, that makes finding rows fast. |
| **Integration test** | A test of several pieces working together, e.g. our code plus a real database. |
| **JSON / JSONB** | A common text format for data (`{"name": "x"}`). JSONB is Postgres's efficient way of storing it. |
| **Lease** | Temporary ownership of a job with an expiry time. If not renewed, the job is freed. |
| **Lint** | An automatic checker that flags style problems and likely mistakes in code. |
| **Migration** | A versioned script that creates or changes database tables. |
| **Payload** | The input data attached to a job. |
| **Peak throughput** | The maximum jobs (or requests) per second a system can handle at full load. |
| **Polling** | Repeatedly checking for something new, like refreshing your inbox. |
| **PostgreSQL (Postgres)** | A popular, reliable database that stores data in tables. |
| **PRD** | Product Requirements Document: the plan before coding. |
| **Queue** | A waiting line of jobs; first in, generally first out. |
| **Race condition** | A bug where the result depends on which of two simultaneous actions happens first. |
| **Reaper** | A cleanup task that frees jobs whose worker died. |
| **Redis** | A very fast in-memory data store, often used for queues and caches. |
| **SIGTERM** | The standard signal an operating system sends to ask a program to shut down. |
| **SKIP LOCKED** | A Postgres option: skip rows another worker has locked, and take the next one. |
| **State / state machine** | The fixed set of stages a job can be in, and the allowed moves between them. |
| **Throughput** | How much work gets done per second. |
| **Thundering herd** | Many clients retrying at the same instant and overloading a system. |
| **Jitter** | Random variation added to wait times, so retries don't all happen at once. |
| **TypeScript** | JavaScript with types, which catches many mistakes before the code runs. |
| **Unique constraint** | A database rule that no two rows can have the same value in a column. |
| **Unit test** | A test of one small piece of code on its own. |
| **UUID** | A long random ID that's practically guaranteed to be unique. |
| **Vitest** | The tool we use to write and run tests. |
| **Webhook** | Our system calling *your* web address to notify you of an event. |
| **Worker** | A background program that takes jobs from the queue and runs them. |
