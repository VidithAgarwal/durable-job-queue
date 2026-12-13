import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Worker } from '../worker/worker.js';

/**
 * Small handlers for trying the queue by hand and for the demos.
 *
 *   echo          returns its payload unchanged
 *   sleep         waits payload.ms milliseconds (default 1000), to imitate slow work
 *   fail          always throws, to see retries and the dead state
 *   send-receipt  "sends" a receipt email, safely even if the job runs twice
 *
 * Why "safely even if the job runs twice" matters: the queue promises
 * at-least-once delivery (PRD §6.4). If a worker does the work and then dies
 * before recording "succeeded", another worker runs the job again. A handler
 * with an outside effect (sending an email, charging a card) must make that
 * second run harmless. That property is called idempotency.
 */
export function registerDemoHandlers(worker: Worker, pool: pg.Pool): Worker {
  return worker
    .register('echo', (payload) => payload)
    .register('sleep', async (payload) => {
      await sleep(clampMs((payload as { ms?: unknown }).ms, 1000));
      return { sleptMs: clampMs((payload as { ms?: unknown }).ms, 1000) };
    })
    .register('fail', (_payload, { attempt, maxAttempts }) => {
      throw new Error(`demo failure on try ${attempt} of ${maxAttempts}`);
    })
    .register('send-receipt', async (payload, { jobId }) => {
      const { email, workMs } = payload as { email?: unknown; workMs?: unknown };
      if (typeof email !== 'string' || !email.includes('@')) throw new Error('payload.email must be an email address');

      // The "outside effect", keyed by the job id. If this job already sent its
      // receipt on an earlier run, the database refuses a second row and nothing
      // is sent. A real email provider offers the same idea: pass the job id as
      // its idempotency key (D24, D26).
      const { rowCount } = await pool.query(
        `INSERT INTO demo_receipts (job_id, email) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING`,
        [jobId, email],
      );

      // The rest of the job's work, after the email went out. A crash here is
      // the dangerous case: the email is sent, but the job isn't marked done.
      await sleep(clampMs(workMs, 0));
      return { receipt: rowCount === 1 ? 'sent' : 'already sent on an earlier run' };
    });
}

/** A wait in ms from the payload, kept between 0 and 60 s. */
function clampMs(value: unknown, fallback: number): number {
  const ms = Number(value ?? fallback);
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 60_000) : fallback;
}
