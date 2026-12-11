import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { LEASE_EXPIRED_ERROR } from '../src/jobs/repository.js';
import { Worker } from '../src/worker/worker.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow, waitFor } from './helpers/jobs.js';

let pool: pg.Pool;
let cleanup: () => Promise<void>;
const workers: Worker[] = [];

beforeEach(async () => {
  ({ pool, cleanup } = await createMigratedPool({ max: 10 }));
});
afterEach(async () => {
  await Promise.all(workers.splice(0).map((w) => w.stop()));
  await cleanup();
});

/** A worker with short timings so the tests run in well under a second each. */
function newWorker(options: Partial<ConstructorParameters<typeof Worker>[0]> = {}): Worker {
  const worker = new Worker({ pool, pollIntervalMs: 5, leaseMs: 300, reapIntervalMs: 50, ...options });
  workers.push(worker);
  return worker;
}

describe('Heartbeat', () => {
  it('keeps renewing the lease, so a slow job is not taken away while it is still running', async () => {
    const id = await addJob(pool, 'slow');
    const slow = newWorker({ id: 'slow-worker', leaseMs: 300 }).register('slow', async () => {
      await sleep(1_000); // more than 3 leases long
      return 'done';
    });
    // A second worker running its reaper all the time, ready to pounce on an expired lease.
    const watcher = newWorker({ id: 'watcher', reapIntervalMs: 20 }).register('other', () => null);
    watcher.start();

    await slow.runOnce();

    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', result: 'done', attempts: 1, last_error: null });
  });

  it('when the lease is lost anyway, fires the abort signal and does not save the result', async () => {
    const id = await addJob(pool, 'stuck', {}, { maxAttempts: 3 });
    let abortedBecause: unknown = null;
    const worker = newWorker({ id: 'w1', leaseMs: 300 }).register('stuck', async (_p, { signal }) => {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
      abortedBecause = signal.reason;
      return 'too late';
    });

    const running = worker.runOnce();
    await waitFor(async () => (await getRow(pool, id)).status === 'running');
    // Simulate this worker freezing past its lease: expire it and let the reaper take the job.
    await pool.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    await newWorker({ id: 'reaper' }).register('x', () => null).reapOnce();
    await running; // the next heartbeat notices, aborts the handler, and runOnce finishes

    expect(String(abortedBecause)).toMatch(/lost the job lease/);
    expect(await getRow(pool, id)).toMatchObject({
      status: 'queued', // waiting for another try, not 'succeeded'
      result: null,
      last_error: LEASE_EXPIRED_ERROR,
    });
  });
});

describe('Reaper timer', () => {
  it('runs on its own and takes back jobs from a worker that went silent', async () => {
    // A job "claimed" by a worker that no longer exists, lease long gone.
    const id = await addJob(pool, 't');
    await pool.query(
      `UPDATE jobs SET status = 'running', locked_by = 'ghost', attempts = 1,
         lease_expires_at = now() - interval '1 minute' WHERE id = $1`,
      [id],
    );

    newWorker().register('t', () => 'rescued').start();

    await waitFor(async () => (await getRow(pool, id)).status === 'succeeded');
    expect(await getRow(pool, id)).toMatchObject({ result: 'rescued', attempts: 2, locked_by: null });
  });
});

describe('Graceful shutdown with a time limit', () => {
  it('stop() resolves true when the job in hand finishes in time', async () => {
    const id = await addJob(pool, 'quick');
    const worker = newWorker().register('quick', async () => {
      await sleep(100);
      return 'ok';
    });
    worker.start();
    await waitFor(async () => (await getRow(pool, id)).status === 'running');

    expect(await worker.stop()).toBe(true);
    expect((await getRow(pool, id)).status).toBe('succeeded');
  });

  it('gives up after shutdownTimeoutMs: aborts the handler, stops heartbeating, and another worker takes over', async () => {
    const id = await addJob(pool, 'hang');
    let sawAbort = false;
    const leaving = newWorker({ id: 'leaving', shutdownTimeoutMs: 200 }).register('hang', async (_p, { signal }) => {
      signal.addEventListener('abort', () => (sawAbort = true));
      await new Promise(() => {}); // never finishes, even when asked to stop
    });
    leaving.start();
    await waitFor(async () => (await getRow(pool, id)).status === 'running');

    const started = Date.now();
    expect(await leaving.stop()).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(sawAbort).toBe(true);

    // With no more heartbeats the lease runs out, and a fresh worker finishes the job.
    newWorker({ id: 'next' }).register('hang', () => 'finished by next').start();
    await waitFor(async () => (await getRow(pool, id)).status === 'succeeded');
    expect(await getRow(pool, id)).toMatchObject({ result: 'finished by next', attempts: 2 });
  });
});
