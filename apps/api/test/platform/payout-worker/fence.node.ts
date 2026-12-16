import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('restore startup loads the payout job registry without loading the adapters or bridge', async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      assert.doesNotMatch(resolved.url, /\/(?:payment-factory|fake-provider|stripe-provider)\.ts$|\/ledger\/execution\/(?:bridge|fake)\.ts$|\/node_modules\/stripe\//);
      return resolved;
    },
  });
  try {
    const { loadConfig } = await import('../../../src/config');
    const { createWorkerDeps } = await import('../../../src/worker-deps');
    const { jobHandlers } = await import('../../../src/jobs/registry');
    const { buildServer } = await import('../../../src/server');
    const config = loadConfig({
      APP_ENV: 'test', RESTORE_FENCE: '1', PAYMENT_PROVIDER: 'stripe', DATABASE_URL: 'postgres://127.0.0.1:1/unused',
      DEV_TOKEN_SECRET: 'synthetic-payout-worker-test-only', HANDOFF_CODE_SECRET: 'synthetic-handoff',
    });
    const deps = await createWorkerDeps(config);
    try {
      assert.equal(typeof jobHandlers['payout.send'], 'function');
      const app = await buildServer(deps);
      try { await app.ready(); } finally { await app.close(); }
    } finally {
      await deps.pool.end();
    }
  } finally {
    hooks.deregister();
  }
});
