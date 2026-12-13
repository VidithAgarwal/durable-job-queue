/**
 * Crash demo: `npm run demo:crash`
 *
 * Shows the queue's main promise in about 15 seconds: a worker is killed in
 * the middle of a job, and the job still finishes, exactly once as far as the
 * outside world can tell.
 *
 *  1. Creates a throwaway database schema (your dev data is untouched) and
 *     adds 60 `send-receipt` jobs.
 *  2. Starts 3 real worker processes (`src/worker-cli.ts`) with a 2 s lease.
 *  3. After 2 s, kills worker A with SIGKILL: no warning, no cleanup, like a
 *     power cut.
 *  4. Waits until every job has succeeded, then checks: all 60 done, the dead
 *     worker's job was rescued by another worker, and every customer got
 *     exactly ONE receipt, even though one job ran twice.
 *  5. Stops the other workers politely and deletes the throwaway schema.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { insertJob } from '../src/jobs/repository.js';

const JOBS = 60;
const WORKERS = 3;
const LEASE_MS = 2_000;
const KILL_AFTER_MS = 2_000;
const ROOT = path.resolve(import.meta.dirname, '..');

loadDotEnv(path.join(ROOT, '.env'));
const { databaseUrl } = loadConfig();
const schema = `demo_${randomUUID().slice(0, 8)}`;
const started = Date.now();
const say = (msg: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(1).padStart(5)} s] ${msg}`);

// A connection string that points every connection at the throwaway schema.
const url = new URL(databaseUrl);
url.searchParams.set('options', `-c search_path=${schema}`);
const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
const pool = new pg.Pool({ connectionString: url.toString(), max: 4 });
const workers: { name: string; proc: ChildProcess; log: string[] }[] = [];

async function main(): Promise<void> {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await migrate(pool, path.join(ROOT, 'migrations'));

  for (let i = 1; i <= JOBS; i++) {
    // Each job "sends" an email, then does 300–700 ms of other work.
    await insertJob(pool, {
      type: 'send-receipt',
      payload: { email: `customer${i}@example.com`, workMs: 300 + Math.floor(Math.random() * 400) },
    });
  }
  say(`Created ${JOBS} send-receipt jobs in schema ${schema}.`);

  for (const name of ['A', 'B', 'C'].slice(0, WORKERS)) {
    const proc = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src/worker-cli.ts')], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url.toString(), LEASE_MS: String(LEASE_MS) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const worker = { name, proc, log: [] as string[] };
    const collect = (chunk: Buffer) => worker.log.push(...chunk.toString().split('\n').filter(Boolean));
    proc.stdout!.on('data', collect);
    proc.stderr!.on('data', collect);
    workers.push(worker);
  }
  say(`Started ${WORKERS} workers (A, B, C), each with a ${LEASE_MS / 1000} s lease.`);

  await sleep(KILL_AFTER_MS);
  const victim = workers[0]!;
  const { rows: held } = await pool.query<{ id: string; email: string }>(
    `SELECT id, payload->>'email' AS email FROM jobs WHERE status = 'running' AND locked_by LIKE $1`,
    [`%:${victim.proc.pid}:%`],
  );
  victim.proc.kill('SIGKILL');
  await new Promise((resolve) => victim.proc.once('exit', resolve));
  say(`💥 Killed worker A (kill -9) while it was running ${held.length} job(s): ${held.map((j) => j.email).join(', ') || '(none at that instant)'}`);
  say(`   Its job's row still says "running". Nobody knows A is dead until its lease runs out.`);

  // Watch progress until everything has succeeded.
  let lastPrinted = 0;
  for (;;) {
    const { rows } = await pool.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM jobs GROUP BY status`,
    );
    const counts = Object.fromEntries(rows.map((r) => [r.status, r.n]));
    const line = `queued ${counts.queued ?? 0} · running ${counts.running ?? 0} · succeeded ${counts.succeeded ?? 0} · dead ${counts.dead ?? 0}`;
    for (const w of workers.slice(1)) {
      for (const msg of w.log.splice(0).filter((m) => m.includes('reaper:'))) say(`   worker ${w.name}: ${msg}`);
    }
    const finished = (counts.succeeded ?? 0) + (counts.dead ?? 0) === JOBS;
    if (finished || Date.now() - lastPrinted >= 2_000) {
      say(`   ${line}`);
      lastPrinted = Date.now();
    }
    if (finished) break;
    if (Date.now() - started > 60_000) throw new Error('Timed out waiting for the jobs to finish.');
    await sleep(250);
  }

  // The checks.
  const succeeded: number = (await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE status = 'succeeded'`)).rows[0].n;
  const { rows: ranTwice } = await pool.query<{ email: string; attempts: number; receipt: string }>(
    `SELECT payload->>'email' AS email, attempts, result->>'receipt' AS receipt FROM jobs WHERE attempts > 1`,
  );
  const r = (
    await pool.query<{ total: number; jobs: number }>(
      `SELECT count(*)::int AS total, count(DISTINCT job_id)::int AS jobs FROM demo_receipts`,
    )
  ).rows[0]!;

  console.log('\nResult');
  console.log(`  Jobs succeeded:                 ${succeeded} / ${JOBS}`);
  for (const j of ranTwice) {
    console.log(`  Ran twice (rescued from A):     ${j.email}, finished on try ${j.attempts}: receipt ${j.receipt}`);
  }
  console.log(`  Receipts sent:                  ${r.total} for ${r.jobs} jobs (${r.total === JOBS && r.jobs === JOBS ? 'exactly one each ✅' : 'MISMATCH ❌'})`);
  const ok = succeeded === JOBS && ranTwice.length >= (held.length > 0 ? 1 : 0) && r.total === JOBS && r.jobs === JOBS;
  console.log(ok ? '\n✅ The killed worker\'s job survived, and nobody got a duplicate email.' : '\n❌ Something is off: see above.');
  process.exitCode = ok ? 0 : 1;
}

async function cleanup(): Promise<void> {
  for (const w of workers) if (w.proc.exitCode === null && w.proc.signalCode === null) w.proc.kill('SIGTERM');
  await Promise.all(
    workers.map((w) => (w.proc.exitCode === null && w.proc.signalCode === null ? new Promise((r) => w.proc.once('exit', r)) : null)),
  );
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}

process.once('SIGINT', () => void cleanup().then(() => process.exit(130)));
try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await cleanup();
}
