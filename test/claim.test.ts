import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { claimJob, completeJob, failJob } from '../src/jobs/repository.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow } from './helpers/jobs.js';

let pool: pg.Pool;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ pool, cleanup } = await createMigratedPool());
});
afterEach(async () => {
  await cleanup();
});

describe('claimJob', () => {
  const claim = (types = ['t']) => claimJob(pool, { workerId: 'w1', types, leaseMs: 30_000 });

  it('claims the oldest ready job and marks it running, ours, with one attempt and a lease', async () => {
    const first = await addJob(pool, 't', { n: 1 }, { runAt: '2000-01-01' });
    await addJob(pool, 't', { n: 2 });

    const job = await claim();

    expect(job).toEqual({ id: first, type: 't', payload: { n: 1 }, attempt: 1, maxAttempts: 3 });
    const row = await getRow(pool, first);
    expect(row).toMatchObject({ status: 'running', locked_by: 'w1', attempts: 1 });
    // Lease ends about 30 s from now.
    const leaseLeftMs = row.lease_expires_at.getTime() - Date.now();
    expect(leaseLeftMs).toBeGreaterThan(25_000);
    expect(leaseLeftMs).toBeLessThan(35_000);
  });

  it('returns null when nothing is queued', async () => {
    expect(await claim()).toBeNull();
  });

  it('ignores jobs whose run_at is in the future', async () => {
    await addJob(pool, 't', {}, { runAt: '2999-01-01' });
    expect(await claim()).toBeNull();
  });

  it('only claims job types the worker can run', async () => {
    await addJob(pool, 'other');
    expect(await claim(['t'])).toBeNull();
    expect(await claim(['other'])).not.toBeNull();
  });

  it('never hands out the same job twice', async () => {
    await addJob(pool, 't');
    expect(await claim()).not.toBeNull();
    expect(await claim()).toBeNull(); // the only job is now running
  });

  it('SKIP LOCKED: skips a row another transaction has locked, instead of waiting for it', async () => {
    const lockedId = await addJob(pool, 't', {}, { runAt: '2000-01-01' });
    const freeId = await addJob(pool, 't');

    // Simulate another worker in the middle of claiming: hold a lock on the oldest job.
    const other = await pool.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT id FROM jobs WHERE id = $1 FOR UPDATE', [lockedId]);

      // Without SKIP LOCKED this would block until `other` finishes. With it, we
      // get the next job immediately.
      const job = await claim();
      expect(job?.id).toBe(freeId);
    } finally {
      await other.query('ROLLBACK');
      other.release();
    }
  });
});

describe('completeJob / failJob guard against stale workers', () => {
  it('does nothing when the job is no longer held by this worker', async () => {
    const id = await addJob(pool, 't');
    await claimJob(pool, { workerId: 'w1', types: ['t'], leaseMs: 30_000 });
    // Pretend w1's lease was lost and w2 took over (the reaper does this for real; see lease.test.ts).
    await pool.query(`UPDATE jobs SET locked_by = 'w2' WHERE id = $1`, [id]);

    expect(await completeJob(pool, { id, workerId: 'w1', result: 'late' })).toBe(false);
    expect(await failJob(pool, { id, workerId: 'w1', error: 'late' })).toBeNull();
    expect(await getRow(pool, id)).toMatchObject({ status: 'running', locked_by: 'w2', result: null });
  });
});
