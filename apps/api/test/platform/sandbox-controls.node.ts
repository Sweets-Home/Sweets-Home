import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../../src/config';
import { OffsetClock, sandboxClock } from '../../src/sandbox/offset-clock';
import { sandboxCliConfig } from '../../src/sandbox/seed-cli';
import { systemClock } from '../../src/platform/clock';

const env = {
  APP_ENV: 'test', DATABASE_URL: 'postgres://fixture:fixture@127.0.0.1/sah_dev',
  DATABASE_URL_TEST_ADMIN: 'postgres://fixture:fixture@localhost/postgres',
  DEV_TOKEN_SECRET: 'synthetic-local-test-secret-0123456789',
  HANDOFF_CODE_SECRET: 'synthetic-handoff-0123456789', PAYMENT_PROVIDER: 'fake',
};

test('the offset clock adds wall elapsed time to a fixed demo start and rejects invalid advances', () => {
  let wall = 1000;
  const start = new Date('2026-12-07T15:00:00Z');
  const clock = new OffsetClock(start, () => wall);
  assert.equal(+clock.now(), +start);
  wall += 100;
  clock.advance(299_000);
  assert.equal(+clock.now(), +start + 299_100);
  assert.equal(clock.offsetMs, 299_000);
  for (const ms of [0, -1, 0.5, Infinity, 8.64e15]) assert.throws(() => clock.advance(ms), RangeError);
  assert.equal(+clock.now(), +start + 299_100);
});

test('only an embedded fake, unfenced sandbox gets an advanceable runtime clock', () => {
  const config = loadConfig(env);
  assert.ok(sandboxClock(config, true, '2026-12-07T15:00:00Z') instanceof OffsetClock);
  assert.equal(sandboxClock(config, false, 'invalid'), systemClock);
  assert.equal(sandboxClock({ ...config, RESTORE_FENCE: '1' }, true, 'invalid'), systemClock);
  assert.equal(sandboxClock({ ...config, PAYMENT_PROVIDER: 'stripe' }, true, 'invalid'), systemClock);
  assert.throws(() => sandboxClock(config, true, 'invalid'), /SANDBOX_CLOCK_START/);
});

test('database CLI preflight accepts only explicitly fake, unfenced local sandbox settings', () => {
  assert.equal(sandboxCliConfig(env).PAYMENT_PROVIDER, 'fake');
  assert.throws(() => sandboxCliConfig({ ...env, RESTORE_FENCE: '1' }), /unfenced/);
  assert.throws(() => sandboxCliConfig({ ...env, APP_ENV: 'production' }));
  assert.throws(() => sandboxCliConfig({ ...env, PAYMENT_PROVIDER: 'stripe' }));
  assert.throws(() => sandboxCliConfig({ ...env, DATABASE_URL_TEST_ADMIN: 'postgres://fixture@database.invalid/postgres' }), /local/);
  assert.throws(() => sandboxCliConfig({ ...env, DATABASE_URL_TEST_ADMIN: 'postgres://fixture@localhost/live' }), /local/);
});

test('a fenced API can build its routes without importing the fake adapter or factory', async () => {
  const { spawnSync } = await import('node:child_process');
  const paths = ['../../src/config.ts', '../../src/worker-deps.ts', '../../src/server.ts']
    .map(path => new URL(path, import.meta.url).href);
  const program = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        assert.doesNotMatch(specifier, /payment-factory|fake-provider|stripe/);
        return next(specifier, context);
      }
    });
    const { loadConfig } = await import(${JSON.stringify(paths[0])});
    const { createWorkerDeps } = await import(${JSON.stringify(paths[1])});
    const { buildServer } = await import(${JSON.stringify(paths[2])});
    const deps = await createWorkerDeps(loadConfig(${JSON.stringify({ ...env, PAYMENT_PROVIDER: 'stripe', RESTORE_FENCE: '1' })}));
    try {
      const app = await buildServer(deps);
      try {
        assert.equal((await app.inject({ method: 'GET', url: '/v1/dev/clock' })).statusCode, 404);
      } finally { await app.close(); }
    } finally {
      await deps.pool.end();
      hooks.deregister();
    }
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr || child.error?.message);
});
