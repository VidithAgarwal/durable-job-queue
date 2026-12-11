import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { buildApp } from '../../src/app.js';
import { migrate } from '../../src/db/migrate.js';
import { createIsolatedPool } from './db.js';

/** The real migrations folder, the same one `npm run migrate` uses. */
export const MIGRATIONS_DIR = path.resolve(import.meta.dirname, '../../migrations');

/** An isolated schema with all real migrations applied. */
export async function createMigratedPool(options: { max?: number } = {}): Promise<{
  pool: pg.Pool;
  /** The schema's name, so another process can connect to the same tables. */
  schema: string;
  cleanup: () => Promise<void>;
}> {
  const isolated = await createIsolatedPool(options);
  await migrate(isolated.pool, MIGRATIONS_DIR);
  return isolated;
}

/** A ready-to-use app on top of a fresh, migrated test schema. */
export async function createTestApp(): Promise<{
  app: FastifyInstance;
  pool: pg.Pool;
  cleanup: () => Promise<void>;
}> {
  const { pool, cleanup } = await createMigratedPool();
  const app = buildApp({ pool });
  await app.ready();
  return {
    app,
    pool,
    cleanup: async () => {
      await app.close();
      await cleanup();
    },
  };
}
