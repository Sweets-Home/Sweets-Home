import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Config } from '../../src/config';
import { FakePaymentProvider } from '../../src/modules/payments/fake-provider';
import {
  InvalidSignatureError,
  ProviderReplayUnavailableError,
  ProviderUnavailableError,
  type ChargeRequest,
  type PaymentProvider,
} from '../../src/modules/payments/provider';
import { createPaymentProvider } from '../../src/platform/payment-factory';

const request = (operationKey: string, paymentMethodRef = 'pm_fake_visa'): ChargeRequest => ({
  operationKey,
  amountMinor: 2120,
  currency: 'USD',
  customerRef: 'cus_fixture',
  paymentMethodRef,
  metadata: { attempt_id: operationKey },
});

describe('FakePaymentProvider unique setup references', () => {
  it('returns 100 distinct opaque references for 100 verified customer setups', async () => {
    const fake = new FakePaymentProvider({ uniquePaymentMethodRefs: true });
    const setups = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      fake.createPaymentSetup(null, `buyer-${i}@example.test`)));
    const methods = await Promise.all(setups.map(({ setupId, customerRef }) => fake.completePaymentSetup(setupId, customerRef)));
    expect(new Set(setups.map(({ customerRef }) => customerRef)).size).toBe(100);
    expect(new Set(methods.map(({ paymentMethodRef }) => paymentMethodRef)).size).toBe(100);
    for (const [i, { paymentMethodRef }] of methods.entries()) {
      expect(paymentMethodRef.length).toBeGreaterThanOrEqual(3);
      expect(paymentMethodRef.length).toBeLessThanOrEqual(255);
      expect(paymentMethodRef).not.toContain(setups[i].setupId);
      expect(paymentMethodRef).not.toContain(setups[i].customerRef);
      await expect(fake.completePaymentSetup(setups[i].setupId, setups[i].customerRef)).resolves.toEqual(methods[i]);
    }
  });

  it('binds separate setups for one customer and preserves setup and charge sequencing', async () => {
    const fake = new FakePaymentProvider({ uniquePaymentMethodRefs: true, objectIdNamespace: 'setup-sequence' });
    const first = await fake.createPaymentSetup(null, 'buyer@example.test');
    const second = await fake.createPaymentSetup(first.customerRef, 'buyer@example.test');
    await expect(fake.completePaymentSetup(first.setupId, 'cus_wrong')).rejects.toThrow(/does not belong/);
    await expect(fake.completePaymentSetup('seti_fake_unknown', first.customerRef)).rejects.toThrow(/does not belong/);
    await expect(Reflect.apply(fake.completePaymentSetup, fake, [first.setupId, undefined])).rejects.toThrow(/does not belong/);
    await expect(Reflect.apply(fake.completePaymentSetup, fake, ['seti_fake_unknown', undefined])).rejects.toThrow(/does not belong/);
    const earlier = await fake.completePaymentSetup(first.setupId, first.customerRef);
    const newer = await fake.completePaymentSetup(second.setupId, second.customerRef);
    expect(earlier.paymentMethodRef).not.toBe(newer.paymentMethodRef);
    await expect(fake.completePaymentSetup(first.setupId, first.customerRef)).resolves.toEqual(earlier);
    expect(fake.calls).toEqual({ createCharge: [], createRefund: [] });
    expect((await fake.createPaymentSetup(null, 'other@example.test')).setupId).toBe('seti_fake_3');

    const declined = await fake.createCharge(request('pay:setup:declined', 'pm_fake_declined'));
    expect(declined).toMatchObject({ objectId: 'pi_fake_setup-sequence_4', status: 'failed', failureCode: 'card_declined' });
    fake.scriptCharges('processing');
    const scripted = await fake.createCharge(request('pay:setup:scripted', earlier.paymentMethodRef));
    expect(scripted).toMatchObject({ objectId: 'pi_fake_setup-sequence_5', status: 'processing' });
    await expect(fake.createCharge(request('pay:setup:success', newer.paymentMethodRef))).resolves.toMatchObject({
      objectId: 'pi_fake_setup-sequence_6', status: 'succeeded',
    });
  });

  it('isolates ordinary instances and repeats identities only in a fixed fixture namespace', async () => {
    async function complete(objectIdNamespace?: string) {
      const fake = new FakePaymentProvider({ uniquePaymentMethodRefs: true, objectIdNamespace });
      const setup = await fake.createPaymentSetup('same_synthetic_customer', 'buyer@example.test');
      return fake.completePaymentSetup(setup.setupId, setup.customerRef);
    }
    expect(await complete()).not.toEqual(await complete());
    expect(await complete('isolated-repeatable')).toEqual(await complete('isolated-repeatable'));
    expect(await complete('isolated-repeatable')).not.toEqual(await complete('isolated-other'));
  });

  it('keeps bounded references stable after the original fixture options change', async () => {
    const options = { uniquePaymentMethodRefs: true, objectIdNamespace: 'long fixture namespace '.repeat(40) };
    const fake = new FakePaymentProvider(options);
    const setup = await fake.createPaymentSetup(null, 'buyer@example.test');
    const saved = await fake.completePaymentSetup(setup.setupId, setup.customerRef);
    expect(saved.paymentMethodRef).not.toBe('pm_fake_visa');
    expect(saved.paymentMethodRef.length).toBeLessThanOrEqual(255);
    options.uniquePaymentMethodRefs = false;
    options.objectIdNamespace = 'replacement';
    await expect(fake.completePaymentSetup(setup.setupId, setup.customerRef)).resolves.toEqual(saved);
  });
});

const range = {
  from: new Date('2026-12-07T00:00:00.000Z'),
  to: new Date('2026-12-08T00:00:00.000Z'),
};
const noon = new Date('2026-12-07T12:00:00.000Z');

describe('FakePaymentProvider charges and setup', () => {
  it('allocates distinct charge and refund object IDs in fresh runtime provider instances', async () => {
    const config: Config = {
      APP_ENV: 'test', DATABASE_URL: 'synthetic', DEV_TOKEN_SECRET: 'synthetic-test-only-token-secret',
      HANDOFF_CODE_SECRET: 'synthetic-handoff', PAYMENT_PROVIDER: 'fake', BUILD_ID: 'fake-identity-unit', CORS_ORIGINS: '',
    };
    const clock = { now: () => noon };
    const first = await createPaymentProvider(config, clock);
    const firstRequest = request('pay:first:1');
    const firstCharge = await first.createCharge(firstRequest);
    const firstRefundRequest = { remedyKey: 'refund:first', chargeObjectId: firstCharge.objectId, amountMinor: 400 };
    const firstRefund = await first.createRefund(firstRefundRequest);

    const second = await createPaymentProvider(config, clock);
    const secondRequest = request('pay:second:1');
    const secondCharge = await second.createCharge(secondRequest);
    const secondRefundRequest = { remedyKey: 'refund:second', chargeObjectId: secondCharge.objectId, amountMinor: 400 };
    const secondRefund = await second.createRefund(secondRefundRequest);

    expect(second).toMatchObject({ name: first.name, account: first.account, environment: first.environment });
    expect.soft(secondCharge.objectId).not.toBe(firstCharge.objectId);
    expect.soft(secondRefund.objectId).not.toBe(firstRefund.objectId);
    await expect(second.replayCreate(secondRequest, secondRequest.operationKey)).resolves.toEqual(secondCharge);
    await expect(second.createRefund(secondRefundRequest)).resolves.toEqual(secondRefund);
  });

  it('reproduces charge and refund object IDs when an isolated fixture names its namespace', async () => {
    const fixture = async () => {
      const fake = new FakePaymentProvider({ objectIdNamespace: 'repeatable', now: () => noon });
      const charge = await fake.createCharge(request('pay:fixture:1'));
      const refund = await fake.createRefund({ remedyKey: 'refund:fixture', chargeObjectId: charge.objectId, amountMinor: 400 });
      return [charge.objectId, refund.objectId];
    };
    expect(await fixture()).toEqual(await fixture());
  });

  it('returns the same charge for concurrent sends with the same operation key', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:o1:1');
    const [first, second] = await Promise.all([fake.createCharge(req), fake.createCharge(req)]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({ status: 'succeeded', feeMinor: 91, operationKey: req.operationKey, environment: 'test' });
    expect(fake.chargeCount()).toBe(1);
  });

  it('rejects a changed amount, payment method or metadata under the same operation key', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:o1:1');
    const first = await fake.createCharge(req);
    for (const changed of [
      { amountMinor: 2121 },
      { paymentMethodRef: 'pm_fake_declined' },
      { metadata: { attempt_id: 'another_attempt' } },
    ]) {
      await expect(fake.createCharge({ ...req, ...changed })).rejects.toThrow(/different request/);
    }
    expect(await fake.retrieveCharge(first.objectId)).toEqual(first);
    expect(fake.chargeCount()).toBe(1);
  });

  it('compares metadata by value without retaining mutable caller request objects', async () => {
    const fake = new FakePaymentProvider();
    const req = { ...request('pay:o1:1'), metadata: { attempt_id: 'attempt-1', order_id: 'order-1' } };
    const first = await fake.createCharge(req);
    req.metadata.attempt_id = 'changed';
    fake.calls.createCharge[0].metadata.attempt_id = 'also-changed';
    const same = { ...req, metadata: { order_id: 'order-1', attempt_id: 'attempt-1' } };
    expect(await fake.replayCreate(same, same.operationKey)).toEqual(first);
  });

  it('declines pm_fake_declined', async () => {
    const fake = new FakePaymentProvider();
    expect(await fake.createCharge(request('pay:o2:1', 'pm_fake_declined'))).toMatchObject({
      status: 'failed', failureCode: 'card_declined', feeMinor: null, clientSecret: null,
    });
  });

  it('refuses invalid minor-unit amounts before charging', async () => {
    const fake = new FakePaymentProvider();
    for (const amountMinor of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(fake.createCharge({ ...request('pay:o1:1'), amountMinor })).rejects.toThrow();
    }
    expect(fake.chargeCount()).toBe(0);
  });

  it('completes only the setup bound to the supplied customer', async () => {
    const fake = new FakePaymentProvider();
    const original = await fake.createPaymentSetup(null, 'buyer-1@example.test');
    const other = await fake.createPaymentSetup(null, 'buyer-2@example.test');
    const again = await fake.createPaymentSetup(original.customerRef, 'buyer-1@example.test');
    expect(again.customerRef).toBe(original.customerRef);
    expect(again.setupId).not.toBe(original.setupId);
    await expect(fake.completePaymentSetup(original.setupId, other.customerRef)).rejects.toThrow();
    await expect(fake.completePaymentSetup('seti_fake_unknown', original.customerRef)).rejects.toThrow();
    await expect(Reflect.apply(fake.completePaymentSetup, fake, ['seti_fake_unknown', undefined])).rejects.toThrow();
    await expect(fake.completePaymentSetup(original.setupId, original.customerRef)).resolves.toEqual({ paymentMethodRef: 'pm_fake_visa' });
    await expect(fake.completePaymentSetup(again.setupId, original.customerRef)).resolves.toEqual({ paymentMethodRef: 'pm_fake_visa' });
  });

  it('cannot complete an existing customer setup using a newly generated customer', async () => {
    const fake = new FakePaymentProvider();
    const original = await fake.createPaymentSetup('cus_fake_2', 'existing@example.invalid');
    const newcomer = await fake.createPaymentSetup(null, 'new@example.invalid');

    await expect(fake.completePaymentSetup(original.setupId, newcomer.customerRef)).rejects.toThrow();
    expect(newcomer.customerRef).not.toBe(original.customerRef);
    await expect(fake.completePaymentSetup(newcomer.setupId, original.customerRef)).rejects.toThrow();
    await expect(fake.completePaymentSetup(original.setupId, original.customerRef)).resolves.toEqual({ paymentMethodRef: 'pm_fake_visa' });
    await expect(fake.completePaymentSetup(newcomer.setupId, newcomer.customerRef)).resolves.toEqual({ paymentMethodRef: 'pm_fake_visa' });
  });

  it('skips multiple observed customer references and allows intentional reuse', async () => {
    const fake = new FakePaymentProvider();
    const existingRefs = ['cus_fake_6', 'cus_fake_4', 'cus_fake_5'];
    for (const customerRef of existingRefs) {
      await fake.createPaymentSetup(customerRef, 'existing@example.invalid');
    }

    const first = await fake.createPaymentSetup(null, 'first@example.invalid');
    const second = await fake.createPaymentSetup(null, 'second@example.invalid');
    expect(new Set([...existingRefs, first.customerRef, second.customerRef]).size).toBe(5);

    const repeatExisting = await fake.createPaymentSetup(existingRefs[1], 'existing@example.invalid');
    expect(repeatExisting.customerRef).toBe(existingRefs[1]);
    const repeatGenerated = await fake.createPaymentSetup(first.customerRef, 'first@example.invalid');
    expect(repeatGenerated.customerRef).toBe(first.customerRef);
    expect(repeatGenerated.setupId).not.toBe(first.setupId);
    await expect(fake.completePaymentSetup(repeatGenerated.setupId, first.customerRef)).resolves.toEqual({ paymentMethodRef: 'pm_fake_visa' });
  });

  it('gives a client secret only while bank verification is pending, and can report fees late', async () => {
    const fake = new FakePaymentProvider({ now: () => noon });
    fake.scriptCharges('processing');
    const pending = await fake.createCharge(request('pay:o7:1'));
    expect(pending.clientSecret).toBeNull();
    fake.requireAction(pending.objectId);
    expect(await fake.retrievePayment(pending.objectId)).toMatchObject({
      status: 'requires_action', clientSecret: pending.objectId + '_secret_sandbox', failureCode: 'authentication_required',
    });
    fake.settleCharge(pending.objectId, 'succeeded');
    expect(await fake.retrieveCharge(pending.objectId)).toMatchObject({ clientSecret: null, failureCode: null });

    fake.deferFees = true;
    const late = await fake.createCharge(request('pay:o8:1'));
    expect(late).toMatchObject({ status: 'succeeded', feeMinor: null });
    expect(await fake.listTransactions(range)).toContainEqual(expect.objectContaining({
      objectId: late.objectId, feeMinor: 91, netMinor: 2029,
    }));
    fake.revealFee(late.objectId);
    expect((await fake.retrieveCharge(late.objectId)).feeMinor).toBe(91);
    expect(await fake.listTransactions(range)).toHaveLength(2);
  });
});

describe('payment recovery', () => {
  it('retains the charge when the response is lost and a same-key resend returns it', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('lost_response');
    const req = request('pay:o3:1');
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(fake.chargeCount()).toBe(1);
    expect((await fake.createCharge(req)).status).toBe('succeeded');
    expect(fake.chargeCount()).toBe(1);
  });

  it('distinguishes a failure before dispatch and permits an identical in-window replay', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('transport_error');
    const req = request('pay:o4:1');
    await expect(fake.createCharge(req)).rejects.toMatchObject({ dispatch: 'not_dispatched' });
    expect(fake.chargeCount()).toBe(0);
    expect(await fake.replayCreate(req, req.operationKey)).toMatchObject({ status: 'succeeded' });
    expect(fake.chargeCount()).toBe(1);
  });

  it('retrieves a known object and replays the original create after a lost reply, without dispatching again', async () => {
    const fake = new FakePaymentProvider();
    const provider: PaymentProvider = fake;
    const req = request('pay:o3:1');
    fake.scriptCharges('lost_response');
    await expect(provider.createCharge(req)).rejects.toMatchObject({ dispatch: 'unknown' });
    await expect(provider.replayCreate(req, 'different-key')).rejects.toThrow(/key/);
    await expect(provider.replayCreate({ ...req, amountMinor: 1 }, req.operationKey)).rejects.toThrow(/different request/);
    const payment = await provider.replayCreate(req, req.operationKey);
    expect(await provider.retrievePayment(payment.objectId)).toEqual(payment);
    expect(fake.chargeCount()).toBe(1);
  });

  it('uses scoped reconciliation at the exact replay-window boundary after a lost reply', async () => {
    let time = noon.getTime();
    const fake = new FakePaymentProvider({ now: () => new Date(time) });
    const req = request('pay:o3:1');
    const lookup = { provider: fake.name, account: fake.account, environment: fake.environment, attemptId: req.metadata.attempt_id };
    fake.scriptCharges('lost_response');
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderUnavailableError);
    time += fake.createReplayWindowMs - 1;
    const payment = await fake.replayCreate(req, req.operationKey);
    time++;
    await expect(fake.replayCreate(req, req.operationKey)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(await fake.reconcilePayment(lookup)).toEqual({ status: 'found', payment });
    expect(await fake.reconcilePayment({ ...lookup, account: 'acct_other' })).toEqual({ status: 'uncertain' });
    expect(await fake.reconcilePayment({ ...lookup, provider: 'stripe' })).toEqual({ status: 'uncertain' });
    expect(await fake.reconcilePayment({ ...lookup, environment: 'live' })).toEqual({ status: 'uncertain' });
    expect(await fake.retrievePayment(payment.objectId)).toEqual(payment);
    expect(fake.chargeCount()).toBe(1);
  });

  it('keeps absent or ambiguous reconciliation uncertain and never dispatches an untracked replay', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:o1:1');
    const lookup = { provider: fake.name, account: fake.account, environment: fake.environment, attemptId: req.metadata.attempt_id };
    await expect(fake.replayCreate(req, req.operationKey)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(await fake.reconcilePayment(lookup)).toEqual({ status: 'uncertain' });
    expect(fake.chargeCount()).toBe(0);
    await fake.createCharge(req);
    await fake.createCharge({ ...req, operationKey: 'legacy:duplicate' });
    expect(await fake.reconcilePayment(lookup)).toEqual({ status: 'uncertain' });
    expect(fake.chargeCount()).toBe(2);
  });

  it('does not create any charge on a replay after an expired, unsuccessful dispatch', async () => {
    let time = noon.getTime();
    const fake = new FakePaymentProvider({ now: () => new Date(time) });
    const req = request('pay:o4:1');
    fake.scriptCharges('transport_error');
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderUnavailableError);
    time += fake.createReplayWindowMs;
    await expect(fake.replayCreate(req, req.operationKey)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    const scope = { provider: fake.name, account: fake.account, environment: fake.environment };
    expect(await fake.reconcilePayment({ ...scope, attemptId: req.metadata.attempt_id })).toEqual({ status: 'uncertain' });
    expect(fake.chargeCount()).toBe(0);
  });

  it('blocks the key of a payment that never arrived, so that the original can never charge', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:block:1');
    const block = (await fake.blockCharge(req))!;
    expect(block).toMatchObject({ status: 'processing', block: true, amountMinor: 2120, currency: 'USD', operationKey: req.operationKey, clientSecret: null, feeMinor: null });
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    await expect(fake.replayCreate(req, req.operationKey)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect(await fake.blockCharge(req)).toEqual(block); // the same answer again, not a second one
    expect(await fake.reconcilePayment({ provider: fake.name, account: fake.account, environment: fake.environment, attemptId: req.metadata.attempt_id })).toEqual({ status: 'found', payment: block });
    expect(() => fake.settleCharge(block.objectId, 'succeeded')).toThrow(/never confirmed/);
    expect(() => fake.requireAction(block.objectId)).toThrow(/never confirmed/);
    expect(await fake.cancelPayment(block.objectId)).toBe('canceled');
    expect(await fake.retrievePayment(block.objectId)).toEqual({ ...block, status: 'canceled' });
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
    expect([fake.chargeCount(), await fake.listTransactions({ from: new Date(0), to: new Date('2100-01-01') })]).toEqual([0, []]);
  });

  it('blocks nothing when the original arrived, the bank gives no clear answer, or the answer is lost', async () => {
    const fake = new FakePaymentProvider();
    const paid = request('pay:block:2');
    const payment = await fake.createCharge(paid);
    expect(await fake.blockCharge(paid)).toBeNull();
    expect(await fake.retrievePayment(payment.objectId)).toEqual(payment);
    const req = request('pay:block:3');
    fake.scriptBlocks('uncertain', 'lost_response');
    expect(await fake.blockCharge(req)).toBeNull();
    const lookup = { provider: fake.name, account: fake.account, environment: fake.environment, attemptId: req.metadata.attempt_id };
    expect(await fake.reconcilePayment(lookup)).toEqual({ status: 'uncertain' });
    expect(await fake.blockCharge(req)).toBeNull();
    expect(await fake.reconcilePayment(lookup)).toMatchObject({ status: 'found', payment: { status: 'processing', block: true } });
  });

  it('finds the real payment and not the block when the provider has both', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:block:5');
    await fake.blockCharge(req);
    fake.forgetKey(req.operationKey);
    const real = await fake.createCharge(req);
    expect(await fake.reconcilePayment({ provider: fake.name, account: fake.account, environment: fake.environment, attemptId: req.metadata.attempt_id })).toEqual({ status: 'found', payment: real });
    expect(fake.chargeCount()).toBe(1);
  });

  it('blocks a key whose original request is known not to have reached the provider', async () => {
    const fake = new FakePaymentProvider();
    const req = request('pay:block:4');
    fake.scriptCharges('transport_error');
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderUnavailableError);
    expect(await fake.blockCharge(req)).toMatchObject({ status: 'processing', block: true });
    await expect(fake.createCharge(req)).rejects.toBeInstanceOf(ProviderReplayUnavailableError);
  });

  it('reports uncertain cancellation, idempotent cancellation and already-captured payments', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('requires_action');
    const pending = await fake.createCharge(request('pay:o1:1'));
    fake.scriptCancellations('uncertain');
    expect(await fake.cancelPayment(pending.objectId)).toBe('uncertain');
    expect(await fake.retrievePayment(pending.objectId)).toEqual(pending);
    expect(await fake.cancelPayment(pending.objectId)).toBe('canceled');
    expect(await fake.cancelPayment(pending.objectId)).toBe('canceled');
    expect(await fake.retrievePayment(pending.objectId)).toMatchObject({
      status: 'canceled', feeMinor: null, clientSecret: null,
    });
    expect(() => fake.settleCharge(pending.objectId, 'succeeded')).toThrow();
    const captured = await fake.createCharge(request('pay:o2:1'));
    expect(await fake.cancelPayment(captured.objectId)).toBe('already_captured');
    expect(await fake.retrievePayment(captured.objectId)).toEqual(captured);
    expect(await fake.cancelPayment('pi_fake_unknown')).toBe('uncertain');
  });

  it('recovers a canceled payment after losing the provider cancellation reply', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('processing');
    const pending = await fake.createCharge(request('pay:o1:1'));
    fake.scriptCancellations('lost_response');
    expect(await fake.cancelPayment(pending.objectId)).toBe('uncertain');
    expect(await fake.retrievePayment(pending.objectId)).toMatchObject({ status: 'canceled' });
    expect(await fake.cancelPayment(pending.objectId)).toBe('canceled');
    expect(fake.chargeCount()).toBe(1);
  });
});

describe('refund recovery and identity', () => {
  it('refunds idempotently by remedy key and refuses over-refund', async () => {
    const fake = new FakePaymentProvider();
    const charge = await fake.createCharge(request('pay:o5:1'));
    const req = { remedyKey: 'r:1', chargeObjectId: charge.objectId, amountMinor: 2120 };
    const first = await fake.createRefund(req);
    expect(await fake.createRefund(req)).toEqual(first);
    await expect(fake.createRefund({ ...req, amountMinor: 1 })).rejects.toThrow(/different request/);
    await expect(fake.createRefund({ ...req, remedyKey: 'r:2', amountMinor: 1 })).rejects.toThrow(/exceeds/);
  });

  it('keeps two equal refunds on the same charge apart by scoped object and operation identity', async () => {
    const objectIdNamespace = 'scoped-refund-fixture';
    const fake = new FakePaymentProvider({ account: 'acct_fixture', objectIdNamespace });
    const charge = await fake.createCharge(request('pay:o5:1'));
    const req = { chargeObjectId: charge.objectId, currency: 'USD', amountMinor: 1000 };
    const first = await fake.createRefund({ ...req, remedyKey: 'remedy-1', refundAttemptId: 'attempt-1', operationKey: 'send-1' });
    const second = await fake.createRefund({ ...req, remedyKey: 'remedy-2', refundAttemptId: 'attempt-2', operationKey: 'send-2' });
    expect(first.objectId).not.toBe(second.objectId);
    expect(await fake.retrieveRefund(first.objectId)).toMatchObject({
      ...req, remedyKey: 'remedy-1', refundAttemptId: 'attempt-1', operationKey: 'send-1',
      provider: 'fake', account: 'acct_fixture', environment: 'test',
    });
    expect(await fake.retrieveRefund(second.objectId)).toEqual(second);
    const other = new FakePaymentProvider({ account: 'acct_other', objectIdNamespace });
    await expect(other.retrieveRefund(first.objectId)).rejects.toThrow(/unknown refund/);
    const otherCharge = await other.createCharge(request('pay:other:1'));
    const otherRefund = await other.createRefund({
      ...req, chargeObjectId: otherCharge.objectId, remedyKey: 'remedy-1', refundAttemptId: 'attempt-1', operationKey: 'send-1',
    });
    expect(otherRefund.objectId).toBe(first.objectId);
    expect(otherRefund.account).toBe('acct_other');
  });

  it('rejects uncaptured charges or mismatched currency before reserving a refund', async () => {
    const fake = new FakePaymentProvider();
    fake.scriptCharges('processing');
    const pending = await fake.createCharge(request('pay:o5:1'));
    const req = {
      remedyKey: 'remedy-1', refundAttemptId: 'attempt-1', operationKey: 'send-1',
      chargeObjectId: pending.objectId, currency: 'USD', amountMinor: 1200,
    };
    await expect(fake.createRefund(req)).rejects.toThrow(/cannot refund/);
    fake.settleCharge(pending.objectId, 'succeeded');
    await expect(fake.createRefund({ ...req, currency: 'GBP' })).rejects.toThrow(/currency/);
    await expect(fake.createRefund(req)).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('replays the same pending refund after a lost response and changes identity only after failure', async () => {
    const fake = new FakePaymentProvider();
    const charge = await fake.createCharge(request('pay:o5:1'));
    const req = {
      remedyKey: 'remedy-1', refundAttemptId: 'attempt-1', operationKey: 'send-1',
      chargeObjectId: charge.objectId, currency: 'USD', amountMinor: 1200,
    };
    const retry = { ...req, refundAttemptId: 'attempt-2', operationKey: 'send-2' };
    fake.scriptRefunds('lost_pending_response');
    await expect(fake.createRefund(req)).rejects.toMatchObject({ dispatch: 'unknown' });
    const first = await fake.createRefund(req);
    expect(first).toMatchObject({ status: 'pending' });
    await expect(fake.createRefund(retry)).rejects.toThrow(/failed/);
    fake.settleRefund(first.objectId, 'failed');
    expect(await fake.createRefund(req)).toMatchObject({ objectId: first.objectId, status: 'failed' });
    await expect(fake.createRefund({ ...retry, refundAttemptId: req.refundAttemptId })).rejects.toThrow(/attempt/);
    await expect(fake.createRefund({ ...retry, amountMinor: 1000 })).rejects.toThrow(/different request/);
    const second = await fake.createRefund(retry);
    expect(second).toMatchObject({ status: 'succeeded', refundAttemptId: 'attempt-2' });
    expect(second.objectId).not.toBe(first.objectId);
    expect(await fake.createRefund(retry)).toEqual(second);
    await expect(fake.createRefund({ ...req, remedyKey: 'another', refundAttemptId: 'another', operationKey: 'another', amountMinor: 921 })).rejects.toThrow(/exceeds/);
  });

  it('reuses the same key after a transport failure or a lost refund settlement reply', async () => {
    const fake = new FakePaymentProvider();
    const charge = await fake.createCharge(request('pay:o5:1'));
    const req = { remedyKey: 'r:1', chargeObjectId: charge.objectId, amountMinor: 2120 };
    fake.scriptRefunds('transport_error', 'lost_response');
    await expect(fake.createRefund(req)).rejects.toMatchObject({ dispatch: 'not_dispatched' });
    await expect(fake.createRefund(req)).rejects.toMatchObject({ dispatch: 'unknown' });
    const refund = await fake.createRefund(req);
    expect(refund.status).toBe('succeeded');
    expect(await fake.createRefund(req)).toEqual(refund);
    await expect(fake.createRefund({ ...req, remedyKey: 'r:2', amountMinor: 1 })).rejects.toThrow(/exceeds/);
  });
});

describe('verified events', () => {
  it('signs and verifies events and rejects tampering or malformed signatures', () => {
    const fake = new FakePaymentProvider();
    const { rawBody, headers } = fake.signEvent('charge.updated', 'pi_fake_9', 'evt_1');
    expect(fake.verifyEvent(Buffer.from(rawBody), headers)).toEqual({
      eventId: 'evt_1', type: 'charge.updated', objectId: 'pi_fake_9', account: fake.account, environment: 'test',
    });
    expect(() => fake.verifyEvent(Buffer.from(rawBody.replace('pi_fake_9', 'pi_fake_8')), headers)).toThrow(InvalidSignatureError);
    expect(() => fake.verifyEvent(Buffer.from(rawBody), {})).toThrow(InvalidSignatureError);
    expect(() => fake.verifyEvent(Buffer.from(rawBody), { 'x-fake-signature': [headers['x-fake-signature']] })).toThrow(InvalidSignatureError);
    expect(() => fake.verifyEvent(Buffer.from(rawBody), { 'x-fake-signature': headers['x-fake-signature'] + 'z' })).toThrow(InvalidSignatureError);
    const wrong = new FakePaymentProvider({ webhookSecret: 'synthetic_other' });
    expect(() => wrong.verifyEvent(Buffer.from(rawBody), headers)).toThrow(InvalidSignatureError);
  });

  it('rejects signed malformed event payloads', () => {
    const webhookSecret = 'synthetic_webhook';
    const fake = new FakePaymentProvider({ webhookSecret });
    for (const body of ['null', 'invalid JSON', '{"id":"evt","type":"charge.updated","objectId":"pi","account":"acct","livemode":"false"}']) {
      const raw = Buffer.from(body);
      const signature = createHmac('sha256', webhookSecret).update(raw).digest('hex');
      expect(() => fake.verifyEvent(raw, { 'x-fake-signature': signature })).toThrow(InvalidSignatureError);
    }
  });
});

describe('balance observations', () => {
  it('reports fee and net together, so amount = fee + net in every observation', async () => {
    const fake = new FakePaymentProvider({ now: () => noon });
    const charge = await fake.createCharge(request('pay:o6:1'));
    const [first] = await fake.listTransactions(range);
    expect(first).toEqual({
      transactionId: 'txn_fake_' + charge.objectId, objectId: charge.objectId, kind: 'charge', amountMinor: 2120,
      feeMinor: 91, netMinor: 2029, currency: 'USD', createdAt: noon,
    });
    for (const feeMinor of [70, 75, 91]) {
      fake.setFee(first.transactionId, feeMinor);
      const [current] = await fake.listTransactions(range);
      expect(current).toMatchObject({ transactionId: first.transactionId, feeMinor, netMinor: 2120 - feeMinor });
      expect(current.amountMinor).toBe(current.feeMinor + current.netMinor);
      expect((await fake.retrievePayment(charge.objectId)).feeMinor).toBe(feeMinor);
    }
    expect(first).toMatchObject({ feeMinor: 91, netMinor: 2029 });
    expect(() => fake.setFee(charge.objectId, 70)).toThrow(/transaction/);
    expect(() => fake.setFee(first.transactionId, -1)).toThrow();
  });

  it('lists balance transactions with an injected net difference as an invalid-input fixture', async () => {
    const fake = new FakePaymentProvider({ now: () => noon });
    const charge = await fake.createCharge(request('pay:o6:1'));
    fake.overrideNet(charge.objectId, -1);
    const [txn] = await fake.listTransactions(range);
    expect(txn).toEqual({
      transactionId: 'txn_fake_' + charge.objectId, objectId: charge.objectId, kind: 'charge', amountMinor: 2120,
      feeMinor: 91, netMinor: 2028, currency: 'USD', createdAt: noon,
    });
    expect(txn.amountMinor).not.toBe(txn.feeMinor + txn.netMinor);
  });

  it('reports captured charges and settled refunds once, using the report date and half-open range', async () => {
    let time = noon.getTime();
    const fake = new FakePaymentProvider({ now: () => new Date(time) });
    const charge = await fake.createCharge(request('pay:o6:1'));
    fake.scriptRefunds('pending');
    const refund = await fake.createRefund({ remedyKey: 'r:1', chargeObjectId: charge.objectId, amountMinor: 1200 });
    const later = new Date('2026-12-07T16:00:00.000Z');
    fake.setReportedAt(charge.objectId, new Date('2026-12-07T00:00:00.000Z'));
    fake.setAvailableAt(charge.objectId, later);
    fake.overrideCurrency(charge.objectId, 'GBP');
    expect(await fake.listTransactions(range)).toEqual([]);
    time = later.getTime();
    fake.settleRefund(refund.objectId, 'succeeded');
    fake.settleRefund(refund.objectId, 'succeeded');
    const txns = await fake.listTransactions(range);
    expect(txns).toEqual([
      expect.objectContaining({ objectId: charge.objectId, currency: 'GBP', createdAt: range.from }),
      expect.objectContaining({
        transactionId: 'txn_fake_' + refund.objectId, objectId: refund.objectId, kind: 'refund',
        feeMinor: 0, amountMinor: -1200, netMinor: -1200, currency: 'USD',
      }),
    ]);
    fake.setReportedAt(refund.objectId, range.to);
    expect(await fake.listTransactions(range)).toHaveLength(1);
    txns[0].createdAt.setTime(0);
    expect((await fake.listTransactions(range))[0].createdAt).toEqual(range.from);
  });
});
