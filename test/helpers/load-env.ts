// Runs before every test file: loads DATABASE_URL etc. from .env if present.
import { loadDotEnv } from '../../src/config.js';

loadDotEnv();
