import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { Worker } from '../src/worker/worker.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow, waitFor } from './helpers/jobs.js';

// 20 connections, so the concurrency test's 10 workers really run side by side.
const POOL_OPTS = { max: 20 };
let pool: pg.Pool;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ pool, cleanup } = await createMigratedPool(POOL_OPTS));
});
afterEach(async () => {
  await cleanup();
});

describe('Worker.runOnce', () => {
  let worker: Worker;
  beforeEach(() => {
    // No waiting between retries here, so a test can fail a job and retry it
    // straight away. Backoff timing has its own tests in test/retry.test.ts.
    worker = new Worker({ pool, id: 'test-worker', backoff: { baseMs: 0 } });
  });

  it('runs the handler with the payload and saves the result', async () => {
    const id = await addJob(pool, 'double', { n: 21 });
    const seen: unknown[] = [];
    worker.register('double', (payload, ctx) => {
      seen.push(ctx);
      return { answer: (payload as { n: number }).n * 2 };
    });

    expect(await worker.runOnce()).toBe(true);

    expect(seen).toEqual([{ jobId: id, attempt: 1, maxAttempts: 3, signal: expect.any(AbortSignal) }]);
    const row = await getRow(pool, id);
    expect(row).toMatchObject({
      status: 'succeeded',
      result: { answer: 42 },
      attempts: 1,
      locked_by: null,
      lease_expires_at: null,
      last_error: null,
    });
    expect(row.completed_at).toBeInstanceOf(Date);
  });

  it('saves null when the handler returns nothing', async () => {
    const id = await addJob(pool, 'noop');
    worker.register('noop', async () => {});
    await worker.runOnce();
    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', result: null });
  });

  it('returns false when there is nothing to do', async () => {
    worker.register('t', () => 1);
    expect(await worker.runOnce()).toBe(false);
  });

  it('on failure with tries left: records the error and puts the job back in the queue', async () => {
    const id = await addJob(pool, 'flaky', {}, { maxAttempts: 3 });
    worker.register('flaky', () => {
      throw new Error('service unavailable');
    });

    await worker.runOnce();

    expect(await getRow(pool, id)).toMatchObject({
      status: 'queued',
      attempts: 1,
      last_error: 'service unavailable',
      locked_by: null,
      lease_expires_at: null,
      completed_at: null,
    });
  });

  it('on failure of the last try: marks the job dead', async () => {
    const id = await addJob(pool, 'broken', {}, { maxAttempts: 2 });
    worker.register('broken', () => {
      throw new Error('always broken');
    });

    await worker.runOnce(); // try 1 → back to queued
    await worker.runOnce(); // try 2 → dead
    expect(await worker.runOnce()).toBe(false); // dead jobs are never claimed again

    const row = await getRow(pool, id);
    expect(row).toMatchObject({ status: 'dead', attempts: 2, last_error: 'always broken' });
    expect(row.completed_at).toBeInstanceOf(Date);
  });

  it('succeeds on a later try after failing earlier', async () => {
    const id = await addJob(pool, 'flaky');
    worker.register('flaky', (_p, { attempt }) => {
      if (attempt < 3) throw new Error(`fail ${attempt}`);
      return 'ok';
    });

    for (let i = 0; i < 3; i++) await worker.runOnce();

    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', attempts: 3, result: 'ok', last_error: null });
  });

  it('treats a result that cannot be saved as JSON as a failed try', async () => {
    const id = await addJob(pool, 'bigint');
    worker.register('bigint', () => ({ n: 10n }));
    await worker.runOnce();
    expect(await getRow(pool, id)).toMatchObject({ status: 'queued', last_error: expect.stringMatching(/BigInt/) });
  });

  it('refuses to run without handlers, and refuses duplicate handlers', async () => {
    await expect(worker.runOnce()).rejects.toThrow(/Register at least one handler/);
    worker.register('t', () => 1);
    expect(() => worker.register('t', () => 2)).toThrow(/already registered/);
  });
});

describe('Worker loop', () => {
  it('picks up jobs that arrive while it is running, and stop() waits for the job in hand', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const worker = new Worker({ pool, pollIntervalMs: 5 }).register('slow', async () => {
      await gate;
      return 'done';
    });

    worker.start();
    const id = await addJob(pool, 'slow'); // added after the worker started
    await waitFor(async () => (await getRow(pool, id)).status === 'running');

    const stopping = worker.stop();
    release(); // let the handler finish
    await stopping;

    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', result: 'done' });
    expect(worker.isRunning).toBe(false);
  });

  it('keeps going after a database error instead of crashing', async () => {
    const errors: string[] = [];
    const worker = new Worker({
      pool,
      pollIntervalMs: 5,
      logger: { info: () => {}, error: (m) => errors.push(m) },
    }).register('t', () => 'ok');

    await pool.query('ALTER TABLE jobs RENAME TO jobs_away'); // every claim now fails
    worker.start();
    await waitFor(async () => errors.length >= 2);
    await pool.query('ALTER TABLE jobs_away RENAME TO jobs'); // database "recovers"

    const id = await addJob(pool, 't');
    await waitFor(async () => (await getRow(pool, id)).status === 'succeeded');
    await worker.stop();
  });
});

describe('Concurrency: 10 workers, 500 jobs', () => {
  it('processes every job exactly once', async () => {
    const JOBS = 500;
    const WORKERS = 10;

    await pool.query(
      `INSERT INTO jobs (type, payload) SELECT 'count', jsonb_build_object('n', n) FROM generate_series(1, $1) n`,
      [JOBS],
    );

    // Every handler run is recorded here: job id → how many times it ran, and by whom.
    const runs = new Map<string, number>();
    const doneBy = new Map<string, number>();

    const workers = Array.from({ length: WORKERS }, (_, i) =>
      new Worker({ pool, id: `w${i}`, pollIntervalMs: 5 }).register('count', async (_payload, { jobId }) => {
        runs.set(jobId, (runs.get(jobId) ?? 0) + 1);
        doneBy.set(`w${i}`, (doneBy.get(`w${i}`) ?? 0) + 1);
        // A tiny random pause so workers overlap in time, like real work.
        await sleep(Math.random() * 2);
      }),
    );

    workers.forEach((w) => w.start());
    await waitFor(async () => {
      const { rows } = await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded'`);
      return rows[0].n === JOBS;
    }, 30_000);
    await Promise.all(workers.map((w) => w.stop()));

    // Every job ran, and none ran more than once.
    expect(runs.size).toBe(JOBS);
    expect([...runs.values()].every((count) => count === 1)).toBe(true);

    // The database agrees: all succeeded on the first try.
    const { rows } = await pool.query(
      `SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded' AND attempts = 1`,
    );
    expect(rows[0].n).toBe(JOBS);

    // The work was actually shared, not done by one worker while the others waited.
    expect(doneBy.size).toBeGreaterThan(1);
  });
});
