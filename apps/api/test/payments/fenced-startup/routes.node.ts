import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerErrorHandler } from '../../../src/http/errors';
import type { AppDeps } from '../../../src/worker-deps';

test('payment routes load Stripe setup only for a matching, unfenced test adapter', async () => {
  let stripeRoutesLoaded = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier.includes('stripe-routes')) stripeRoutesLoaded = true;
      assert.doesNotMatch(specifier, /^(stripe|.*payment-factory|.*stripe-provider|.*fake-provider)$/);
      return next(specifier, context);
    },
  });
  try {
    const { paymentRoutes } = await import('../../../src/modules/payments/routes');
    assert.equal(stripeRoutesLoaded, false, 'loading the module should not register an adapter');

    // Only adapter metadata is needed. No credentials, pool or provider operations are available.
    async function check(name: 'fake' | 'stripe', expected: boolean, overrides: {
      APP_ENV?: string; PAYMENT_PROVIDER?: string; RESTORE_FENCE?: string; environment?: string;
    } = {}) {
      const { environment = 'test', ...config } = overrides;
      const deps = { config: { APP_ENV: 'test', PAYMENT_PROVIDER: name, ...config },
        payments: { name, environment } } as AppDeps;
      const app = Fastify({ logger: false });
      try {
        registerErrorHandler(app);
        await paymentRoutes(app, deps);
        await app.ready();
        for (const [method, url] of [
          ['POST', '/v1/payment-methods/setup'], ['POST', '/v1/payment-methods/complete'],
          ['GET', '/v1/orders/:orderId/payment-action'], ['POST', '/v1/orders/:orderId/payment-action/complete'],
          ['POST', '/v1/provider-events/:provider'],
        ] as const) assert.equal(app.hasRoute({ method, url }), expected, url);
        const response = await app.inject({ method: 'POST', url: '/v1/payment-methods/setup' });
        assert.equal(response.statusCode, expected ? 401 : 404);
      } finally { await app.close(); }
    }

    await check('fake', true);
    await check('fake', false, { PAYMENT_PROVIDER: 'stripe', RESTORE_FENCE: '1' });
    await check('stripe', false, { RESTORE_FENCE: '1' });
    await check('stripe', false, { PAYMENT_PROVIDER: 'fake' });
    await check('stripe', false, { APP_ENV: 'unsupported' });
    await check('stripe', false, { environment: 'unsupported' });
    assert.equal(stripeRoutesLoaded, false);
    await check('stripe', true, { APP_ENV: 'sandbox' });
    assert.equal(stripeRoutesLoaded, true);
  } finally { hooks.deregister(); }
});
