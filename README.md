# durable-job-queue

A job queue built from scratch on PostgreSQL, in TypeScript. It's a learning project to understand how background job systems (like BullMQ, Sidekiq or Amazon SQS) actually work inside.

> **What's a job queue?** It lets an app say "do this slow work later, in the background" instead of making the user wait. The app records the work as a *job* and replies immediately. Separate *worker* programs pick up jobs and run them.
>
> **What makes it durable?** Jobs are saved to the database, so none are lost even if a server or worker crashes. Every accepted job eventually finishes, or is clearly marked as failed with the reason.

## Status

🚧 **Day 0 of 7:** planning. The design is in the [PRD](docs/PRD.md).

| Day | Milestone | Status |
|---|---|---|
| 1 | Project setup (TypeScript, Postgres in Docker, tests, CI) | ⏳ |
| 2 | API: submit a job, check its status | ⏳ |
| 3 | Workers that safely claim jobs (no two workers on one job) | ⏳ |
| 4 | Crash recovery (leases + heartbeats) | ⏳ |
| 5 | Retries with backoff + jitter, dead-letter pile | ⏳ |
| 6 | Idempotency keys (no duplicate jobs from repeated requests) | ⏳ |
| 7 | Crash demo, speed test, final docs | ⏳ |

## Docs

- [PRD](docs/PRD.md): what we're building and why, in plain language, with a glossary
- `docs/architecture.md`, `docs/decisions.md`, `docs/how-it-works.md`: coming as the build progresses

## License

[MIT](LICENSE)
