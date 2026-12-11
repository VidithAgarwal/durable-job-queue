/**
 * A worker that runs in its own process, for the crash test (test/crash.test.ts).
 *
 * It claims a 'long' job, prints "STARTED <job id>" so the test knows it is
 * mid-job, and then works "forever". The test then kills this process with
 * SIGKILL, the signal a program can't catch or clean up after, just like a
 * power cut or an out-of-memory kill.
 *
 * Settings come from environment variables: DATABASE_URL, SCHEMA, LEASE_MS.
 */
import pg from 'pg';
import { Worker } from '../../src/worker/worker.js';

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c search_path=${process.env.SCHEMA}`,
});

const worker = new Worker({ pool, id: 'doomed-worker', leaseMs: Number(process.env.LEASE_MS), pollIntervalMs: 10 });
worker.register('long', async (_payload, { jobId }) => {
  process.stdout.write(`STARTED ${jobId}\n`);
  await new Promise(() => {}); // never finishes: we'll be killed first
});
worker.start();
