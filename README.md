# durable-job-queue

A job queue built from scratch on PostgreSQL, in TypeScript. It's a learning project to understand how background job systems (like BullMQ, Sidekiq or Amazon SQS) actually work inside.

> **What's a job queue?** It lets an app say "do this slow work later, in the background" instead of making the user wait. The app records the work as a *job* and replies immediately. Separate *worker* programs pick up jobs and run them.
>
> **What makes it durable?** Jobs are saved to the database, so none are lost even if a server or worker crashes. Every accepted job eventually finishes, or is clearly marked as failed with the reason.

## Status

🚧 **Day 6 of 7:** submit jobs through the API, and workers claim and run them. Ten workers sharing 500 jobs run each one exactly once. If a worker is killed mid-job, another worker finishes the job once the dead worker's lease runs out. Failed jobs are retried after growing, random waits (exponential backoff with jitter), and after 3 failures they go to the dead pile with their full error history. With an `Idempotency-Key` header, sending the same request twice (or 20 times at once) still creates just one job. Day 7: crash demo, speed test, final docs. The design is in the [PRD](docs/PRD.md).

| Day | Milestone | Status |
|---|---|---|
| 1 | Project setup (TypeScript, Postgres in Docker, tests, CI) | ✅ |
| 2 | API: submit a job, check its status | ✅ |
| 3 | Workers that safely claim jobs (no two workers on one job) | ✅ |
| 4 | Crash recovery (leases + heartbeats) | ✅ |
| 5 | Retries with backoff + jitter, dead-letter pile | ✅ |
| 6 | Idempotency keys (no duplicate jobs from repeated requests) | ✅ |
| 7 | Crash demo, speed test, final docs | ⏳ |

## Quick start

Needs Node.js 22+ and Docker Desktop (running).

```bash
npm install
cp .env.example .env
npm run db:up      # start Postgres in Docker
npm run migrate    # create the tables
npm run dev        # API on http://localhost:3000
npm run worker:dev # a worker (in another terminal; start several if you like)
npm test           # run the tests
```

Try it (with `npm run dev` and `npm run worker:dev` running):

```bash
curl -i -X POST localhost:3000/jobs \
  -H 'content-type: application/json' \
  -d '{"type":"echo","payload":{"hi":1}}'
# HTTP/1.1 202 Accepted
# {"id":"3838…","status":"queued","statusUrl":"/jobs/3838…"}

curl localhost:3000/jobs/<id>              # one job's details: "succeeded", result {"hi":1}
curl 'localhost:3000/jobs?status=dead'     # the dead pile: jobs that failed 3 times
```

Send the same request twice safely: add `-H 'Idempotency-Key: order-1234'` to the `POST` above and run it twice. You get the same job id both times; the second reply has `idempotent-replayed: true`.

Watch retries: submit `{"type":"fail","payload":{}}` (a demo handler that always throws). The worker retries it after random, growing waits, then marks it `dead`. `GET /jobs/<id>` then shows all three errors under `errors`.

Watch crash recovery: submit a slow job (below), and while it runs, kill the worker with `pkill -9 -f worker-cli` (a forced kill; Ctrl+C would let it finish politely). Start `npm run worker:dev` again: within about 35 s its reaper reports `lost its worker (lease expired) → queued again`, and the job then succeeds on try 2.

```bash
curl -X POST localhost:3000/jobs -H 'content-type: application/json' \
  -d '{"type":"sleep","payload":{"ms":20000}}'
```

More detail in [How it works](docs/how-it-works.md).

## Docs

All written in plain language, each with a glossary.

- [PRD](docs/PRD.md): what we're building and why
- [Architecture](docs/architecture.md): the pieces and how they connect
- [Decisions](docs/decisions.md): every important choice, why we made it, and what we gave up
- [How it works](docs/how-it-works.md): step-by-step walk-throughs and what the tests prove

## License

[MIT](LICENSE)
