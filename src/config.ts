/**
 * Reads the app's settings from environment variables
 * (settings passed in from outside the code, e.g. via the `.env` file).
 *
 * Failing loudly at startup on a bad setting is much better than
 * starting up and breaking in a confusing way later.
 */
export interface Config {
  /** Connection address for Postgres, e.g. postgres://user:pass@host:port/db */
  databaseUrl: string;
  /** Network port the API server listens on. */
  port: number;
  /** Network address to listen on. 127.0.0.1 = only this machine can connect. */
  host: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env (or set it in your environment).');
  }

  const rawPort = env.PORT ?? '3000';
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a whole number between 1 and 65535, got "${rawPort}".`);
  }

  return { databaseUrl, port, host: env.HOST ?? '127.0.0.1' };
}

/**
 * Loads variables from a `.env` file into process.env, if the file exists.
 * Uses Node's built-in loader, so no extra library is needed.
 */
export function loadDotEnv(file = '.env'): void {
  try {
    process.loadEnvFile(file);
  } catch (err) {
    // No .env file is fine: settings may come from the real environment (e.g. in CI).
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

/** Settings for `npm run worker`. */
export interface WorkerConfig {
  /** How long a worker may hold a job without a heartbeat (LEASE_MS). Default 30 s. */
  leaseMs: number;
}

/**
 * LEASE_MS lets the crash demo use a short lease (2 s) so it doesn't wait 30 s
 * for a dead worker's lease to run out. Limits: 1 s (heartbeats every 333 ms)
 * to 10 minutes.
 */
export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const raw = env.LEASE_MS ?? '30000';
  const leaseMs = Number(raw);
  if (!Number.isInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 600_000) {
    throw new Error(`LEASE_MS must be a whole number of milliseconds from 1000 to 600000, got "${raw}".`);
  }
  return { leaseMs };
}
