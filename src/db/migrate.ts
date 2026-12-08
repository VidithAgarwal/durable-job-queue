import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type pg from 'pg';

/**
 * Migrations = numbered SQL files that create or change database tables,
 * applied in order, each exactly once. Like save points for the database's
 * structure: every machine (your laptop, CI, a server) ends up with the same tables.
 *
 * We record which files have been applied in a `schema_migrations` table,
 * so running this again only applies the new ones.
 */

/** Any fixed number works; it just has to be the same everywhere. */
const MIGRATION_LOCK_ID = 727_274;

export interface MigrationResult {
  /** Files applied during this run. */
  applied: string[];
  /** Files that had already been applied before this run. */
  skipped: string[];
}

export async function migrate(pool: pg.Pool, migrationsDir: string): Promise<MigrationResult> {
  const files = (await readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort(); // 001_..., 002_..., so order is decided by the file name

  // Use one connection for the whole run, because the lock below belongs to a connection.
  const client = await pool.connect();
  try {
    // Advisory lock: a named "only one at a time" lock that Postgres holds for us.
    // If two copies of the app start at once, the second waits here instead of
    // both trying to apply the same migration (a race condition).
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await client.query(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
          name       TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
        )
      `);

      const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_migrations');
      const alreadyApplied = new Set(rows.map((r) => r.name));

      const result: MigrationResult = { applied: [], skipped: [] };
      for (const file of files) {
        if (alreadyApplied.has(file)) {
          result.skipped.push(file);
          continue;
        }
        const sql = await readFile(path.join(migrationsDir, file), 'utf8');

        // Transaction: either the whole migration AND its record are saved, or none of it.
        // A half-applied migration would leave the database in a confusing state.
        await client.query('BEGIN');
        try {
          await client.query(sql);
          await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
          await client.query('COMMIT');
        } catch (err) {
          await client.query('ROLLBACK');
          throw new Error(`Migration ${file} failed: ${(err as Error).message}`, { cause: err });
        }
        result.applied.push(file);
      }
      return result;
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
    }
  } finally {
    client.release(); // give the connection back to the pool
  }
}
