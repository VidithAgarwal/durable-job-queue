import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { DEFAULT_BACKOFF, retryDelayMs, type BackoffOptions } from '../jobs/backoff.js';
import {
  claimJob,
  completeJob,
  failJob,
  reapExpiredLeases,
  renewLease,
  type ClaimedJob,
  type ReapResult,
} from '../jobs/repository.js';

/**
 * The worker: the "cook" in the PRD's restaurant analogy.
 *
 * It loops: claim a ready job → run the handler for its type → record the
 * outcome. When there's nothing to do, it waits a little and checks again
 * (polling), waiting longer the longer the queue stays empty.
 *
 * Alongside that loop, two timers run (Day 4):
 *  - the heartbeat, while a job is running: it renews the job's lease every
 *    leaseMs / 3, so a slow but healthy job is never mistaken for a crash;
 *  - the reaper, every reapIntervalMs: it takes back jobs from workers that
 *    went silent (their lease ran out) and puts them back in the queue.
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
  /**
   * Fires (becomes "aborted") when the worker wants the handler to give up:
   * it lost the job's lease, or shutdown ran out of time. JavaScript can't
   * force a function to stop, so a long handler should check `signal.aborted`
   * now and then, or pass the signal on to fetch() and similar calls.
   */
  signal: AbortSignal;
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
  /**
   * How long a claimed job is reserved for this worker without a heartbeat.
   * Default 30 s. The worker renews it every leaseMs / 3 while the job runs.
   */
  leaseMs?: number;
  /** How often this worker runs the reaper. Default 5 s (PRD §5.4). */
  reapIntervalMs?: number;
  /** How long stop() waits for the job in hand before giving up on it. Default 30 s. */
  shutdownTimeoutMs?: number;
  /**
   * Waits between retries: random, up to baseMs × 2^(try − 1), capped at capMs.
   * Default base 1 s, cap 60 s. See src/jobs/backoff.ts.
   */
  backoff?: Partial<BackoffOptions>;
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
  private readonly reapIntervalMs: number;
  private readonly shutdownTimeoutMs: number;
  private readonly backoff: BackoffOptions;
  private readonly pollIntervalMs: number;
  private readonly maxPollIntervalMs: number;
  private readonly logger: WorkerLogger;
  private readonly handlers = new Map<string, Handler>();

  /** Lets stop() wake the loop up early from a sleep. */
  private abort = new AbortController();
  /** The running loops, so stop() can wait for them (and the job in hand) to finish. */
  private loop: Promise<void> | null = null;
  private reaperLoop: Promise<void> | null = null;
  /** The job being run right now, if any, so stop() can give up on it. */
  private current: { controller: AbortController; stopHeartbeat: () => void } | null = null;

  constructor(options: WorkerOptions) {
    this.pool = options.pool;
    this.id = options.id ?? `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    this.leaseMs = options.leaseMs ?? 30_000;
    this.reapIntervalMs = options.reapIntervalMs ?? 5_000;
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? 30_000;
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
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

  /**
   * One reaper pass: takes back jobs whose lease has run out.
   * The reaper timer calls this; tests call it directly.
   */
  async reapOnce(): Promise<ReapResult> {
    const result = await reapExpiredLeases(this.pool);
    for (const id of result.requeued) this.logger.error(`reaper: job ${id} lost its worker (lease expired) → queued again`);
    for (const id of result.dead) this.logger.error(`reaper: job ${id} lost its worker on its last try → dead`);
    return result;
  }

  /** Starts the loop (and the reaper) in the background. Call stop() to end them. */
  start(): void {
    if (this.loop) return;
    if (this.handlers.size === 0) throw new Error('Register at least one handler before starting the worker.');
    this.abort = new AbortController();
    this.logger.info(`worker ${this.id} started (types: ${[...this.handlers.keys()].join(', ')})`);
    this.loop = this.runLoop();
    this.reaperLoop = this.runReaper();
  }

  /**
   * Graceful shutdown. Stops taking new jobs and waits for the job in hand to
   * finish, but only for up to shutdownTimeoutMs.
   *
   * If the job doesn't finish in time, the worker gives up on it: it fires the
   * job's abort signal and stops its heartbeat. The lease then runs out and the
   * reaper hands the job to another worker, exactly as if this worker had
   * crashed (D19). The caller should then exit the process.
   *
   * Resolves to true if everything finished in time, false if it gave up.
   */
  async stop(): Promise<boolean> {
    if (!this.loop) return true;
    this.abort.abort(); // ends both loops once they reach a stopping point

    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), this.shutdownTimeoutMs);
    });
    const outcome = await Promise.race([
      Promise.all([this.loop, this.reaperLoop]).then(() => 'finished' as const),
      timedOut,
    ]);
    clearTimeout(timer);

    this.loop = null;
    this.reaperLoop = null;
    if (outcome === 'timeout') {
      if (this.current) {
        this.current.controller.abort(new Error('worker is shutting down'));
        this.current.stopHeartbeat();
      }
      this.logger.error(
        `worker ${this.id} stopped after ${this.shutdownTimeoutMs} ms without finishing its job; ` +
          `its lease will run out and another worker will take it over`,
      );
      return false;
    }
    this.logger.info(`worker ${this.id} stopped`);
    return true;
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

  private async runReaper(): Promise<void> {
    while (!this.abort.signal.aborted) {
      await sleepUnlessAborted(this.reapIntervalMs, this.abort.signal);
      if (this.abort.signal.aborted) break;
      try {
        await this.reapOnce();
      } catch (err) {
        this.logger.error(`worker ${this.id} reaper: ${errorMessage(err)}`);
      }
    }
  }

  /**
   * Renews the job's lease every leaseMs / 3 until stopped.
   *
   * Why a third: if one renewal is slow or fails (say the database blips), there
   * is still time for two more before the lease runs out.
   *
   * Each renewal is scheduled only after the previous one has finished, so slow
   * renewals never pile up on top of each other.
   */
  private startHeartbeat(job: ClaimedJob, controller: AbortController): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const beat = async (): Promise<void> => {
      try {
        const stillOurs = await renewLease(this.pool, { id: job.id, workerId: this.id, leaseMs: this.leaseMs });
        if (!stillOurs && !stopped) {
          // The lease ran out before we renewed it (maybe this process was
          // frozen for a while) and the reaper gave the job to someone else.
          // Tell the handler to stop: its work will not be saved.
          this.logger.error(`job ${job.id}: lost the lease to another worker; asking the handler to stop`);
          controller.abort(new Error('lost the job lease'));
          stopped = true;
        }
      } catch (err) {
        // Keep trying: the next renewal may still arrive before the lease runs out.
        this.logger.error(`job ${job.id}: heartbeat failed: ${errorMessage(err)}`);
      }
      if (!stopped) timer = setTimeout(() => void beat(), this.leaseMs / 3);
    };
    timer = setTimeout(() => void beat(), this.leaseMs / 3);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  /** Runs the handler and records the outcome. Never throws for handler errors. */
  private async process(job: ClaimedJob): Promise<void> {
    const handler = this.handlers.get(job.type);
    const controller = new AbortController();
    const context: JobContext = {
      jobId: job.id,
      attempt: job.attempt,
      maxAttempts: job.maxAttempts,
      signal: controller.signal,
    };
    const stopHeartbeat = this.startHeartbeat(job, controller);
    this.current = { controller, stopHeartbeat };
    try {
      await this.runHandler(job, handler, context);
    } finally {
      stopHeartbeat();
      this.current = null;
    }
  }

  private async runHandler(job: ClaimedJob, handler: Handler | undefined, context: JobContext): Promise<void> {
    let result: unknown;
    try {
      if (!handler) throw new Error(`No handler registered for job type "${job.type}".`);
      result = await handler(job.payload, context);
      // Check the result can be saved as JSON (circular objects and BigInts can't).
      // Doing it here means a bad result counts as a failed try, instead of
      // crashing later and leaving the job stuck as 'running'.
      JSON.stringify(result ?? null);
    } catch (err) {
      const delayMs = retryDelayMs(job.attempt, this.backoff);
      const outcome = await failJob(this.pool, {
        id: job.id,
        workerId: this.id,
        error: errorMessage(err).slice(0, MAX_ERROR_LENGTH),
        retryDelayMs: delayMs,
      });
      const what = `job ${job.id} (${job.type}) failed on try ${job.attempt}/${job.maxAttempts}`;
      if (outcome === null) {
        this.logger.error(`${what}, but it was no longer ours, so nothing was recorded`);
      } else if (outcome.status === 'queued') {
        this.logger.error(`${what}, retrying in ${(delayMs / 1000).toFixed(1)} s: ${errorMessage(err)}`);
      } else {
        this.logger.error(`${what}, no tries left → dead: ${errorMessage(err)}`);
      }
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
