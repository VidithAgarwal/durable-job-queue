/**
 * Starts one worker: `npm run worker` (or `npm run worker:dev` to auto-restart on code changes).
 * Run it in several terminals to see several workers share the queue.
 *
 * It registers the demo handlers from src/examples/handlers.ts. In a real app you'd
 * register your own: worker.register('send-email', async (payload) => { ... }).
 */
import { loadConfig, loadDotEnv } from './config.js';
import { createPool } from './db/pool.js';
import { registerDemoHandlers } from './examples/handlers.js';
import { Worker } from './worker/worker.js';

loadDotEnv();
const config = loadConfig();
const pool = createPool(config.databaseUrl);

const worker = new Worker({ pool, logger: console });
registerDemoHandlers(worker);

// Ctrl+C (SIGINT) or a "please stop" signal (SIGTERM): finish the current job, then exit.
async function shutdown(signal: string): Promise<void> {
  console.info(`${signal} received, finishing the current job before exiting`);
  await worker.stop();
  await pool.end();
}
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));

worker.start();
