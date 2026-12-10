import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { claimJob, completeJob, failJob, type ClaimedJob } from '../jobs/repository.js';

/**
 * The worker: the "cook" in the PRD's restaurant analogy.
 *
 * It loops: claim a ready job → run the handler for its type → record the
 * outcome. When there's nothing to do, it waits a little and checks again
 * (polling), waiting longer the longer the queue stays empty.
 *
 * One Worker runs one job at a time. To process more at once, run more
 * Workers (in this process or in other processes / machines). They coordinate
 * only through the database, never by talking to each other.
 */

/** Extra facts a handler may want about the job it's running. */
export interface JobContext {
  jobId: string;
  /** Which try this is, counting from 1. */
  attempt: number;
  maxAttempts: number;
}

/**
 * The function that does the real work for one job type.
 * Return a value to save it as the job's result. Throw to report a failure.
 */
export type Handler = (payload: unknown, context: JobContext) => Promise<unknown> | unknown;

/** Where the worker reports what it's doing. `console` works; tests pass a silent one. */
export interface WorkerLogger {
  info(message: string): void;
  error(message: string): void;
}

export interface WorkerOptions {
  pool: pg.Pool;
  /** A name that identifies this worker in the jobs table. Defaults to host:pid:random. */
  id?: string;
  /** How long a claimed job is reserved for this worker. Default 30 s. (Enforced from Day 4.) */
  leaseMs?: number;
  /** First wait when the queue is empty. Default 500 ms (PRD §5.3). */
  pollIntervalMs?: number;
  /** Longest wait when the queue stays empty. Default 5 s. */
  maxPollIntervalMs?: number;
  logger?: WorkerLogger;
}

/** Longest error message we store, so one huge error can't bloat the table. */
const MAX_ERROR_LENGTH = 2000;

const silentLogger: WorkerLogger = { info: () => {}, error: () => {} };

export class Worker {
  readonly id: string;
  private readonly pool: pg.Pool;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly logger: WorkerLogger;
  private readonly handlers = new Map<string, Handler>();

  /** Lets stop() wake the loop up early from a sleep. */
  private abort = new AbortController();
  /** The running loop, so stop() can wait for it (and the job in hand) to finish. */
  private loop: Promise<void> | null = null;

  constructor(options: WorkerOptions) {
    this.pool = options.pool;
    this.id = options.id ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 500;
    this.maxPollIntervalMs = options.maxPollIntervalMs ?? 5_000;
    this.logger = options.logger ?? silentLogger;
  }

  /** Registers the handler for one job type. Each type may have only one handler. */
  register(type: string, handler: Handler): this {
    if (this.handlers.has(type)) throw new Error(`A handler for "${type}" is already registered.`);
    this.handlers.set(type, handler);
    return this;
  }

  get isRunning(): boolean {
    return this.loop !== null;
  }

  /**
   * Claims and runs at most one job.
   * Returns true if it ran one, false if nothing was ready.
   * The loop uses this; tests call it directly to go one step at a time.
   */
  async runOnce(): Promise<boolean> {
    if (this.handlers.size === 0) throw new Error('Register at least one handler before running the worker.');

    const job = await claimJob(this.pool, {
      workerId: this.id,
      // Only claim types we can run, so different workers can specialise.
      types: [...this.handlers.keys()],
      leaseMs: this.leaseMs,
    });
    if (!job) return false;

    await this.process(job);
    return true;
  }

  /** Starts the loop in the background. Call stop() to end it. */
  start(): void {
    if (this.loop) return;
    if (this.handlers.size === 0) throw new Error('Register at least one handler before starting the worker.');
    this.abort = new AbortController();
    this.logger.info(`worker ${this.id} started (types: ${[...this.handlers.keys()].join(', ')})`);
    this.loop = this.runLoop();
  }

  /**
   * Stops taking new jobs, waits for the job in hand to finish, then resolves.
   * (Day 4 adds a time limit for jobs that won't finish.)
   */
  async stop(): Promise<void> {
    if (!this.loop) return;
    this.abort.abort();
    await this.loop;
    this.loop = null;
    this.logger.info(`worker ${this.id} stopped`);
  }

  private async runLoop(): Promise<void> {
    let wait = this.pollIntervalMs;
    while (!this.abort.signal.aborted) {
      let didWork = false;
      try {
        didWork = await this.runOnce();
      } catch (err) {
        // A database hiccup must not kill the worker: log it, pause, try again.
        this.logger.error(`worker ${this.id}: ${errorMessage(err)}`);
      }

      if (didWork) {
        wait = this.pollIntervalMs; // busy: check again straight away next time
        continue;
      }
      // Idle: wait, and double the wait each time (up to a cap), so an empty
      // queue isn't asked "anything yet?" hundreds of times a second.
      await sleepUnlessAborted(wait, this.abort.signal);
      wait = Math.min(wait * 2, this.maxPollIntervalMs);
    }
  }

  /** Runs the handler and records the outcome. Never throws for handler errors. */
  private async process(job: ClaimedJob): Promise<void> {
    const handler = this.handlers.get(job.type);
    const context: JobContext = { jobId: job.id, attempt: job.attempt, maxAttempts: job.maxAttempts };

    let result: unknown;
    try {
      if (!handler) throw new Error(`No handler registered for job type "${job.type}".`);
      result = await handler(job.payload, context);
      // Check the result can be saved as JSON (circular objects and BigInts can't).
      // Doing it here means a bad result counts as a failed try, instead of
      // crashing later and leaving the job stuck as 'running'.
      JSON.stringify(result ?? null);
    } catch (err) {
      const status = await failJob(this.pool, {
        id: job.id,
        workerId: this.id,
        error: errorMessage(err).slice(0, MAX_ERROR_LENGTH),
      });
      this.logger.error(
        status === null
          ? `job ${job.id} failed, but it was no longer ours, so nothing was recorded`
          : `job ${job.id} (${job.type}) failed on try ${job.attempt}/${job.maxAttempts} → ${status}: ${errorMessage(err)}`,
      );
      return;
    }

    const saved = await completeJob(this.pool, { id: job.id, workerId: this.id, result });
    if (saved) {
      this.logger.info(`job ${job.id} (${job.type}) succeeded on try ${job.attempt}`);
    } else {
      this.logger.error(`job ${job.id} finished, but it was no longer ours, so the result was not saved`);
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Sleeps for `ms`, but wakes up immediately if the worker is being stopped. */
async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal });
  } catch {
    // Aborted: that's expected when stop() is called.
  }
}
