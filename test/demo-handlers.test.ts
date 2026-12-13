import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { registerDemoHandlers } from '../src/examples/handlers.js';
import { Worker } from '../src/worker/worker.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow } from './helpers/jobs.js';

let pool: pg.Pool;
let cleanup: () => Promise<void>;
let worker: Worker;

beforeEach(async () => {
  ({ pool, cleanup } = await createMigratedPool());
  worker = registerDemoHandlers(new Worker({ pool, id: 'w', backoff: { baseMs: 0 } }), pool);
});
afterEach(async () => {
  await cleanup();
});

const receipts = async () => (await pool.query('SELECT job_id, email FROM demo_receipts')).rows;

describe('send-receipt: safe to run twice', () => {
  it('sends one receipt', async () => {
    const id = await addJob(pool, 'send-receipt', { email: 'ana@example.com' });
    await worker.runOnce();
    expect(await getRow(pool, id)).toMatchObject({ status: 'succeeded', result: { receipt: 'sent' } });
    expect(await receipts()).toEqual([{ job_id: id, email: 'ana@example.com' }]);
  });

  it('when the job runs again (as after a crash), no second receipt is sent', async () => {
    const id = await addJob(pool, 'send-receipt', { email: 'ana@example.com' });
    await worker.runOnce();
    // Simulate "the worker sent the email, then died before recording success":
    // the job is back in the queue and will run a second time.
    await pool.query(`UPDATE jobs SET status = 'queued', completed_at = NULL WHERE id = $1`, [id]);

    await worker.runOnce();

    expect(await getRow(pool, id)).toMatchObject({
      status: 'succeeded',
      attempts: 2,
      result: { receipt: 'already sent on an earlier run' },
    });
    expect(await receipts()).toHaveLength(1);
  });

  it('a payload without a proper email fails the job instead of sending anything', async () => {
    const id = await addJob(pool, 'send-receipt', { email: 'nope' }, { maxAttempts: 1 });
    await worker.runOnce();
    expect(await getRow(pool, id)).toMatchObject({ status: 'dead', last_error: expect.stringMatching(/email/) });
    expect(await receipts()).toEqual([]);
  });
});

describe('other demo handlers', () => {
  it('echo returns its payload; sleep reports how long it slept; fail always fails', async () => {
    const echo = await addJob(pool, 'echo', { hi: 1 });
    const nap = await addJob(pool, 'sleep', { ms: 5 });
    const boom = await addJob(pool, 'fail', {}, { maxAttempts: 1 });
    for (let i = 0; i < 3; i++) await worker.runOnce();
    expect((await getRow(pool, echo)).result).toEqual({ hi: 1 });
    expect((await getRow(pool, nap)).result).toEqual({ sleptMs: 5 });
    expect(await getRow(pool, boom)).toMatchObject({ status: 'dead', last_error: 'demo failure on try 1 of 1' });
  });
});
