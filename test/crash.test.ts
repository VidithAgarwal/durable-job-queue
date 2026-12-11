import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { Worker } from '../src/worker/worker.js';
import { createMigratedPool } from './helpers/app.js';
import { addJob, getRow, waitFor } from './helpers/jobs.js';

/**
 * Day 4's "done" test from the PRD: a worker dies mid-job, and another worker
 * finishes it.
 *
 * The doomed worker runs in a separate operating-system process, and we kill
 * it with SIGKILL. That's a real crash: no `finally` blocks, no cleanup, no
 * last words to the database. The only clue it ever existed is its lease in
 * the jobs table, quietly running out.
 */

const FIXTURE = path.resolve(import.meta.dirname, 'fixtures/crash-worker.ts');
const LEASE_MS = 600;

let pool: pg.Pool;
let schema: string;
let cleanup: () => Promise<void>;
let child: ChildProcess | null = null;
let rescuer: Worker | null = null;

beforeEach(async () => {
  ({ pool, schema, cleanup } = await createMigratedPool());
});
afterEach(async () => {
  child?.kill('SIGKILL');
  await rescuer?.stop();
  await cleanup();
});

/** Starts the doomed worker and resolves with the job id once it is mid-job. */
function startDoomedWorker(): Promise<string> {
  child = spawn(process.execPath, ['--import', 'tsx', FIXTURE], {
    env: { ...process.env, SCHEMA: schema, LEASE_MS: String(LEASE_MS) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    child!.stdout!.on('data', (chunk: Buffer) => {
      const match = /STARTED (\S+)/.exec(chunk.toString());
      if (match) resolve(match[1]!);
    });
    child!.on('exit', (code) => reject(new Error(`doomed worker exited early (code ${code})`)));
  });
}

describe('Crash recovery', () => {
  it('a worker is killed mid-job (SIGKILL); its lease runs out and another worker finishes the job', async () => {
    const id = await addJob(pool, 'long', { report: 'monthly' }, { maxAttempts: 3 });

    // 1. The doomed worker claims the job and starts working on it.
    expect(await startDoomedWorker()).toBe(id);
    const claimed = await getRow(pool, id);
    expect(claimed).toMatchObject({ status: 'running', locked_by: 'doomed-worker', attempts: 1 });

    // 2. Kill it. No warning, no cleanup.
    const exited = new Promise((resolve) => child!.once('exit', resolve));
    child!.kill('SIGKILL');
    await exited;

    // Right after the crash, the database still thinks the job is running.
    expect((await getRow(pool, id)).status).toBe('running');

    // 3. A healthy worker comes along. Its reaper notices the silent lease and
    //    puts the job back in the queue, then it (or any worker) claims and finishes it.
    const handled: unknown[] = [];
    const reaperLog: string[] = [];
    rescuer = new Worker({
      pool,
      id: 'rescuer',
      leaseMs: LEASE_MS,
      reapIntervalMs: 50,
      pollIntervalMs: 10,
      logger: { info: () => {}, error: (m) => reaperLog.push(m) },
    }).register(
      'long',
      (payload, { attempt }) => {
        handled.push({ payload, attempt });
        return 'report ready';
      },
    );
    rescuer.start();
    await waitFor(async () => (await getRow(pool, id)).status === 'succeeded');

    const row = await getRow(pool, id);
    expect(row).toMatchObject({
      status: 'succeeded',
      result: 'report ready',
      attempts: 2, // the crashed try counts as one
      locked_by: null,
      last_error: null,
    });
    expect(handled).toEqual([{ payload: { report: 'monthly' }, attempt: 2 }]);
    expect(reaperLog).toContainEqual(expect.stringMatching(`reaper: job ${id} lost its worker`));

    // Rescued only after the dead worker's lease ran out, never before:
    // while a lease is valid, the job belongs to its worker, alive or not.
    // (The doomed worker's heartbeats may have pushed the lease forward a
    // little before it died, so the lease seen at claim time is a lower bound.)
    expect(row.completed_at.getTime()).toBeGreaterThan(claimed.lease_expires_at.getTime());
  });
});
