import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { createMigratedPool } from './helpers/app.js';

describe('migration 001: jobs table', () => {
  let pool: pg.Pool;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ pool, cleanup } = await createMigratedPool());
  });
  afterEach(async () => {
    await cleanup();
  });

  it('fills in sensible defaults for a new job', async () => {
    const { rows } = await pool.query(
      `INSERT INTO jobs (type, payload) VALUES ('send-email', '{"to":"a@b.c"}') RETURNING *`,
    );
    const job = rows[0];

    expect(job.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(job.status).toBe('queued');
    expect(job.attempts).toBe(0);
    expect(job.max_attempts).toBe(3);
    expect(job.payload).toEqual({ to: 'a@b.c' });
    expect(job.run_at).toBeInstanceOf(Date);
    expect(job.locked_by).toBeNull();
    expect(job.lease_expires_at).toBeNull();
    expect(job.completed_at).toBeNull();
  });

  it('rejects a status that is not one of the four allowed ones', async () => {
    await expect(
      pool.query(`INSERT INTO jobs (type, payload, status) VALUES ('t', '{}', 'paused')`),
    ).rejects.toThrow(/jobs_status_check/);
  });

  it.each([0, 26])('rejects max_attempts = %i', async (max) => {
    await expect(
      pool.query(`INSERT INTO jobs (type, payload, max_attempts) VALUES ('t', '{}', $1)`, [max]),
    ).rejects.toThrow(/jobs_max_attempts_check/);
  });

  it('refuses two jobs with the same idempotency key, but allows many with none', async () => {
    await pool.query(`INSERT INTO jobs (type, payload, idempotency_key) VALUES ('t', '{}', 'order-42')`);
    await expect(
      pool.query(`INSERT INTO jobs (type, payload, idempotency_key) VALUES ('t', '{}', 'order-42')`),
    ).rejects.toThrow(/duplicate key/);

    // NULL never equals NULL in SQL, so jobs without a key never clash.
    await pool.query(`INSERT INTO jobs (type, payload) VALUES ('t', '{}'), ('t', '{}')`);
  });

  it('creates the indexes the API, workers and reaper will rely on', async () => {
    const { rows } = await pool.query<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE tablename = 'jobs' AND schemaname = current_schema()`,
    );
    expect(rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining(['jobs_claimable_idx', 'jobs_lease_idx', 'jobs_status_created_idx']),
    );
  });
});
