import type pg from 'pg';

/**
 * All SQL for jobs lives here. Routes call these functions and never write SQL
 * themselves, so the web layer and the database layer can change separately.
 *
 * Every query uses placeholders ($1, $2, ...) instead of pasting values into the
 * SQL text. The database receives the values separately, so a value like
 * "'; DROP TABLE jobs; --" is just text, never code. (That attack is called SQL injection.)
 */

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'dead'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

/** A job as the rest of the app sees it: camelCase names, dates as ISO strings. */
export interface Job {
  id: string;
  type: string;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  runAt: string;
  result: unknown;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

/** A row exactly as Postgres returns it: snake_case names, dates as Date objects. */
interface JobRow {
  id: string;
  type: string;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  max_attempts: number;
  run_at: Date;
  result: unknown;
  last_error: string | null;
  created_at: Date;
  updated_at: Date;
  completed_at: Date | null;
}

/** Only the columns the API exposes. Lease details stay internal. */
const COLUMNS = `id, type, payload, status, attempts, max_attempts, run_at,
  result, last_error, created_at, updated_at, completed_at`;

function toJob(row: JobRow): Job {
  return {
    id: row.id,
    type: row.type,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at.toISOString(),
    result: row.result,
    lastError: row.last_error,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
  };
}

export interface NewJob {
  type: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
}

export async function insertJob(pool: pg.Pool, job: NewJob): Promise<Job> {
  const { rows } = await pool.query<JobRow>(
    `INSERT INTO jobs (type, payload, max_attempts)
     VALUES ($1, $2::jsonb, COALESCE($3, 3))
     RETURNING ${COLUMNS}`,
    // JSON.stringify on purpose: the pg library would turn a JS array into a
    // Postgres array (not JSON), so we always hand it JSON text.
    [job.type, JSON.stringify(job.payload), job.maxAttempts ?? null],
  );
  return toJob(rows[0]!);
}

export async function findJob(pool: pg.Pool, id: string): Promise<Job | null> {
  const { rows } = await pool.query<JobRow>(`SELECT ${COLUMNS} FROM jobs WHERE id = $1`, [id]);
  return rows[0] ? toJob(rows[0]) : null;
}

export interface ListOptions {
  status?: JobStatus;
  limit: number;
}

/** Newest first. `status` is optional: without it, all jobs are listed. */
export async function listJobs(pool: pg.Pool, { status, limit }: ListOptions): Promise<Job[]> {
  // id breaks ties between jobs created in the same microsecond, so the order is always stable.
  const { rows } = status
    ? await pool.query<JobRow>(
        `SELECT ${COLUMNS} FROM jobs WHERE status = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
        [status, limit],
      )
    : await pool.query<JobRow>(
        `SELECT ${COLUMNS} FROM jobs ORDER BY created_at DESC, id DESC LIMIT $1`,
        [limit],
      );
  return rows.map(toJob);
}
