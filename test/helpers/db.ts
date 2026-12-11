import { randomUUID } from 'node:crypto';
import pg from 'pg';

/**
 * Gives each test its own empty schema (a separate "folder" of tables inside
 * the same database), so tests can't interfere with each other or with your
 * local data, even when they run at the same time.
 */
export async function createIsolatedPool({ max = 5 }: { max?: number } = {}): Promise<{ pool: pg.Pool; schema: string; cleanup: () => Promise<void> }> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL must be set to run database tests (see .env.example).');

  const schema = `test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  await admin.query(`CREATE SCHEMA ${schema}`);

  // search_path = which schema unqualified table names refer to.
  const pool = new pg.Pool({ connectionString: databaseUrl, max, options: `-c search_path=${schema}` });

  return {
    pool,
    schema,
    cleanup: async () => {
      await pool.end();
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
