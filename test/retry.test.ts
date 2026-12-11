import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { claimJob, failJob, LEASE_EXPIRED_ERROR, listJobErrors, reapExpiredLeases } from '../src/jobs/repository.js';
import { buildApp } from '../src/app.js';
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

const claim = (workerId = 'w1') => claimJob(pool, { workerId, types: ['t'], leaseMs: 30_000 });

describe('failJob: schedules the retry and records history, in one statement', () => {
  it('with tries left: queued, run_at pushed into the future by the delay, error added to history', async () => {
    const id = await addJob(pool, 't', {}, { maxAttempts: 3 });
    await claim('w1');

    const before = Date.now();
    const outcome = await failJob(pool, { id, workerId: 'w1', error: 'timeout', retryDelayMs: 5_000 });

    expect(outcome?.status).toBe('queued');
    const waitMs = outcome!.retryAt!.getTime() - before;
    expect(waitMs).toBeGreaterThan(4_000);
    expect(waitMs).toBeLessThan(6_000);
    expect((await getRow(pool, id)).run_at).toEqual(outcome!.retryAt);

    // Not claimable until then: workers only take jobs whose run_at has passed.
    expect(await claim('w2')).toBeNull();

    expect(await listJobErrors(pool, id)).toEqual([
      { attempt: 1, error: 'timeout', workerId: 'w1', at: expect.any(String) },
    ]);
  });

  it('on the last try: dead, no retry time, and the error is still recorded', async () => {
    const id = await addJob(pool, 't', {}, { maxAttempts: 1 });
    await claim('w1');

    expect(await failJob(pool, { id, workerId: 'w1', error: 'boom', retryDelayMs: 5_000 })).toEqual({
      status: 'dead',
      retryAt: null,
    });
    expect(await listJobErrors(pool, id)).toMatchObject([{ attempt: 1, error: 'boom' }]);
  });

  it('a stale worker (job no longer ours) changes nothing, and adds no history', async () => {
    const id = await addJob(pool, 't');
    await claim('w1');
    expect(await failJob(pool, { id, workerId: 'not-me', error: 'late' })).toBeNull();
    expect(await listJobErrors(pool, id)).toEqual([]);
    expect((await getRow(pool, id)).status).toBe('running');
  });
});

describe('Reaper and history', () => {
  it('records "lease expired" with the name of the worker that went silent', async () => {
    const id = await addJob(pool, 't');
    await claim('vanished-worker');
    await pool.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [id]);

    await reapExpiredLeases(pool);

    expect(await listJobErrors(pool, id)).toMatchObject([
      { attempt: 1, error: LEASE_EXPIRED_ERROR, workerId: 'vanished-worker' },
    ]);
  });
});

describe('Retries with backoff, end to end (the PRD Day 5 tests)', () => {
  it('a flaky handler fails twice, waits (with backoff) between tries, then succeeds; history shows both failures', async () => {
    const id = await addJob(pool, 'flaky', {}, { maxAttempts: 3 });
    const triedAt: number[] = [];
    // Base 200 ms: the wait after try 1 is random in [0, 200 ms), after try 2
    // in [0, 400 ms). Random, so we can only check the upper limits here; the
    // jitter test below checks that real waits are actually applied and spread.
    newWorker({ backoff: { baseMs: 200, capMs: 10_000 } })
      .register('flaky', (_p, { attempt }) => {
        triedAt.push(Date.now());
        if (attempt < 3) throw new Error(`service unavailable (try ${attempt})`);
        return 'ok';
      })
      .start();

    await waitFor(async () => (await getRow(pool, id)).status === 'succeeded');

    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', attempts: 3, result: 'ok', last_error: null });
    expect(triedAt).toHaveLength(3);
    // Each gap stays under its backoff limit (plus slack for polling and the database).
    expect(triedAt[1]! - triedAt[0]!).toBeLessThan(200 + 150);
    expect(triedAt[2]! - triedAt[1]!).toBeLessThan(400 + 150);

    // Succeeding clears last_error, but the history keeps every failure.
    expect(await listJobErrors(pool, id)).toMatchObject([
      { attempt: 1, error: 'service unavailable (try 1)' },
      { attempt: 2, error: 'service unavailable (try 2)' },
    ]);
  });

  it('an always-failing handler ends up dead after 3 tries, with all 3 errors in its history', async () => {
    const id = await addJob(pool, 'broken'); // default maxAttempts = 3
    let tries = 0;
    newWorker({ backoff: { baseMs: 50 } })
      .register('broken', () => {
        tries++;
        throw new Error('invalid email address');
      })
      .start();

    await waitFor(async () => (await getRow(pool, id)).status === 'dead');

    const row = await getRow(pool, id);
    expect(row).toMatchObject({ status: 'dead', attempts: 3, last_error: 'invalid email address' });
    expect(row.completed_at).toBeInstanceOf(Date);
    expect(tries).toBe(3);
    expect((await listJobErrors(pool, id)).map((e) => e.attempt)).toEqual([1, 2, 3]);

    // The "dead pile": dead jobs stay put for a human to look at, and are never claimed again.
    const app = buildApp({ pool });
    const dead = await app.inject({ method: 'GET', url: '/jobs?status=dead' });
    expect(dead.json().jobs.map((j: { id: string }) => j.id)).toEqual([id]);
    await app.close();
  });

  it('jitter spreads out retries: 50 jobs failing at the same moment get 50 different retry times', async () => {
    await pool.query(`INSERT INTO jobs (type, payload) SELECT 'down', '{}' FROM generate_series(1, 50)`);
    const worker = newWorker({ backoff: { baseMs: 10_000 } }).register('down', () => {
      throw new Error('the email service is down');
    });
    for (let i = 0; i < 50; i++) await worker.runOnce(); // every job fails once

    const { rows } = await pool.query<{ wait_ms: number }>(
      `SELECT extract(epoch FROM run_at - updated_at) * 1000 AS wait_ms FROM jobs WHERE status = 'queued'`,
    );
    const waits = rows.map((r) => Number(r.wait_ms));
    expect(waits).toHaveLength(50);
    expect(waits.every((w) => w >= 0 && w < 10_000)).toBe(true);
    // Without jitter they'd all be 10 s. With it, they spread over the whole 0–10 s window.
    expect(new Set(waits.map((w) => Math.round(w))).size).toBeGreaterThan(45);
    expect(Math.max(...waits) - Math.min(...waits)).toBeGreaterThan(5_000);
  });
});

describe('GET /jobs/:id shows the error history', () => {
  it('lists every failed try, oldest first; an empty list for a job that never failed', async () => {
    const failing = await addJob(pool, 't', {}, { maxAttempts: 2 });
    const fine = await addJob(pool, 't', {}, { runAt: '2999-01-01' });
    await claim('w1');
    await failJob(pool, { id: failing, workerId: 'w1', error: 'first problem' });
    await claim('w2');
    await failJob(pool, { id: failing, workerId: 'w2', error: 'second problem' });

    const app = buildApp({ pool });
    const res = await app.inject({ method: 'GET', url: `/jobs/${failing}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'dead',
      lastError: 'second problem',
      errors: [
        { attempt: 1, error: 'first problem', workerId: 'w1', at: expect.any(String) },
        { attempt: 2, error: 'second problem', workerId: 'w2', at: expect.any(String) },
      ],
    });
    expect((await app.inject({ method: 'GET', url: `/jobs/${fine}` })).json().errors).toEqual([]);
    await app.close();
  });
});

describe('job_errors table', () => {
  it('rejects a history row for a job that does not exist, and is deleted along with its job', async () => {
    await expect(
      pool.query(`INSERT INTO job_errors (job_id, attempt, error) VALUES (gen_random_uuid(), 1, 'x')`),
    ).rejects.toThrow(/foreign key/);

    const id = await addJob(pool, 't');
    await claim('w1');
    await failJob(pool, { id, workerId: 'w1', error: 'x' });
    await pool.query('DELETE FROM jobs WHERE id = $1', [id]);
    expect((await pool.query('SELECT count(*)::int AS n FROM job_errors')).rows[0].n).toBe(0);
  });
});

function newWorker(options: Partial<ConstructorParameters<typeof Worker>[0]> = {}): Worker {
  const worker = new Worker({ pool, pollIntervalMs: 5, maxPollIntervalMs: 20, ...options });
  workers.push(worker);
  return worker;
}
