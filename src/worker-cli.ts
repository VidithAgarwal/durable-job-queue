/**
 * Starts one worker: `npm run worker` (or `npm run worker:dev` to auto-restart on code changes).
 * Run it in several terminals to see several workers share the queue.
 *
 * It registers the demo handlers from src/examples/handlers.ts. In a real app you'd
 * register your own: worker.register('send-email', async (payload) => { ... }).
 */
import { loadConfig, loadDotEnv, loadWorkerConfig } from './config.js';
import { createPool } from './db/pool.js';
import { registerDemoHandlers } from './examples/handlers.js';
import { Worker } from './worker/worker.js';

loadDotEnv();
const config = loadConfig();
const pool = createPool(config.databaseUrl);

const { leaseMs } = loadWorkerConfig();
const worker = new Worker({ pool, leaseMs, logger: console });
registerDemoHandlers(worker, pool);

// Ctrl+C (SIGINT) or a "please stop" signal (SIGTERM): finish the current job
// (for up to 30 s, the worker's shutdownTimeoutMs), then exit.
//
// Repeated signals are ignored on purpose. One Ctrl+C in a terminal reaches
// every process in the chain (npm, tsx, node), and npm and tsx also pass it on,
// so this process often gets the same signal two or three times in a row.
// Treating a repeat as "quit now" would abandon the job we promised to finish.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.info(`${signal} received, finishing the current job before exiting`);
  const finished = await worker.stop();
  if (!finished) {
    // A handler is still running and JavaScript can't force it to stop, so
    // leave without waiting. Its lease runs out and another worker takes over.
    process.exit(1);
  }
  await pool.end();
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

worker.start();
