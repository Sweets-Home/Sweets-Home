import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Config } from '../../src/config';
import type { Pool } from '../../src/db/pool';
import type { AttemptRow } from '../../src/modules/payments/attempts';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import { FakeClock } from '../../src/platform/clock';
import { api, createSandbox } from '../../src/sandbox/driver';

const config: Config = {
  APP_ENV: 'test', DATABASE_URL: 'synthetic', DEV_TOKEN_SECRET: 'synthetic-test-only-token-secret',
  HANDOFF_CODE_SECRET: 'synthetic-handoff', PAYMENT_PROVIDER: 'fake', BUILD_ID: 'retry-unit', CORS_ORIGINS: 'http://localhost:3200',
};

describe('bank-action secret response', () => {
  it.each(['unchanged', 'changed payment identity', 'cutoff crossed', 'mismatched provider reply'] as const)(
    'only returns a secret after a fresh scoped check: %s', async race => {
      const clock = new FakeClock('2026-12-07T15:00:00.000Z');
      const payment = new FakePaymentProvider({ now: () => clock.now() });
      const orderId = randomUUID();
      const personId = randomUUID();
      const operationId = randomUUID();
      const until = new Date('2026-12-07T15:05:00.000Z');
      const snapshot = {
        objectId: 'pi_fixture', status: 'requires_action' as const, clientSecret: 'pi_fixture_secret_synthetic',
        operationKey: 'payment.start:' + orderId + ':1', account: payment.account, environment: payment.environment,
        amountMinor: 2120, currency: 'USD', failureCode: null, feeMinor: null,
      };
      const attempt: AttemptRow = {
        id: randomUUID(), sellerOrderId: orderId, attemptNo: 1, predecessorId: null, operationKey: snapshot.operationKey,
        operationId, provider: payment.name, account: payment.account, environment: payment.environment,
        providerObjectId: snapshot.objectId, customerRef: 'cus_fixture', paymentMethodRef: 'pm_fake_visa', amountMinor: 2120,
        currency: 'USD', status: 'action_required', failureCode: null, feeMinor: null,
        dispatchedAt: clock.now(), replayWindowMs: payment.createReplayWindowMs,
      };
      let locks = 0;
      let openTx = 0;
      const pool = { async connect() {
        return { release() {}, async query(sql: string) {
          if (sql === 'BEGIN') openTx++;
          else if (sql === 'COMMIT' || sql === 'ROLLBACK') openTx--;
          else if (sql.includes('FROM seller_orders')) {
            expect(sql).toContain('FOR UPDATE');
            locks++;
            return { rows: [{ id: orderId, customerId: personId, status: 'accepted', paymentStatus: 'action_required',
              paymentOperationId: operationId, cancelRequestedAt: null, retryDeadlineAt: until,
              totalMinor: 2120, currency: 'USD' }], rowCount: 1 };
          } else if (sql.includes('FROM payment_attempts')) return { rows: [{ ...attempt }], rowCount: 1 };
          else throw new Error('unexpected fixture query');
          return { rows: [], rowCount: 0 };
        } };
      } } as unknown as Pool;
      const retrieve = vi.spyOn(payment, 'retrievePayment').mockImplementationOnce(async objectId => {
        expect(openTx).toBe(0);
        expect(objectId).toBe(snapshot.objectId);
        if (race === 'changed payment identity') attempt.id = randomUUID();
        if (race === 'cutoff crossed') clock.set(until.toISOString());
        return race === 'mismatched provider reply' ? { ...snapshot, currency: 'EUR' } : snapshot;
      });
      const sb = await createSandbox({ pool, config, clock, fake: payment });
      try {
        const res = await api(sb, personId, 'GET', '/v1/orders/' + orderId + '/payment-action');
        expect(retrieve).toHaveBeenCalledTimes(1);
        expect(openTx).toBe(0);
        expect(locks).toBe(2);
        if (race === 'unchanged') expect(res).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' },
          body: { clientSecret: snapshot.clientSecret, until: until.toISOString(), paymentMethodRef: attempt.paymentMethodRef } });
        else {
          expect(res).toMatchObject({ status: 409, body: { error: { code: 'payment_action_unavailable' } } });
          expect(JSON.stringify(res.body)).not.toContain(snapshot.clientSecret);
        }
      } finally {
        await sb.app.close();
      }
    },
  );
});
