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
  /** The caller's Idempotency-Key, if they sent one. */
  idempotencyKey: string | null;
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
  idempotency_key: string | null;
}

/** Only the columns the API exposes. Lease details stay internal. */
const COLUMNS = `id, type, payload, status, attempts, max_attempts, run_at,
  result, last_error, created_at, updated_at, completed_at, idempotency_key`;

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
    idempotencyKey: row.idempotency_key,
  };
}

export interface NewJob {
  type: string;
  payload: Record<string, unknown>;
  maxAttempts?: number;
  /**
   * Optional key chosen by the caller (e.g. an order number). Sending the same
   * key again returns the job it created the first time instead of a new one.
   */
  idempotencyKey?: string;
}

/**
 * What insertJob did:
 *  - 'created':  a new job was saved;
 *  - 'existing': the idempotency key was used before, for the same request,
 *                so this is a repeat; here's the job from the first time;
 *  - 'conflict': the key was used before for a DIFFERENT request (another
 *                type, payload or maxAttempts); that's a mistake by the
 *                caller, and nothing was saved.
 */
export type InsertOutcome =
  | { kind: 'created'; job: Job }
  | { kind: 'existing'; job: Job }
  | { kind: 'conflict'; job: Job };

/**
 * Saves a new job, or, if the idempotency key was already used, finds the job
 * that key created (D24).
 *
 * Step 1: INSERT ... ON CONFLICT (idempotency_key) DO NOTHING.
 *   The UNIQUE rule on idempotency_key is enforced by the database itself,
 *   even for two requests arriving in the same instant: if two inserts with
 *   the same key race, the second one WAITS for the first to finish, then
 *   sees the conflict and does nothing. So at most one job per key, ever.
 *   (Jobs without a key never conflict: NULLs don't count as equal.)
 *
 * Step 2, only if nothing was inserted: fetch the job that owns the key, and
 *   ask Postgres whether it matches this request. Comparing in SQL means JSONB
 *   equality, which ignores key order: {"a":1,"b":2} equals {"b":2,"a":1}.
 *
 * Why not "check first, then insert"? Two requests could both check, both
 * see "no job yet", and both insert. That's a race condition (PRD §5.6).
 */
export async function insertJob(pool: pg.Pool, job: NewJob): Promise<InsertOutcome> {
  // JSON.stringify on purpose: the pg library would turn a JS array into a
  // Postgres array (not JSON), so we always hand it JSON text.
  const payload = JSON.stringify(job.payload);
  const maxAttempts = job.maxAttempts ?? null;
  const key = job.idempotencyKey ?? null;

  const inserted = await pool.query<JobRow>(
    `INSERT INTO jobs (type, payload, max_attempts, idempotency_key)
     VALUES ($1, $2::jsonb, COALESCE($3, 3), $4)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING ${COLUMNS}`,
    [job.type, payload, maxAttempts, key],
  );
  if (inserted.rows[0]) return { kind: 'created', job: toJob(inserted.rows[0]) };

  // Nothing inserted, so the key is taken. A new statement sees the winner's
  // committed row (Postgres's default "read committed" isolation).
  const existing = await pool.query<JobRow & { same_request: boolean }>(
    `SELECT ${COLUMNS},
            (type = $2 AND payload = $3::jsonb AND max_attempts = COALESCE($4, 3)) AS same_request
     FROM jobs WHERE idempotency_key = $1`,
    [key, job.type, payload, maxAttempts],
  );
  const row = existing.rows[0];
  // Can't happen today (jobs are never deleted), but fail loudly if it ever does.
  if (!row) throw new Error(`Idempotency key "${key}" conflicted, but no job has it.`);
  return { kind: row.same_request ? 'existing' : 'conflict', job: toJob(row) };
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

// ---------------------------------------------------------------------------
// Worker queries (Day 3). Each one is a single SQL statement, so each change of
// state happens all at once or not at all.
// ---------------------------------------------------------------------------

/** What a worker gets when it claims a job: just enough to run it. */
export interface ClaimedJob {
  id: string;
  type: string;
  payload: unknown;
  /** Which try this is, counting from 1. */
  attempt: number;
  maxAttempts: number;
}

/**
 * Claims the oldest job that is ready to run, or returns null if there is none.
 *
 * The inner SELECT finds a candidate and locks its row (FOR UPDATE). SKIP LOCKED
 * means: if another worker has already locked a row, don't wait for it, just move
 * on to the next one. So two workers can never claim the same job, and they never
 * queue up behind each other.
 *
 * The outer UPDATE then marks the job as ours in the same statement:
 * status 'running', our worker id, one more attempt, and a lease (how long we
 * may hold it before others assume we crashed; see renewLease and the reaper below).
 */
export async function claimJob(
  pool: pg.Pool,
  { workerId, types, leaseMs }: { workerId: string; types: string[]; leaseMs: number },
): Promise<ClaimedJob | null> {
  const { rows } = await pool.query<{
    id: string;
    type: string;
    payload: unknown;
    attempts: number;
    max_attempts: number;
  }>(
    `WITH next AS (
       SELECT id FROM jobs
       WHERE status = 'queued' AND run_at <= now() AND type = ANY($2::text[])
       ORDER BY run_at, id
       LIMIT 1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE jobs SET
       status           = 'running',
       locked_by        = $1,
       lease_expires_at = now() + make_interval(secs => $3::double precision / 1000),
       attempts         = jobs.attempts + 1,
       updated_at       = now()
     FROM next
     WHERE jobs.id = next.id
     RETURNING jobs.id, jobs.type, jobs.payload, jobs.attempts, jobs.max_attempts`,
    [workerId, types, leaseMs],
  );
  const row = rows[0];
  return row
    ? { id: row.id, type: row.type, payload: row.payload, attempt: row.attempts, maxAttempts: row.max_attempts }
    : null;
}

/**
 * Marks a job as succeeded and saves its result.
 *
 * The WHERE clause checks the job is STILL running AND still ours. If it isn't
 * (say our lease ran out and another worker took over), nothing changes and we
 * return false. This "check the state you expect while you update" pattern is
 * called a guarded update, a form of optimistic concurrency control.
 */
export async function completeJob(
  pool: pg.Pool,
  { id, workerId, result }: { id: string; workerId: string; result: unknown },
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET
       status = 'succeeded', result = $3::jsonb, last_error = NULL,
       locked_by = NULL, lease_expires_at = NULL,
       completed_at = now(), updated_at = now()
     WHERE id = $1 AND status = 'running' AND locked_by = $2`,
    [id, workerId, JSON.stringify(result ?? null)],
  );
  return rowCount === 1;
}

/** What failJob decided. */
export interface FailOutcome {
  status: 'queued' | 'dead';
  /** When the retry may start (status 'queued'), or null if the job is dead. */
  retryAt: Date | null;
}

/**
 * Records a failed try, in ONE statement that does three things:
 *  1. if tries are left: back to 'queued', with run_at pushed `retryDelayMs`
 *     into the future, so no worker claims it before then (Day 5's backoff);
 *  2. if that was the last try: 'dead', finished for good;
 *  3. adds a row to job_errors, the job's error history.
 *
 * Steps 1–2 are an UPDATE and step 3 is an INSERT, chained with WITH (a
 * "data-modifying CTE"). Being one statement, they all happen or none do:
 * there's never a failure without its history row, or the other way round.
 *
 * Guarded like completeJob: returns null (and changes nothing, history
 * included) if the job is no longer running or no longer ours.
 */
export async function failJob(
  pool: pg.Pool,
  { id, workerId, error, retryDelayMs = 0 }: { id: string; workerId: string; error: string; retryDelayMs?: number },
): Promise<FailOutcome | null> {
  const { rows } = await pool.query<{ status: 'queued' | 'dead'; run_at: Date }>(
    `WITH failed AS (
       UPDATE jobs SET
         status       = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'queued' END,
         run_at       = CASE WHEN attempts >= max_attempts THEN run_at
                             ELSE now() + make_interval(secs => $4::double precision / 1000) END,
         last_error   = $3,
         locked_by    = NULL, lease_expires_at = NULL,
         completed_at = CASE WHEN attempts >= max_attempts THEN now() END,
         updated_at   = now()
       WHERE id = $1 AND status = 'running' AND locked_by = $2
       RETURNING id, status, attempts, run_at
     ), history AS (
       INSERT INTO job_errors (job_id, attempt, error, worker_id)
       SELECT id, attempts, $3, $2 FROM failed
     )
     SELECT status, run_at FROM failed`,
    [id, workerId, error, retryDelayMs],
  );
  const row = rows[0];
  if (!row) return null;
  return { status: row.status, retryAt: row.status === 'queued' ? row.run_at : null };
}

/** One entry in a job's error history. */
export interface JobError {
  attempt: number;
  error: string;
  /** The worker that was running the try, if known. */
  workerId: string | null;
  at: string;
}

/** A job's error history, oldest first. Empty if it never failed. */
export async function listJobErrors(pool: pg.Pool, jobId: string): Promise<JobError[]> {
  const { rows } = await pool.query<{ attempt: number; error: string; worker_id: string | null; created_at: Date }>(
    `SELECT attempt, error, worker_id, created_at FROM job_errors WHERE job_id = $1 ORDER BY id`,
    [jobId],
  );
  return rows.map((r) => ({ attempt: r.attempt, error: r.error, workerId: r.worker_id, at: r.created_at.toISOString() }));
}

// ---------------------------------------------------------------------------
// Leases (Day 4): how the queue notices a worker has died.
//
// A crashed program can't announce "I crashed", so we detect crashes by
// silence. While a worker runs a job, it keeps pushing its lease forward
// (a heartbeat). If the heartbeats stop, the lease runs out, and the reaper
// hands the job to someone else.
// ---------------------------------------------------------------------------

/**
 * Pushes a job's lease forward: "I'm still working on this, give me another leaseMs."
 *
 * A guarded update like completeJob: it only works if the job is still running
 * AND still ours. Returns false if we've lost it (the lease ran out and the
 * reaper took it back), which tells the worker to give up on the job.
 */
export async function renewLease(
  pool: pg.Pool,
  { id, workerId, leaseMs }: { id: string; workerId: string; leaseMs: number },
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `UPDATE jobs SET
       lease_expires_at = now() + make_interval(secs => $3::double precision / 1000),
       updated_at       = now()
     WHERE id = $1 AND status = 'running' AND locked_by = $2`,
    [id, workerId, leaseMs],
  );
  return rowCount === 1;
}

/** What one reaper pass did. */
export interface ReapResult {
  /** Jobs put back in the queue for another try. */
  requeued: string[];
  /** Jobs that had used up all their tries, so they were marked dead. */
  dead: string[];
}

/** The error recorded on a job whose worker went silent. */
export const LEASE_EXPIRED_ERROR = 'lease expired: the worker stopped sending heartbeats (it probably crashed)';

/**
 * The reaper: finds running jobs whose lease has run out and takes them back.
 *
 * Each job goes back to 'queued' (a crash counts as a failed try, because the
 * try was already counted when the job was claimed), or to 'dead' if that was
 * its last try. Otherwise a job that crashes its worker every time would loop
 * forever. This is the "poison pill" problem.
 *
 * It also adds a row to the error history, naming the worker that went silent.
 *
 * No backoff here: the job already sat idle for a whole lease (30 s by default)
 * before the reaper could take it, which is a longer wait than the first
 * few backoff steps (D22).
 *
 * Every worker runs the reaper now and then, so several may run it at the same
 * moment. FOR UPDATE SKIP LOCKED makes them split the expired jobs between them
 * instead of fighting over the same rows, exactly like claiming (D14).
 *
 * `limit` caps how many jobs one pass handles, so one pass stays short even
 * after a big outage. The next pass picks up the rest.
 */
export async function reapExpiredLeases(pool: pg.Pool, { limit = 100 }: { limit?: number } = {}): Promise<ReapResult> {
  const { rows } = await pool.query<{ id: string; status: 'queued' | 'dead' }>(
    `WITH expired AS (
       SELECT id, locked_by FROM jobs
       WHERE status = 'running' AND lease_expires_at < now()
       ORDER BY lease_expires_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ), reaped AS (
       UPDATE jobs SET
         status           = CASE WHEN jobs.attempts >= jobs.max_attempts THEN 'dead' ELSE 'queued' END,
         run_at           = now(),
         last_error       = $2,
         locked_by        = NULL,
         lease_expires_at = NULL,
         completed_at     = CASE WHEN jobs.attempts >= jobs.max_attempts THEN now() END,
         updated_at       = now()
       FROM expired
       WHERE jobs.id = expired.id
       -- expired.locked_by is the value from BEFORE this update: the worker that went silent.
       RETURNING jobs.id, jobs.status, jobs.attempts, expired.locked_by AS worker_id
     ), history AS (
       INSERT INTO job_errors (job_id, attempt, error, worker_id)
       SELECT id, attempts, $2, worker_id FROM reaped
     )
     SELECT id, status FROM reaped`,
    [limit, LEASE_EXPIRED_ERROR],
  );
  return {
    requeued: rows.filter((r) => r.status === 'queued').map((r) => r.id),
    dead: rows.filter((r) => r.status === 'dead').map((r) => r.id),
  };
}
