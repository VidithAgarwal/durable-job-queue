import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/helpers/load-env.ts'],
    // Database tests talk to a real Postgres, which is slower than pure code.
    testTimeout: 15_000,
  },
});
