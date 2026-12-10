import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';

/** Inserts a job straight into the table and returns its id. */
export async function addJob(
  pool: pg.Pool,
  type: string,
  payload: object = {},
  { maxAttempts = 3, runAt }: { maxAttempts?: number; runAt?: string } = {},
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO jobs (type, payload, max_attempts, run_at)
     VALUES ($1, $2, $3, COALESCE($4::timestamptz, now())) RETURNING id`,
    [type, JSON.stringify(payload), maxAttempts, runAt ?? null],
  );
  return rows[0]!.id;
}

export async function getRow(pool: pg.Pool, id: string) {
  const { rows } = await pool.query('SELECT * FROM jobs WHERE id = $1', [id]);
  return rows[0];
}

/** Polls `check` until it returns true, or fails after `timeoutMs`. */
export async function waitFor(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    await sleep(10);
  }
}
