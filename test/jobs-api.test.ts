import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { createTestApp } from './helpers/app.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let app: FastifyInstance;
let pool: pg.Pool;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  ({ app, pool, cleanup } = await createTestApp());
});
afterEach(async () => {
  await cleanup();
});

/** Sends POST /jobs and returns the reply. */
function submit(body: unknown) {
  return app.inject({ method: 'POST', url: '/jobs', payload: body as object });
}

describe('POST /jobs', () => {
  it('accepts a job: 202, id, status, statusUrl and a Location header', async () => {
    const res = await submit({ type: 'send-email', payload: { to: 'a@example.com' } });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body.id).toMatch(UUID);
    expect(body).toEqual({ id: body.id, status: 'queued', statusUrl: `/jobs/${body.id}` });
    expect(res.headers.location).toBe(`/jobs/${body.id}`);
  });

  it('saves the job in the database with default settings', async () => {
    const { id } = (await submit({ type: 'resize-image', payload: { w: 100, tags: ['a'] } })).json();

    const { rows } = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
    expect(rows[0]).toMatchObject({
      type: 'resize-image',
      payload: { w: 100, tags: ['a'] }, // nested arrays survive as JSON
      status: 'queued',
      attempts: 0,
      max_attempts: 3,
    });
  });

  it('uses maxAttempts when given', async () => {
    const { id } = (await submit({ type: 't', payload: {}, maxAttempts: 7 })).json();
    const { rows } = await pool.query('SELECT max_attempts FROM jobs WHERE id = $1', [id]);
    expect(rows[0].max_attempts).toBe(7);
  });

  it.each([
    ['type is missing', { payload: {} }],
    ['payload is missing', { type: 't' }],
    ['type is empty', { type: '', payload: {} }],
    ['type has spaces', { type: 'send email', payload: {} }],
    ['type is too long', { type: 'x'.repeat(101), payload: {} }],
    ['payload is not an object', { type: 't', payload: [1, 2] }],
    ['maxAttempts is 0', { type: 't', payload: {}, maxAttempts: 0 }],
    ['maxAttempts is too big', { type: 't', payload: {}, maxAttempts: 26 }],
    ['maxAttempts is not a whole number', { type: 't', payload: {}, maxAttempts: 2.5 }],
    ['there is an unknown field', { type: 't', payload: {}, maxAttempt: 5 }],
  ])('rejects with 400 when %s, and saves nothing', async (_why, body) => {
    const res = await submit(body);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM jobs');
    expect(rows[0].n).toBe(0);
  });

  it('rejects a body that is not valid JSON', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/jobs',
      headers: { 'content-type': 'application/json' },
      payload: '{"type": "t", ',
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /jobs/:id', () => {
  it('returns the full job', async () => {
    const { id } = (await submit({ type: 'send-email', payload: { to: 'a@example.com' } })).json();

    const res = await app.inject({ method: 'GET', url: `/jobs/${id}` });

    expect(res.statusCode).toBe(200);
    const job = res.json();
    expect(job).toMatchObject({
      id,
      type: 'send-email',
      payload: { to: 'a@example.com' },
      status: 'queued',
      attempts: 0,
      maxAttempts: 3,
      result: null,
      lastError: null,
      completedAt: null,
    });
    expect(new Date(job.createdAt).toISOString()).toBe(job.createdAt); // ISO 8601 timestamps
    // Internal lease details are not part of the API.
    expect(job).not.toHaveProperty('lockedBy');
    expect(job).not.toHaveProperty('locked_by');
  });

  it('returns 404 for a job that does not exist', async () => {
    const res = await app.inject({ method: 'GET', url: '/jobs/00000000-0000-4000-8000-000000000000' });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ statusCode: 404, error: 'Not Found' });
  });

  it('returns 400 (not a database error) when the id is not a UUID', async () => {
    const res = await app.inject({ method: 'GET', url: '/jobs/not-a-uuid' });
    expect(res.statusCode).toBe(400);
  });
});

describe('GET /jobs', () => {
  /** Creates jobs via the API, then moves some to other statuses directly in SQL
   *  (workers will do that from Day 3 on). Returns ids in creation order. */
  async function seed(statuses: string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, status] of statuses.entries()) {
      const { id } = (await submit({ type: `job-${i}`, payload: { i } })).json();
      await pool.query('UPDATE jobs SET status = $1 WHERE id = $2', [status, id]);
      ids.push(id);
    }
    return ids;
  }

  it('filters by status, newest first', async () => {
    const ids = await seed(['queued', 'dead', 'queued', 'dead', 'succeeded']);

    const res = await app.inject({ method: 'GET', url: '/jobs?status=dead' });

    expect(res.statusCode).toBe(200);
    const jobs = res.json().jobs as { id: string; status: string }[];
    expect(jobs.map((j) => j.id)).toEqual([ids[3], ids[1]]);
    expect(jobs.every((j) => j.status === 'dead')).toBe(true);
  });

  it('lists every job when no status is given', async () => {
    await seed(['queued', 'running', 'succeeded']);
    const res = await app.inject({ method: 'GET', url: '/jobs' });
    expect(res.json().jobs).toHaveLength(3);
  });

  it('returns an empty list, not an error, when nothing matches', async () => {
    const res = await app.inject({ method: 'GET', url: '/jobs?status=running' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ jobs: [] });
  });

  it('respects limit', async () => {
    const ids = await seed(['queued', 'queued', 'queued']);
    const res = await app.inject({ method: 'GET', url: '/jobs?status=queued&limit=2' });
    expect(res.json().jobs.map((j: { id: string }) => j.id)).toEqual([ids[2], ids[1]]);
  });

  it.each([
    ['an unknown status', '/jobs?status=paused'],
    ['limit 0', '/jobs?limit=0'],
    ['limit over 100', '/jobs?limit=101'],
    ['a non-numeric limit', '/jobs?limit=lots'],
    ['an unknown query parameter', '/jobs?state=dead'],
  ])('rejects %s with 400', async (_why, url) => {
    const res = await app.inject({ method: 'GET', url });
    expect(res.statusCode).toBe(400);
  });
});

describe('Error replies', () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  beforeEach(async () => {
    ctx = await createTestApp();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it('an unexpected error gives a plain 500 that reveals nothing about the database', async () => {
    await ctx.pool.query('ALTER TABLE jobs RENAME TO jobs_gone'); // every job query now fails
    const res = await ctx.app.inject({ method: 'POST', url: '/jobs', payload: { type: 't', payload: {} } });

    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      statusCode: 500,
      error: 'Internal Server Error',
      message: 'Something went wrong on our side.',
    });
    expect(res.body).not.toMatch(/jobs|relation|does not exist/);
  });

  it('a mistake by the caller (400) still explains what to fix', async () => {
    const res = await ctx.app.inject({ method: 'POST', url: '/jobs', payload: { payload: {} } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      statusCode: 400,
      error: 'Bad Request',
      message: expect.stringMatching(/must have required property 'type'/),
    });
  });
});
