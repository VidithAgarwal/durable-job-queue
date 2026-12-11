import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import {
  claimJob,
  completeJob,
  LEASE_EXPIRED_ERROR,
  reapExpiredLeases,
  renewLease,
} from '../src/jobs/repository.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow } from './helpers/jobs.js';

let pool: pg.Pool;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ pool, cleanup } = await createMigratedPool({ max: 10 }));
});
afterEach(async () => {
  await cleanup();
});

/** Claims the next 't' job as `workerId`. */
const claim = (workerId = 'w1', leaseMs = 30_000) => claimJob(pool, { workerId, types: ['t'], leaseMs });

/** Pretends a running job's lease ran out a while ago (instead of waiting for it). */
const expireLease = (id: string) =>
  pool.query(`UPDATE jobs SET lease_expires_at = now() - interval '1 minute' WHERE id = $1`, [id]);

describe('renewLease', () => {
  it('pushes the lease forward while the job is still ours', async () => {
    const id = await addJob(pool, 't');
    await claim('w1', 1_000); // a 1 s lease
    expect(await renewLease(pool, { id, workerId: 'w1', leaseMs: 60_000 })).toBe(true);
    const leaseLeftMs = (await getRow(pool, id)).lease_expires_at.getTime() - Date.now();
    expect(leaseLeftMs).toBeGreaterThan(55_000);
  });

  it('refuses when another worker holds the job', async () => {
    const id = await addJob(pool, 't');
    await claim('w1');
    expect(await renewLease(pool, { id, workerId: 'someone-else', leaseMs: 60_000 })).toBe(false);
  });

  it('refuses when the job is no longer running', async () => {
    const id = await addJob(pool, 't');
    await claim('w1');
    await completeJob(pool, { id, workerId: 'w1', result: null });
    expect(await renewLease(pool, { id, workerId: 'w1', leaseMs: 60_000 })).toBe(false);
  });
});

describe('reapExpiredLeases', () => {
  it('puts a job whose lease ran out back in the queue, with the error recorded', async () => {
    const id = await addJob(pool, 't', {}, { maxAttempts: 3 });
    await claim('w1');
    await expireLease(id);

    expect(await reapExpiredLeases(pool)).toEqual({ requeued: [id], dead: [] });
    const row = await getRow(pool, id);
    expect(row).toMatchObject({
      status: 'queued',
      attempts: 1, // the crashed try still counts
      last_error: LEASE_EXPIRED_ERROR,
      locked_by: null,
      lease_expires_at: null,
      completed_at: null,
    });
    // ...and any worker can claim it again straight away.
    expect(await claim('w2')).toMatchObject({ id, attempt: 2 });
  });

  it('marks the job dead if that was its last try (so a job that keeps crashing workers stops)', async () => {
    const id = await addJob(pool, 't', {}, { maxAttempts: 1 });
    await claim('w1');
    await expireLease(id);

    expect(await reapExpiredLeases(pool)).toEqual({ requeued: [], dead: [id] });
    const row = await getRow(pool, id);
    expect(row).toMatchObject({ status: 'dead', last_error: LEASE_EXPIRED_ERROR, locked_by: null });
    expect(row.completed_at).toBeInstanceOf(Date);
  });

  it('leaves alone running jobs whose lease is still valid, and jobs that are not running', async () => {
    const running = await addJob(pool, 't');
    await claim('w1');
    const queued = await addJob(pool, 't', {}, { runAt: '2999-01-01' });

    expect(await reapExpiredLeases(pool)).toEqual({ requeued: [], dead: [] });
    expect((await getRow(pool, running)).status).toBe('running');
    expect((await getRow(pool, queued)).status).toBe('queued');
  });

  it('the old worker can no longer save its result after the reaper took the job back', async () => {
    const id = await addJob(pool, 't');
    await claim('w1');
    await expireLease(id);
    await reapExpiredLeases(pool);

    expect(await completeJob(pool, { id, workerId: 'w1', result: 'late' })).toBe(false);
    expect((await getRow(pool, id)).result).toBeNull();
  });

  it('handles at most `limit` jobs per pass; the next pass gets the rest', async () => {
    for (let i = 0; i < 5; i++) {
      const id = await addJob(pool, 't');
      await claim(`w${i}`);
      await expireLease(id);
    }
    expect((await reapExpiredLeases(pool, { limit: 3 })).requeued).toHaveLength(3);
    expect((await reapExpiredLeases(pool, { limit: 3 })).requeued).toHaveLength(2);
  });

  it('several reapers running at once split the work: each expired job is reaped exactly once', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const id = await addJob(pool, 't');
      await claim(`w${i}`);
      await expireLease(id);
      ids.push(id);
    }

    const passes = await Promise.all(Array.from({ length: 4 }, () => reapExpiredLeases(pool, { limit: 15 })));
    // Keep reaping until nothing is left, like the timers would.
    for (let more = true; more; ) {
      const extra = await reapExpiredLeases(pool);
      passes.push(extra);
      more = extra.requeued.length > 0;
    }

    const reaped = passes.flatMap((p) => p.requeued);
    expect(reaped).toHaveLength(ids.length); // no job reaped twice
    expect(new Set(reaped)).toEqual(new Set(ids)); // and none missed
  });
});
