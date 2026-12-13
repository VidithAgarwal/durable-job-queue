import { STATUS_CODES } from 'node:http';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import type pg from 'pg';
import { registerJobRoutes } from './jobs/routes.js';

export interface AppDeps {
  pool: pg.Pool;
  /** Print request logs. Off in tests to keep output readable. */
  logger?: boolean;
}

/**
 * Builds the web API (the "waiter" in the PRD's restaurant analogy).
 *
 * The database pool is passed in rather than created here. This is called
 * dependency injection: tests can hand in a test database (or a broken one)
 * without changing this code.
 */
export function buildApp({ pool, logger = false }: AppDeps): FastifyInstance {
  const app = Fastify({
    logger,
    ajv: {
      // Ajv is the library Fastify uses to check requests against JSON Schemas.
      // By default it silently DELETES unknown fields; we want them REJECTED instead,
      // so a typo like "maxAttempt" gets a clear 400 rather than being ignored.
      customOptions: { removeAdditional: false },
    },
  });

  // Unexpected errors (a bug, the database going away...): log the full details
  // for us, but tell the caller only "Internal Server Error". Raw messages like
  // 'duplicate key value violates unique constraint "jobs_idempotency_key_key"'
  // reveal table and constraint names to anyone calling the API (D25).
  // Errors that are the caller's fault (4xx, e.g. a failed schema check) keep
  // their message: it tells them what to fix.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    const statusCode = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (statusCode < 500) {
      return reply.code(statusCode).send({ statusCode, code: err.code, error: STATUS_CODES[statusCode], message: err.message });
    }
    request.log.error({ err }, 'unexpected error while handling a request');
    return reply.code(500).send({ statusCode: 500, error: 'Internal Server Error', message: 'Something went wrong on our side.' });
  });

  registerJobRoutes(app, pool);

  // Health check: "are you alive, and can you reach the database?"
  // Tools like load balancers or Kubernetes call this to decide whether to send traffic.
  app.get('/health', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      return { status: 'ok', database: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'health check failed: database unreachable');
      // 503 = "Service Unavailable": I'm running, but I can't do my job right now.
      return reply.code(503).send({ status: 'error', database: 'unreachable' });
    }
  });

  return app;
}
