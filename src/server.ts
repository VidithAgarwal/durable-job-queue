/**
 * Starts the API server: `npm run dev` (auto-restarts on code changes) or `npm start`.
 */
import { buildApp } from './app.js';
import { loadConfig, loadDotEnv } from './config.js';
import { createPool } from './db/pool.js';

loadDotEnv();
const config = loadConfig();
const pool = createPool(config.databaseUrl);
const app = buildApp({ pool, logger: true });

// Graceful shutdown: on Ctrl+C (SIGINT) or a "please stop" signal (SIGTERM),
// stop accepting requests, let in-flight ones finish, close the database pool, then exit.
async function shutdown(signal: string): Promise<void> {
  app.log.info(`${signal} received, shutting down`);
  await app.close();
  await pool.end();
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

await app.listen({ port: config.port, host: config.host });
