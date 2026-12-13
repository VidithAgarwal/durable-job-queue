/**
 * Speed test: `npm run bench`
 *
 * Measures throughput (jobs per second) on THIS machine, in a throwaway
 * database schema. These are laptop numbers for comparing settings, not
 * production claims (PRD §9).
 *
 *  1. Processing: 3,000 jobs whose handler does nothing, with 1, 2, 4, 8 and
 *     16 workers. A no-op handler means we measure the queue's own cost per
 *     job (claim + record success = 2 database round trips), not the work.
 *  2. Submitting: 2,000 POST /jobs requests over real HTTP, 16 at a time.
 *
 * The workers run inside this one process. They spend almost all their time
 * waiting for the database, so one process can drive them all; in production
 * you'd run them as separate processes or machines.
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { migrate } from '../src/db/migrate.js';
import { Worker } from '../src/worker/worker.js';

const JOBS = 3_000;
const WORKER_COUNTS = [1, 2, 4, 8, 16];
const REQUESTS = 2_000;
const CONCURRENT_REQUESTS = 16;
const ROOT = path.resolve(import.meta.dirname, '..');

loadDotEnv(path.join(ROOT, '.env'));
const { databaseUrl } = loadConfig();
const schema = `bench_${randomUUID().slice(0, 8)}`;
const url = new URL(databaseUrl);
url.searchParams.set('options', `-c search_path=${schema}`);
const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });

const count = async (pool: pg.Pool, status: string): Promise<number> =>
  (await pool.query(`SELECT count(*)::int AS n FROM jobs WHERE status = $1`, [status])).rows[0].n;

async function processing(workerCount: number): Promise<number> {
  // One connection per worker, plus one to watch progress.
  const pool = new pg.Pool({ connectionString: url.toString(), max: workerCount + 1 });
  await pool.query('TRUNCATE jobs CASCADE');
  await pool.query(`INSERT INTO jobs (type, payload) SELECT 'noop', '{}' FROM generate_series(1, $1)`, [JOBS]);
  // Open the connections before timing, so login time isn't counted (see the Day 6 lesson).
  await Promise.all(Array.from({ length: workerCount + 1 }, () => pool.query('SELECT 1')));

  const workers = Array.from({ length: workerCount }, () =>
    new Worker({ pool, pollIntervalMs: 10, maxPollIntervalMs: 50 }).register('noop', () => null),
  );
  const start = performance.now();
  workers.forEach((w) => w.start());
  while ((await count(pool, 'succeeded')) < JOBS) await sleep(20);
  const seconds = (performance.now() - start) / 1000;
  await Promise.all(workers.map((w) => w.stop()));
  await pool.end();
  return JOBS / seconds;
}

async function submitting(): Promise<number> {
  const pool = new pg.Pool({ connectionString: url.toString(), max: CONCURRENT_REQUESTS });
  await pool.query('TRUNCATE jobs CASCADE');
  const app = buildApp({ pool });
  const address = await app.listen({ port: 0, host: '127.0.0.1' }); // port 0 = any free port
  const send = () =>
    fetch(`${address}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'noop', payload: { n: 1 } }),
    }).then((res) => {
      if (res.status !== 202) throw new Error(`POST /jobs answered ${res.status}`);
      return res.arrayBuffer();
    });
  for (let i = 0; i < 50; i++) await send(); // warm up connections and code paths

  let next = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: CONCURRENT_REQUESTS }, async () => {
      while (next++ < REQUESTS) await send();
    }),
  );
  const seconds = (performance.now() - start) / 1000;
  await app.close();
  await pool.end();
  return REQUESTS / seconds;
}

try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  const setup = new pg.Pool({ connectionString: url.toString(), max: 1 });
  await migrate(setup, path.join(ROOT, 'migrations'));
  const pgVersion = (await setup.query('SHOW server_version')).rows[0].server_version;
  await setup.end();

  console.log(`Machine: ${os.cpus()[0]?.model ?? 'unknown CPU'}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM`);
  console.log(`Node ${process.version}, Postgres ${pgVersion} (Docker), everything on one laptop\n`);

  console.log(`Processing ${JOBS.toLocaleString()} no-op jobs`);
  console.log('| Workers | Jobs/second |');
  console.log('|---|---|');
  for (const n of WORKER_COUNTS) {
    console.log(`| ${n} | ${Math.round(await processing(n)).toLocaleString()} |`);
  }

  const rate = await submitting();
  console.log(`\nSubmitting: ${Math.round(rate).toLocaleString()} POST /jobs per second (${REQUESTS.toLocaleString()} requests, ${CONCURRENT_REQUESTS} at a time, over HTTP)`);
} finally {
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
}
