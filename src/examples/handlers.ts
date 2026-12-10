import { setTimeout as sleep } from 'node:timers/promises';
import type { Worker } from '../worker/worker.js';

/**
 * Small handlers for trying the queue by hand. None of them touch the outside
 * world, so running one twice is harmless (they are idempotent).
 *
 *   echo   returns its payload unchanged
 *   sleep  waits payload.ms milliseconds (default 1000), to imitate slow work
 *   fail   always throws, to see failures and the dead state
 */
export function registerDemoHandlers(worker: Worker): Worker {
  return worker
    .register('echo', (payload) => payload)
    .register('sleep', async (payload) => {
      const ms = Number((payload as { ms?: unknown }).ms ?? 1000);
      await sleep(Number.isFinite(ms) ? Math.min(Math.max(ms, 0), 60_000) : 1000);
      return { sleptMs: ms };
    })
    .register('fail', (_payload, { attempt, maxAttempts }) => {
      throw new Error(`demo failure on try ${attempt} of ${maxAttempts}`);
    });
}
