/**
 * Command-line entry point: `npm run migrate`
 * Applies any new SQL files in /migrations to the database in DATABASE_URL.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, loadDotEnv } from '../config.js';
import { createPool } from './pool.js';
import { migrate } from './migrate.js';

loadDotEnv();
const { databaseUrl } = loadConfig();
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../migrations');

const pool = createPool(databaseUrl);
try {
  const { applied, skipped } = await migrate(pool, migrationsDir);
  console.log(`Migrations applied: ${applied.length ? applied.join(', ') : 'none'}`);
  console.log(`Already up to date: ${skipped.length}`);
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
