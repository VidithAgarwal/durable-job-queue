import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import {
  findJob,
  insertJob,
  JOB_STATUSES,
  listJobErrors,
  listJobs,
  type JobStatus,
  type NewJob,
} from './repository.js';

/**
 * The job endpoints. Every route declares a JSON Schema: a description of what
 * valid input looks like. Fastify checks each request against it BEFORE our code
 * runs and answers 400 Bad Request on its own if the input is wrong. So inside a
 * handler we can trust the input's shape.
 *
 * Response schemas do the reverse: they list exactly which fields go out. Anything
 * not listed is dropped, so internal columns can't leak by accident.
 */

const MAX_ATTEMPTS_LIMIT = 25; // matches the CHECK constraint in migrations/001_create_jobs.sql

const jobSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    type: { type: 'string' },
    payload: {}, // any JSON
    status: { type: 'string' },
    attempts: { type: 'integer' },
    maxAttempts: { type: 'integer' },
    runAt: { type: 'string' },
    result: {}, // any JSON, or null
    lastError: { type: ['string', 'null'] },
    createdAt: { type: 'string' },
    updatedAt: { type: 'string' },
    completedAt: { type: ['string', 'null'] },
    idempotencyKey: { type: ['string', 'null'] },
  },
} as const;

/** One job plus its error history: what GET /jobs/:id returns. */
const jobDetailSchema = {
  type: 'object',
  properties: {
    ...jobSchema.properties,
    // Every failed try, oldest first. The list endpoint leaves this out to stay light.
    errors: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          attempt: { type: 'integer' },
          error: { type: 'string' },
          workerId: { type: ['string', 'null'] },
          at: { type: 'string' },
        },
      },
    },
  },
} as const;

const errorSchema = {
  type: 'object',
  properties: {
    statusCode: { type: 'integer' },
    error: { type: 'string' },
    message: { type: 'string' },
  },
} as const;

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const;

export function registerJobRoutes(app: FastifyInstance, pool: pg.Pool): void {
  // POST /jobs: accept a job for later. 202 = "accepted, will do it later".
  // With an Idempotency-Key header, repeating the request is safe (D24).
  app.post<{ Body: Omit<NewJob, 'idempotencyKey'>; Headers: { 'idempotency-key'?: string } }>(
    '/jobs',
    {
      schema: {
        body: {
          type: 'object',
          required: ['type', 'payload'],
          additionalProperties: false, // a typo like "maxAttempt" is an error, not silently ignored
          properties: {
            type: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9._:-]+$' },
            payload: { type: 'object' },
            maxAttempts: { type: 'integer', minimum: 1, maximum: MAX_ATTEMPTS_LIMIT },
          },
        },
        // Header names are case-insensitive in HTTP; Node gives them to us in lower case.
        headers: {
          type: 'object',
          properties: {
            // 1–255 visible characters, no spaces: e.g. a UUID or "order-1234".
            'idempotency-key': { type: 'string', minLength: 1, maxLength: 255, pattern: '^[\\x21-\\x7E]+$' },
          },
        },
        response: {
          202: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              status: { type: 'string' },
              statusUrl: { type: 'string' },
            },
          },
          422: errorSchema,
        },
      },
    },
    async (request, reply) => {
      const key = request.headers['idempotency-key'];
      const outcome = await insertJob(pool, { ...request.body, idempotencyKey: key });

      if (outcome.kind === 'conflict') {
        // Same key, different request: almost certainly a bug in the caller
        // (e.g. reusing one key for two orders). Refuse rather than guess.
        // We don't reveal the other job's id: the key alone shouldn't unlock it.
        return reply.code(422).send({
          statusCode: 422,
          error: 'Unprocessable Entity',
          message: `Idempotency-Key "${key}" was already used for a different request. Use a new key for a new job.`,
        });
      }

      const { job } = outcome;
      const statusUrl = `/jobs/${job.id}`;
      // A repeat gets the same answer as the first time, plus a header saying
      // so (the same header name Stripe uses).
      if (outcome.kind === 'existing') reply.header('idempotent-replayed', 'true');
      // Location header: the standard HTTP way to say "the thing you created lives here".
      return reply.code(202).header('location', statusUrl).send({ id: job.id, status: job.status, statusUrl });
    },
  );

  // GET /jobs/:id: one job's details, with its error history.
  app.get<{ Params: { id: string } }>(
    '/jobs/:id',
    { schema: { params: idParams, response: { 200: jobDetailSchema, 404: errorSchema } } },
    async (request, reply) => {
      const job = await findJob(pool, request.params.id);
      if (!job) {
        return reply.code(404).send({ statusCode: 404, error: 'Not Found', message: `Job ${request.params.id} not found` });
      }
      return { ...job, errors: await listJobErrors(pool, job.id) };
    },
  );

  // GET /jobs?status=dead&limit=20: list jobs, newest first.
  app.get<{ Querystring: { status?: JobStatus; limit: number } }>(
    '/jobs',
    {
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: JOB_STATUSES },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
          },
        },
        response: {
          200: { type: 'object', properties: { jobs: { type: 'array', items: jobSchema } } },
        },
      },
    },
    async (request) => {
      const jobs = await listJobs(pool, request.query);
      return { jobs };
    },
  );
}
