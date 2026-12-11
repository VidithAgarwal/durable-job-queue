/**
 * How long to wait before retrying a failed job: exponential backoff with full jitter.
 *
 * Exponential backoff: the upper limit doubles after every failed try
 * (1 s, 2 s, 4 s, 8 s, ...), up to a cap (60 s). If a failure is caused by
 * something outside the job, like a service being down, waiting longer and
 * longer gives it time to recover instead of hammering it.
 *
 * Full jitter: the actual wait is a random time between 0 and that limit.
 * If 1,000 jobs failed at the same moment and all waited exactly 4 s, they
 * would all retry at the same instant and knock the service over again
 * (the "thundering herd"). Random waits spread them out.
 *
 * This is the "full jitter" formula from the AWS Architecture Blog post
 * "Exponential Backoff And Jitter" (2015).
 *
 * Pure functions with no database or clock, so they're easy to unit-test.
 */

export interface BackoffOptions {
  /** The limit after the first failed try. Default 1 s. */
  baseMs: number;
  /** The limit never grows past this. Default 60 s. */
  capMs: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 1_000, capMs: 60_000 };

/**
 * The longest we might wait after failed try number `attempt` (counting from 1):
 * baseMs × 2^(attempt − 1), but never more than capMs.
 */
export function backoffLimitMs(attempt: number, { baseMs, capMs }: BackoffOptions = DEFAULT_BACKOFF): number {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error(`attempt must be a whole number ≥ 1, got ${attempt}`);
  // 2 ** 2000 is Infinity in JavaScript, and Math.min(cap, Infinity) is cap, so huge attempts are safe.
  return Math.min(capMs, baseMs * 2 ** (attempt - 1));
}

/**
 * The actual wait: a random whole number of milliseconds from 0 up to (not
 * including) the limit. `random` is replaceable so tests can make it predictable.
 */
export function retryDelayMs(
  attempt: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  return Math.floor(random() * backoffLimitMs(attempt, options));
}
