import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectPostgisContainer } from '../../scripts/restore-drill';
import { loadConfig } from '../../src/config';
import type { PaymentProvider } from '../../src/modules/payments/provider';
import { diffTotals, type ControlTotals } from '../../src/ops/control-totals';
import { FencedPaymentProvider, ProviderFencedError } from '../../src/ops/fenced-provider';
import { createWorkerDeps } from '../../src/worker-deps';

const fixture = {
  APP_ENV: 'test', DATABASE_URL: 'postgres://fixture:fixture@localhost/unused',
  DEV_TOKEN_SECRET: 'synthetic-local-test-secret-0123456789',
  HANDOFF_CODE_SECRET: 'synthetic-handoff-0123456789', PAYMENT_PROVIDER: 'stripe',
};

test('RESTORE_FENCE selects a credential-free provider before the configured Stripe factory', async () => {
  assert.throws(() => loadConfig(fixture), /requires STRIPE_SECRET_KEY/);
  assert.throws(() => loadConfig({ ...fixture, RESTORE_FENCE: 'true' }));
  const config = loadConfig({ ...fixture, RESTORE_FENCE: '1' });
  assert.equal(config.RESTORE_FENCE, '1');
  assert.equal(config.STRIPE_SECRET_KEY, undefined);
  assert.equal(config.STRIPE_WEBHOOK_SECRET, undefined);
  const deps = await createWorkerDeps(config);
  try {
    assert.ok(deps.payments instanceof FencedPaymentProvider);
  } finally {
    await deps.pool.end();
  }
});

test('the restore adapter refuses the full current payment port', async () => {
  const fence = new FencedPaymentProvider();
  const port: PaymentProvider = fence;
  const charge = { operationKey: 'test-charge', amountMinor: 100, currency: 'USD',
    customerRef: 'fixture-customer', paymentMethodRef: 'fixture-method', metadata: {} };
  const methods = {
    createPaymentSetup: () => port.createPaymentSetup(null, 'fixture@example.test'),
    completePaymentSetup: () => port.completePaymentSetup('fixture-setup', 'fixture-customer'),
    createCharge: () => port.createCharge(charge),
    retrievePayment: () => port.retrievePayment('fixture-charge'),
    retrieveCharge: () => port.retrieveCharge('fixture-charge'),
    replayCreate: () => port.replayCreate(charge, charge.operationKey),
    reconcilePayment: () => port.reconcilePayment({ provider: 'fake', account: 'fixture', environment: 'test', attemptId: 'fixture-attempt' }),
    cancelPayment: () => port.cancelPayment('fixture-charge'),
    createRefund: () => port.createRefund({ remedyKey: 'fixture-refund', chargeObjectId: 'fixture-charge', amountMinor: 100 }),
    retrieveRefund: () => port.retrieveRefund('fixture-refund'),
    verifyEvent: () => port.verifyEvent(Buffer.from('{}'), {}),
    listTransactions: () => port.listTransactions({ from: new Date(0), to: new Date(1000) }),
  } satisfies { [K in keyof FencedPaymentProvider['attempted']]: () => unknown };

  for (const [name, invoke] of Object.entries(methods)) {
    await assert.rejects(async () => invoke(), error => error instanceof ProviderFencedError && error.message.includes(name));
  }
  assert.equal(fence.networkCalls, 0);
  assert.deepEqual(fence.attempted, Object.fromEntries(Object.keys(methods).map(name => [name, 1])));
});

test('control totals diff ignores map insertion order and identifies changed aggregates', () => {
  const baseline: ControlTotals = {
    ordersByStatus: { accepted: 1, confirmed: 2 }, heldUnits: 1, stockOnHandUnits: 3,
    succeededCaptures: { count: 2, sumMinor: 4240 },
    payablesByStatus: {}, refundsByStatus: {}, ledgerByAccount: {}, journalCount: 3, unprocessedProviderEvents: 0,
  };
  const reordered = { ...baseline, ordersByStatus: { confirmed: 2, accepted: 1 } };
  assert.deepEqual(diffTotals(baseline, reordered), []);
  assert.deepEqual(diffTotals(baseline, { ...reordered, heldUnits: 0, journalCount: 4 }), ['heldUnits', 'journalCount']);
});

test('outbound probe counts and blocks fetch, HTTPS and raw TCP before a provider loads', () => {
  const probe = fileURLToPath(new URL('../../scripts/restore-drill.ts', import.meta.url));
  const program = `
    import assert from 'node:assert/strict';
    import { get } from 'node:https';
    import { connect, createServer } from 'node:net';
    import { installOutboundProbe } from ${JSON.stringify(probe)};
    const seen = [];
    const server = createServer(socket => socket.end());
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    installOutboundProbe({ host: '127.0.0.1', port }, transport => seen.push(transport));
    try {
      const socket = connect(port, '127.0.0.1');
      await new Promise((resolve, reject) => socket.once('close', resolve).once('error', reject));
      await assert.rejects(fetch('https://provider.invalid'), /restore drill blocked/);
      assert.throws(() => get('https://provider.invalid'), /restore drill blocked/);
      assert.throws(() => connect(port + 1, '127.0.0.1'), /restore drill blocked/);
      assert.deepEqual(seen, ['fetch', 'https', 'tcp']);
    } finally {
      server.close();
    }
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('fenced dependency construction does not import the provider factory or adapter', () => {
  const depsModule = fileURLToPath(new URL('../../src/worker-deps.ts', import.meta.url));
  const configModule = fileURLToPath(new URL('../../src/config.ts', import.meta.url));
  const program = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        assert.doesNotMatch(specifier, /payment-factory|fake-provider|stripe/);
        return next(specifier, context);
      }
    });
    try {
      const { createWorkerDeps } = await import(${JSON.stringify(depsModule)});
      const { loadConfig } = await import(${JSON.stringify(configModule)});
      const deps = await createWorkerDeps(loadConfig(${JSON.stringify({ ...fixture, RESTORE_FENCE: '1' })}));
      await deps.pool.end();
    } finally {
      hooks.deregister();
    }
  `;
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], { encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('restore fallback requires one running PostGIS 16 container mapped to the source loopback port', () => {
  const service = { id: 'a'.repeat(64), image: 'postgis/postgis:16-3.4', running: true,
    ports: { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5432' }] } };
  const otherPort = { ...service, id: 'b'.repeat(64), ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '5433' }] } };
  const remoteOnly = { ...service, id: 'c'.repeat(64), ports: { '5432/tcp': [{ HostIp: '192.0.2.1', HostPort: '5432' }] } };
  const stopped = { ...service, running: false };
  const wrongImage = { ...service, image: 'postgis/postgis:17-3.4' };
  assert.equal(selectPostgisContainer([otherPort, remoteOnly, stopped, wrongImage, service], '5432'), service.id);
  assert.equal(selectPostgisContainer([service, otherPort], '5433'), otherPort.id);
  assert.throws(() => selectPostgisContainer([remoteOnly, stopped, wrongImage, { ...service, id: 'short' }], '5432'),
    /one running PostGIS 16 service/);
  assert.throws(() => selectPostgisContainer([service, { ...service, id: 'd'.repeat(64) }], '5432'),
    /one running PostGIS 16 service/);
});
