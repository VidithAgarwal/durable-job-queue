import pg from 'pg';

/**
 * A connection pool keeps a few database connections open and reuses them.
 * Opening a new connection for every query is slow, so the pool hands out
 * an already-open one and takes it back when the query is done.
 */
export function createPool(databaseUrl: string): pg.Pool {
  return new pg.Pool({
    connectionString: databaseUrl,
    max: 10, // at most 10 connections open at once
  });
}
