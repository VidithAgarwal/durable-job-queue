# durable-job-queue

A background job queue built from scratch on PostgreSQL, in TypeScript. A learning project to understand how job systems like BullMQ, Sidekiq or Amazon SQS work inside, and to prove the hard parts with tests.

> **What's a job queue?** It lets an app say "do this slow work later, in the background" instead of making the user wait. The app records the work as a *job* and replies immediately. Separate *worker* programs pick up jobs and run them.
>
> **What makes it durable?** Jobs are saved to the database, so none are lost even if a server or worker crashes. Every accepted job eventually finishes, or is clearly marked as failed with the reason.

[![CI](https://github.com/VidithAgarwal/durable-job-queue/actions/workflows/ci.yml/badge.svg)](https://github.com/VidithAgarwal/durable-job-queue/actions/workflows/ci.yml)

## What it does

- **Submit jobs over HTTP:** `POST /jobs` answers `202 Accepted` at once; `GET /jobs/:id` shows status, tries, result and every error.
- **Many workers, no double-claiming:** workers claim jobs with `FOR UPDATE SKIP LOCKED`, so two workers never take the same job and never wait on each other. A test runs 10 workers over 500 jobs: each runs exactly once.
- **Crash recovery:** workers hold a time-limited **lease** on each job and renew it with **heartbeats**. If a worker dies, its lease runs out and a **reaper** gives the job to another worker.
- **Retries with exponential backoff and full jitter:** failed jobs wait a random time up to 1 s, 2 s, 4 s… (capped at 60 s) before the next try, so a struggling service isn't hammered.
- **A dead pile with full error history:** after 3 failed tries (configurable) a job is `dead`; every failure is kept.
- **Idempotency keys:** send the same request twice, or 20 times at the same instant, and you still get one job.
- **Graceful shutdown:** Ctrl+C or `SIGTERM` lets the current job finish (up to 30 s).

## The crash demo

`npm run demo:crash` runs 3 real worker processes on 60 jobs that each "send a receipt email", and kills one worker with `kill -9` in the middle of a job:

```
[  0.1 s] Created 60 send-receipt jobs in schema demo_a47da8f2.
[  0.1 s] Started 3 workers (A, B, C), each with a 2 s lease.
[  2.1 s] 💥 Killed worker A (kill -9) while it was running 1 job(s): customer10@example.com
[  2.1 s]    Its job's row still says "running". Nobody knows A is dead until its lease runs out.
[  2.1 s]    queued 48 · running 3 · succeeded 9 · dead 0
[  4.1 s]    queued 38 · running 3 · succeeded 19 · dead 0
[  5.4 s]    worker B: reaper: job 827beb4a-… lost its worker (lease expired) → queued again
[  6.1 s]    queued 31 · running 2 · succeeded 27 · dead 0
  …
[ 14.7 s]    queued 0 · running 0 · succeeded 60 · dead 0

Result
  Jobs succeeded:                 60 / 60
  Ran twice (rescued from A):     customer10@example.com, finished on try 2: receipt already sent on an earlier run
  Receipts sent:                  60 for 60 jobs (exactly one each ✅)

✅ The killed worker's job survived, and nobody got a duplicate email.
```

Worker A had already sent `customer10`'s email when it died, so the job ran twice, but the handler is idempotent (keyed by job id), so the customer still got one email. The demo passed on all 5 runs. Details: [D27](docs/decisions.md#d27-the-crash-demo-and-the-speed-test-run-in-a-throwaway-schema).

## Speed

`npm run bench`. **Laptop numbers**, not production claims: Apple M5 (10 cores, 16 GB), Node 26, Postgres 17 in Docker, all on one machine. Median of 3 runs; runs differed by under 5%.

| Workers | Jobs processed per second |
|---|---|
| 1 | 963 |
| 2 | 1,967 |
| 4 | 3,402 |
| 8 | 4,274 |
| 16 | 5,090 |

Submitting: **≈9,300 `POST /jobs` per second** (16 at a time, over HTTP).

The jobs do no work, so this is the queue's own cost: about 1 ms per job per worker, which is 2 database round trips (claim, then record success). It scales almost perfectly up to 4 workers, then flattens as Postgres becomes the bottleneck. How to go further is in [D28](docs/decisions.md#d28-limits-and-how-to-scale-further).

## Quick start

Needs Node.js 22+ and Docker Desktop (running).

```bash
npm install
cp .env.example .env
npm run db:up       # start Postgres in Docker
npm run migrate     # create the tables
npm run dev         # API on http://localhost:3000
npm run worker:dev  # a worker (in another terminal; start several if you like)
npm test            # 119 tests
npm run demo:crash  # the crash demo above (~15 s)
npm run bench       # the speed test (~30 s)
```

Try it (with `npm run dev` and `npm run worker:dev` running):

```bash
curl -i -X POST localhost:3000/jobs \
  -H 'content-type: application/json' \
  -H 'Idempotency-Key: order-1234' \
  -d '{"type":"echo","payload":{"hi":1}}'
# HTTP/1.1 202 Accepted
# {"id":"3838…","status":"queued","statusUrl":"/jobs/3838…"}
# Run it again: same id, plus "idempotent-replayed: true"

curl localhost:3000/jobs/<id>              # status "succeeded", result {"hi":1}
curl 'localhost:3000/jobs?status=dead'     # the dead pile
```

- **Watch retries:** submit `{"type":"fail","payload":{}}`. The worker prints `failed on try 1/3, retrying in 0.9 s`, then try 2, then `no tries left → dead`, and `GET /jobs/<id>` lists all three errors.
- **Watch crash recovery by hand:** submit `{"type":"sleep","payload":{"ms":20000}}`, kill the worker with `pkill -9 -f worker-cli`, and start it again. Within about 35 s its reaper takes the job back and finishes it on try 2.

Demo handlers: `echo`, `sleep`, `fail` and `send-receipt` ([src/examples/handlers.ts](src/examples/handlers.ts)). Your own: `worker.register('send-email', async (payload, { jobId, signal }) => { … })`.

## The key ideas

| Question | Short answer | More |
|---|---|---|
| How do workers avoid taking the same job? | One SQL statement: `SELECT … FOR UPDATE SKIP LOCKED` locks the oldest ready job, skipping ones other workers have locked, and marks it `running` with a lease. | [D14](docs/decisions.md#d14-claiming-a-job-for-update-skip-locked-in-one-statement) |
| What happens when a worker dies? | It stops heartbeating, its lease runs out, and another worker's reaper puts the job back in the queue (or marks it `dead` on its last try). | [Flow 9](docs/how-it-works.md#flow-9-a-worker-crashes-mid-job-heartbeats-and-the-reaper) |
| Why at-least-once, not exactly-once? | If a worker finishes the work and crashes a millisecond before saving "done", nobody can know the work happened, so it must be redone. Handlers are made safe to repeat instead. | [D26](docs/decisions.md#d26-demo-handlers-show-how-to-be-safe-to-run-twice) |
| Why random waits between retries? | So 1,000 jobs that failed together don't all retry in the same instant and knock the service over again (the thundering herd). | [D22](docs/decisions.md#d22-retries-wait-with-exponential-backoff-and-full-jitter) |
| How do duplicate requests become one job? | A `UNIQUE` rule on the key plus `INSERT … ON CONFLICT DO NOTHING`: the database decides, even for simultaneous requests. | [D24](docs/decisions.md#d24-idempotency-keys-the-databases-unique-rule-decides-on-conflict-answers) |
| Why Postgres and not Redis? | Durable by default, has `SKIP LOCKED`, and it's one system instead of two. Redis is faster at peak, which this doesn't need. | [D1](docs/decisions.md#d1-postgresql-stores-the-queue-not-redis) |
| How would it handle much more load? | Claim jobs in batches, combine "finish one + claim next" into one query, `LISTEN/NOTIFY` instead of polling, partition the table and clean up old jobs. | [D28](docs/decisions.md#d28-limits-and-how-to-scale-further) |

## How it's tested

- **119 tests** against a real Postgres, each in its own throwaway schema, run by GitHub Actions on every push.
- **Concurrency and crash tests:** 10 workers × 500 jobs run exactly once; a worker process killed with `SIGKILL` has its job finished by another; 20 identical requests at the same instant create one job.
- **Mutation testing by hand:** after each feature, the code was broken on purpose (removing `SKIP LOCKED`, the heartbeat, the jitter, `ON CONFLICT`…) to check that a test fails. This caught a concurrency test that wasn't really racing (Day 6 in [How it works](docs/how-it-works.md#what-the-tests-prove-day-6)), and a real bug where one Ctrl+C reached the worker 2–3 times and made it abandon its job ([D20](docs/decisions.md#d20-shutdown-waits-at-most-30-s-then-behaves-like-a-crash)).

## Future work

- **Speed:** claim jobs in batches; `LISTEN/NOTIFY` for instant pick-up; clean up or partition finished jobs.
- **Features:** an endpoint to retry a dead job; handlers that can say "don't retry this error"; scheduled and recurring jobs; job priorities; several jobs at once per worker.
- **Multi-tenant hardening:** idempotency keys scoped per customer and expiring after 24 hours; authentication; a request id in error replies.
- **Operations:** metrics (queue depth, job age, failure rate) and a dashboard.

## Docs

All in plain language, each with a glossary.

- [PRD](docs/PRD.md): what we set out to build and why
- [Architecture](docs/architecture.md): the pieces and how they connect
- [Decisions](docs/decisions.md): 28 decisions, each with why, the alternatives, and what we gave up
- [How it works](docs/how-it-works.md): step-by-step walk-throughs and what the tests prove

Built in 7 days:

| Day | Milestone | Status |
|---|---|---|
| 1 | Project setup (TypeScript, Postgres in Docker, tests, CI) | ✅ |
| 2 | API: submit a job, check its status | ✅ |
| 3 | Workers that safely claim jobs (no two workers on one job) | ✅ |
| 4 | Crash recovery (leases, heartbeats, the reaper) | ✅ |
| 5 | Retries with backoff + jitter, the dead pile, error history | ✅ |
| 6 | Idempotency keys (no duplicate jobs from repeated requests) | ✅ |
| 7 | Crash demo, speed test, safer errors, final docs | ✅ |

## License

[MIT](LICENSE)
