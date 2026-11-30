import { defineConfig } from 'vitest/config';

// R2 (T01): no shared test database. `globalSetup` creates a fresh database for this run, migrates it and drops it at the end,
// so two runs at the same time (two agents, two worktrees, CI and a laptop) never touch each other's fixtures.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    globalSetup: ['test/helpers/global-db.ts'],
    setupFiles: ['test/helpers/setup.ts'],
    env: {
      APP_ENV: 'test',
      DEV_TOKEN_SECRET: 'test-dev-token-secret-0123456789abcdef',
      HANDOFF_CODE_SECRET: 'test-handoff-secret-0123',
      PAYMENT_PROVIDER: 'fake',
      BUILD_ID: 'local',
    },
  },
});
