import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../src/app.js';
import { createMigratedPool } from './helpers/app.js';

let app: FastifyInstance;
let pool: pg.Pool;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  // 20 connections, so 20 simultaneous requests really reach Postgres at the same time.
  ({ pool, cleanup } = await createMigratedPool({ max: 20 }));
  app = buildApp({ pool });
  await app.ready();
});
afterEach(async () => {
  await app.close();
  await cleanup();
});

function post(body: object, key?: string) {
  return app.inject({
    method: 'POST',
    url: '/jobs',
    headers: key === undefined ? {} : { 'idempotency-key': key },
    payload: body,
  });
}

async function countJobs(): Promise<number> {
  return (await pool.query('SELECT count(*)::int AS n FROM jobs')).rows[0].n;
}

const order = { type: 'send-email', payload: { to: 'a@example.com', template: 'receipt' } };

describe('POST /jobs with an Idempotency-Key', () => {
  it('without a key, every request creates a new job (as before)', async () => {
    await post(order);
    await post(order);
    expect(await countJobs()).toBe(2);
  });

  it('the first request creates the job; a repeat returns the same job, marked as replayed', async () => {
    const first = await post(order, 'order-42');
    const again = await post(order, 'order-42');

    expect(first.statusCode).toBe(202);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    expect(again.statusCode).toBe(202);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.json()).toEqual(first.json()); // same id, status and statusUrl
    expect(again.headers.location).toBe(first.headers.location);
    expect(await countJobs()).toBe(1);
  });

  it('the key is shown on the job', async () => {
    const { id } = (await post(order, 'order-42')).json();
    expect((await app.inject({ method: 'GET', url: `/jobs/${id}` })).json().idempotencyKey).toBe('order-42');
  });

  it('a repeat counts as "the same request" even if the payload keys are in another order', async () => {
    await post({ type: 't', payload: { a: 1, b: { c: 2, d: 3 } } }, 'k');
    const again = await post({ type: 't', payload: { b: { d: 3, c: 2 }, a: 1 } }, 'k');
    expect(again.statusCode).toBe(202);
    expect(again.headers['idempotent-replayed']).toBe('true');
  });

  it('leaving out maxAttempts is the same request as sending the default (3)', async () => {
    await post({ ...order }, 'k');
    expect((await post({ ...order, maxAttempts: 3 }, 'k')).headers['idempotent-replayed']).toBe('true');
  });

  it('a repeat after the job has finished reports its current status', async () => {
    const { id } = (await post(order, 'k')).json();
    await pool.query(`UPDATE jobs SET status = 'succeeded' WHERE id = $1`, [id]);
    expect((await post(order, 'k')).json()).toMatchObject({ id, status: 'succeeded' });
  });

  it.each([
    ['payload', { ...order, payload: { to: 'someone-else@example.com', template: 'receipt' } }],
    ['type', { ...order, type: 'send-sms' }],
    ['maxAttempts', { ...order, maxAttempts: 5 }],
  ])('the same key with a different %s is refused with 422, and nothing new is saved', async (_what, changed) => {
    const first = await post(order, 'order-42');
    const res = await post(changed, 'order-42');

    expect(res.statusCode).toBe(422);
    expect(res.json().message).toMatch(/already used for a different request/);
    // It doesn't leak the other job's id: knowing a key shouldn't unlock someone's job.
    expect(res.body).not.toContain(first.json().id);
    expect(await countJobs()).toBe(1);
  });

  it.each([
    ['empty', ''],
    ['too long (256 characters)', 'x'.repeat(256)],
    ['containing a space', 'order 42'],
  ])('rejects a key that is %s with 400', async (_what, key) => {
    const res = await post(order, key);
    expect(res.statusCode).toBe(400);
    expect(await countJobs()).toBe(0);
  });

  it('accepts a 255-character key and typical formats (UUIDs, colons, dots)', async () => {
    for (const key of ['x'.repeat(255), '3f2504e0-4f89-11d3-9a0c-0305e82c3301', 'checkout:2026.12.12/42']) {
      expect((await post(order, key)).statusCode).toBe(202);
    }
  });
});

describe('Concurrency: the database decides, so racing requests are safe', () => {
  // Open all 20 connections BEFORE the race. Otherwise the first request runs on
  // the one connection already open, while the other 19 are still logging in to
  // Postgres, and it finishes before they even start: no real race, and a naive
  // "check first, then insert" version would wrongly pass. (We found this by
  // breaking the code on purpose: see docs/how-it-works.md, Day 6 tests.)
  beforeEach(async () => {
    await Promise.all(Array.from({ length: 20 }, () => pool.query('SELECT pg_sleep(0.05)')));
  });

  it('20 identical requests sent at the same moment create exactly 1 job (PRD Day 6 test)', async () => {
    const responses = await Promise.all(Array.from({ length: 20 }, () => post(order, 'black-friday-order-9001')));

    expect(responses.map((r) => r.statusCode)).toEqual(Array(20).fill(202));
    const ids = new Set(responses.map((r) => r.json().id));
    expect(ids.size).toBe(1); // everyone got the same job
    expect(await countJobs()).toBe(1); // and only one exists
    // Exactly one request created it; the other 19 were told they're repeats.
    expect(responses.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(19);
  });

  it('10 different requests racing for one key: exactly one wins, the other 9 get 422', async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, (_, i) => post({ type: 't', payload: { n: i } }, 'contested')),
    );

    expect(responses.filter((r) => r.statusCode === 202)).toHaveLength(1);
    expect(responses.filter((r) => r.statusCode === 422)).toHaveLength(9);
    expect(await countJobs()).toBe(1);
  });
});
