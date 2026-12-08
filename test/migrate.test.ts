import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type pg from 'pg';
import { migrate } from '../src/db/migrate.js';
import { createIsolatedPool } from './helpers/db.js';

const fixtures = path.resolve(import.meta.dirname, 'fixtures');

describe('migrate', () => {
  let pool: pg.Pool;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ pool, cleanup } = await createIsolatedPool());
  });
  afterEach(async () => {
    await cleanup();
  });

  it('applies all migration files in order', async () => {
    const result = await migrate(pool, path.join(fixtures, 'migrations'));

    expect(result.applied).toEqual(['001_create_widgets.sql', '002_add_color.sql']);
    // Proves 002 ran after 001: the column it adds exists.
    await pool.query("INSERT INTO widgets (name, color) VALUES ('w', 'red')");
  });

  it('applies each migration only once when run again', async () => {
    await migrate(pool, path.join(fixtures, 'migrations'));
    const second = await migrate(pool, path.join(fixtures, 'migrations'));

    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['001_create_widgets.sql', '002_add_color.sql']);
  });

  it('is safe when two runs start at the same time', async () => {
    const dir = path.join(fixtures, 'migrations');
    const [a, b] = await Promise.all([migrate(pool, dir), migrate(pool, dir)]);

    // Between them, each file was applied exactly once.
    expect([...a.applied, ...b.applied].sort()).toEqual(['001_create_widgets.sql', '002_add_color.sql']);
  });

  it('rolls back a broken migration completely and reports which file failed', async () => {
    await expect(migrate(pool, path.join(fixtures, 'bad-migrations'))).rejects.toThrow(/002_broken\.sql failed/);

    // 001 succeeded and is recorded; 002 left nothing behind (its table was rolled back).
    const { rows } = await pool.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name');
    expect(rows.map((r) => r.name)).toEqual(['001_good.sql']);
    const halfDone = await pool.query("SELECT to_regclass('half_done') AS t");
    expect(halfDone.rows[0].t).toBeNull();
  });
});
