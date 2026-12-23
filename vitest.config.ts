import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./test/env.ts'],
    fileParallelism: false, // files share one Postgres + Redis
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
