import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

test('restore startup registers the ledger without loading the payout adapter or exposing the desk', async () => {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      assert.doesNotMatch(resolved.url, /\/ledger\/execution\/(?:fake|bridge)\.ts$/);
      return resolved;
    },
  });
  try {
    const { buildServer } = await import('../../../src/server');
    const { loadConfig } = await import('../../../src/config');
    const { createWorkerDeps } = await import('../../../src/worker-deps');
    const deps = await createWorkerDeps(loadConfig({
      APP_ENV: 'test', RESTORE_FENCE: '1', PAYMENT_PROVIDER: 'fake', DATABASE_URL: 'postgres://127.0.0.1:1/unused',
      DEV_TOKEN_SECRET: 'synthetic-restore-test-only'.repeat(2), HANDOFF_CODE_SECRET: 'synthetic-handoff',
    }));
    try {
      const app = await buildServer(deps);
      try {
        await app.ready();
        assert.ok(app.hasRoute({ method: 'GET', url: '/v1/maker/statement' }));
        assert.ok(!app.hasRoute({ method: 'GET', url: '/v1/maker/payouts' }));
        assert.ok(!app.hasRoute({ method: 'GET', url: '/v1/ops/markets/:marketId/makers/:makerId/payouts' }));
      } finally { await app.close(); }
    } finally { await deps.pool.end(); }
  } finally { hooks.deregister(); }
});
