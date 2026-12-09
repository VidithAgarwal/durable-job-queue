import Fastify, { type FastifyInstance } from 'fastify';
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
