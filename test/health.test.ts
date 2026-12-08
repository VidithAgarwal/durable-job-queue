import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp } from '../src/app.js';
import { createIsolatedPool } from './helpers/db.js';

describe('GET /health', () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  it('returns 200 when the database is reachable', async () => {
    const isolated = await createIsolatedPool();
    cleanup = isolated.cleanup;
    const app = buildApp({ pool: isolated.pool });

    // inject() sends a fake HTTP request straight into the app, with no real network needed.
    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok', database: 'ok' });
    await app.close();
  });

  it('returns 503 when the database is unreachable', async () => {
    // Port 1 has nothing listening, so connecting fails immediately.
    const brokenPool = new pg.Pool({ connectionString: 'postgres://nobody:nothing@127.0.0.1:1/none' });
    cleanup = () => brokenPool.end();
    const app = buildApp({ pool: brokenPool });

    const res = await app.inject({ method: 'GET', url: '/health' });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'error', database: 'unreachable' });
    await app.close();
  });
});
