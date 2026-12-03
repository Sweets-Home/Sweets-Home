import { createApiClient, offersToCheckout, randomId, type ApiClient } from '@sah/contracts';
import { describe, expect, it } from 'vitest';
import { createSandboxHandler, sandboxMarketId } from './sandbox';

function setup() {
  const handler = createSandboxHandler();
  const signIn = async (personId: string): Promise<ApiClient> => {
    let token: string | null = null;
    const client = createApiClient({
      baseUrl: 'http://sandbox.test',
      getToken: () => token,
      fetchImpl: async (input, init) => handler(new Request(input, init)),
    });
    token = (await client.signIn(personId)).token;
    return client;
  };
  return { signIn };
}

async function quote(client: ApiClient, card = 'pm_fake_visa') {
  const { listings } = await client.discovery(sandboxMarketId);
  const offers = await client.preview({
    marketId: sandboxMarketId,
    sellers: listings.map((listing) => ({
      makerId: listing.maker.id, lines: [{ listingVersionId: listing.versionId, quantity: 1 }],
    })),
  });
  return offersToCheckout(offers.offers, sandboxMarketId, randomId(), card);
}

describe('fixture API journeys', () => {
  it('prices two independent maker portions, resolves a checkout and isolates other buyers', async () => {
    const { signIn } = setup();
    const first = await signIn('buyer-one');
    const other = await signIn('buyer-two');
    const request = await quote(first);
    const result = await first.checkout(request);
    expect(result.orders.map((order) => [order.makerId, order.totalMinor, order.chargedMinor])).toEqual([
      ['a', 2120, 0], ['b', 1590, 0],
    ]);
    expect(await first.intent(request.clientIntentId)).toMatchObject({ clientIntentId: request.clientIntentId });
    await expect(other.intent(request.clientIntentId)).rejects.toMatchObject({ status: 404 });
    await expect(other.order(result.orders[0].sellerOrderId)).rejects.toMatchObject({ status: 404 });
    expect((await other.intents()).intents).toEqual([]);
  });

  it('keeps checkout identity scoped when two buyers submit the same client-provided ID', async () => {
    const { signIn } = setup();
    const first = await signIn('buyer-one');
    const other = await signIn('buyer-two');
    const request = await quote(first);
    const prior = await first.checkout(request);
    const second = await other.checkout({ ...await quote(other), clientIntentId: request.clientIntentId });
    expect(second.sessionId).not.toBe(prior.sessionId);
    expect((await first.intent(request.clientIntentId)).sessionId).toBe(prior.sessionId);
    expect((await other.intent(request.clientIntentId)).sessionId).toBe(second.sessionId);
  });

  it('retains an expired purchase and links a reviewed maker revision for later history reads', async () => {
    const { signIn } = setup();
    const buyer = await signIn('buyer-one');
    const maker = await signIn('maker-a');
    const request = await quote(buyer);
    await maker.dev.advanceClock(900_000);
    await expect(buyer.checkout(request)).rejects.toMatchObject({ code: 'checkout_rejected' });
    const prior = await buyer.intent(request.clientIntentId);
    const offer = prior.rejected.find((entry) => entry.makerId === 'b')?.offer;
    expect(offer).toBeDefined();
    const newId = randomId();
    const revision = { clientIntentId: prior.clientIntentId, makerId: 'b', offerDigest: offer!.digest };
    const replacement = await buyer.checkout({
      ...offersToCheckout([offer!], sandboxMarketId, newId, request.paymentMethodRef), revises: revision,
    });
    expect(replacement.revises).toEqual(revision);
    const reopened = await buyer.intent(prior.clientIntentId);
    expect(reopened.revisedBy).toEqual([{ ...revision, clientIntentId: newId }]);
    expect(reopened.rejected.map((entry) => entry.makerId)).toEqual(['a', 'b']);
  });

  it('shows a prior claim, rejects a different card, and creates a new intent after an explicit repeat', async () => {
    const { signIn } = setup();
    const client = await signIn('buyer-one');
    const request = await quote(client);
    const earlier = await client.checkout(request);
    const duplicate = await quote(client);
    expect(await client.checkout(duplicate)).toMatchObject({ claimedBy: earlier.clientIntentId });
    const different = await quote(client, 'pm_fake_declined');
    await expect(client.checkout(different)).rejects.toMatchObject({
      code: 'purchase_in_progress', details: { purchase: { clientIntentId: earlier.clientIntentId }, differs: ['payment_method'] },
    });
    const repeat = await client.checkout({ ...different, repeatOf: earlier.clientIntentId });
    expect(repeat.clientIntentId).toBe(different.clientIntentId);
    expect((await client.intents()).intents).toHaveLength(2);
  });

  it('opens the maker queue at release, charges only the accepted maker, and earns on verified pickup', async () => {
    const { signIn } = setup();
    const customer = await signIn('buyer-one');
    const maker = await signIn('maker-a');
    const result = await customer.checkout(await quote(customer));
    const id = result.orders[0].sellerOrderId;
    expect((await maker.makerQueue()).orders).toEqual([]);
    expect((await customer.order(id)).status).toBe('held');
    await expect(maker.order(id)).rejects.toMatchObject({ status: 404 });
    await expect(maker.accept(id, 1)).rejects.toMatchObject({ status: 404 });
    await maker.dev.advanceClock(300_000);
    expect((await maker.order(id)).status).toBe('maker_pending');
    const foreignMaker = await signIn('maker-b');
    await expect(foreignMaker.order(id)).rejects.toMatchObject({ status: 404 });
    const queued = (await maker.makerQueue()).orders[0];
    expect(queued.status).toBe('maker_pending');
    await maker.accept(id, queued.version);
    const confirmed = await customer.intent(result.clientIntentId);
    expect(confirmed.orders.map((order) => order.chargedMinor)).toEqual([2120, 0]);
    expect((await maker.statement()).totals.pendingMinor).toBe(1680);
    const { code } = await customer.handoffCode(id);
    await expect(maker.submitCode(id, '000000')).rejects.toMatchObject({ code: 'invalid_code' });
    await maker.submitCode(id, code);
    expect((await customer.order(id)).status).toBe('completed');
    expect((await maker.statement()).totals.earnedMinor).toBe(1680);
  });

  it('requires the observed order version and releases stock on free cancellation', async () => {
    const { signIn } = setup();
    const buyer = await signIn('buyer-one');
    const maker = await signIn('maker-a');
    const result = await buyer.checkout(await quote(buyer));
    const { sellerOrderId } = result.orders[0];
    await expect(buyer.cancel(sellerOrderId, 2)).rejects.toMatchObject({ code: 'stale_version' });
    const canceled = await buyer.cancel(sellerOrderId, 1);
    expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', payment: { attempts: [], refunds: [] } });
    await maker.dev.advanceClock(300_000);
    expect((await maker.makerQueue()).orders).toEqual([]);
    await expect(maker.order(sellerOrderId)).rejects.toMatchObject({ status: 404 });
    expect((await buyer.discovery(sandboxMarketId)).listings.find((item) => item.maker.id === 'a')?.available).toBe(4);
  });

  it('retries a declined card or bank action and refunds the charged maker once on cancellation', async () => {
    const { signIn } = setup();
    const buyer = await signIn('buyer-one');
    const maker = await signIn('maker-a');
    const result = await buyer.checkout(await quote(buyer, 'pm_fake_declined'));
    const { sellerOrderId: id } = result.orders[0];
    await maker.dev.advanceClock(300_000);
    const queued = (await maker.makerQueue()).orders[0];
    await maker.accept(id, queued.version);
    expect(await buyer.order(id)).toMatchObject({ status: 'accepted', paymentStatus: 'definite_failure' });
    expect((await buyer.intent(result.clientIntentId)).orders[0].chargedMinor).toBe(0);
    await buyer.retryPayment(id, 'pm_fake_bank');
    expect(await buyer.paymentAction(id)).toMatchObject({ provider: 'fake', paymentMethodRef: 'pm_fake_bank' });
    await buyer.completePaymentAction(id);
    await buyer.dev.approvePaymentAction(id, 'succeeded');
    const confirmed = await maker.order(id);
    expect(confirmed).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
    await maker.makerCancel(id, confirmed.version, 'Fixture cancellation', 'waste');
    await expect(maker.makerCancel(id, confirmed.version, 'Fixture cancellation', 'waste')).rejects.toMatchObject({ code: 'stale_version' });
    const canceled = await buyer.order(id);
    expect(canceled.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
    expect((await buyer.discovery(sandboxMarketId)).listings.find((item) => item.maker.id === 'a')?.available).toBe(3);
    expect((await maker.statement()).lines[0]).toMatchObject({ payableStatus: 'reversed', payableMinor: 0 });
  });

  it('pages checkout history while retaining all prior buyer intent identities', async () => {
    const { signIn } = setup();
    const buyer = await signIn('buyer-one');
    let repeatOf: string | undefined;
    for (let index = 0; index < 11; index++) {
      const body = await quote(buyer);
      const result = await buyer.checkout({ ...body, repeatOf });
      repeatOf = result.clientIntentId;
      for (const order of result.orders) await buyer.cancel(order.sellerOrderId, 1);
    }
    const first = await buyer.intents();
    expect(first.intents).toHaveLength(10);
    expect(first.nextCursor).toBe('10');
    const last = await buyer.intents(first.nextCursor!);
    expect(last.intents).toHaveLength(1);
    expect(last.nextCursor).toBeNull();
    expect(new Set([...first.intents, ...last.intents].map((intent) => intent.clientIntentId)).size).toBe(11);
  });

  it('authorizes reason-required pause and resume in the granted market only', async () => {
    const { signIn } = setup();
    const maker = await signIn('maker-a');
    const buyer = await signIn('buyer-one');
    const staff = await signIn('staff-ops');
    const outside = await signIn('staff-other-ops');
    const expired = await signIn('staff-expired');
    const request = await quote(buyer);
    for (const denied of [maker, buyer, outside, expired]) {
      await expect(denied.ops.pause(sandboxMarketId, 'Sandbox demo')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    }
    await expect(staff.ops.pause(sandboxMarketId, '  ')).rejects.toMatchObject({ status: 422 });
    await staff.ops.pause(sandboxMarketId, 'Sandbox demo');
    expect((await buyer.discovery(sandboxMarketId)).market.checkoutEnabled).toBe(false);
    await expect(buyer.checkout(request)).rejects.toMatchObject({ code: 'market_paused' });
    expect((await buyer.intents()).intents).toEqual([]);
    await staff.ops.resume(sandboxMarketId, 'Coverage restored');
    expect((await buyer.discovery(sandboxMarketId)).market.checkoutEnabled).toBe(true);
    expect((await buyer.checkout(request)).orders).toHaveLength(2);
  });

  it('enforces distinct staff permissions and order scope for timeline and financial evidence', async () => {
    const { signIn } = setup();
    const support = await signIn('staff-support');
    const finance = await signIn('staff-finance');
    const ops = await signIn('staff-ops');
    const buyer = await signIn('buyer-one');
    expect(await support.ops.timeline('o2')).toMatchObject({ orderId: 'o2', marketId: 'm1', status: 'canceled' });
    await expect(support.ops.moneyTrail('o2')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    await expect(support.ops.paymentReview('m1')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    await expect(ops.ops.timeline('ops-outside-order')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    await expect(ops.ops.moneyTrail('ops-outside-order')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    await expect(buyer.ops.moneyTrail('o2')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    expect(await finance.ops.moneyTrail('ops-outside-order')).toMatchObject({ marketId: 'm2' });
    const { orders } = await buyer.checkout(await quote(buyer));
    expect(await ops.ops.moneyTrail(orders[0].sellerOrderId)).toMatchObject({ status: 'held', marketId: 'm1', totalMinor: 2120 });
  });

  it('returns the market-local fixture day interval and avoids pretending to import provider data', async () => {
    const { signIn } = setup();
    const ops = await signIn('staff-ops');
    const localFinance = await signIn('staff-market-finance');
    const globalFinance = await signIn('staff-finance');
    await expect(ops.ops.reconcile('m1', '2026-03-08')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    await expect(localFinance.ops.reconcile('m2', '2026-03-08')).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
    expect(await localFinance.ops.reconcile('m1', '2026-03-08')).toMatchObject({
      imported: false, rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z',
    });
    expect(await globalFinance.ops.reconcile('m1', '2026-11-01')).toMatchObject({
      imported: false, rangeFrom: '2026-11-01T04:00:00.000Z', rangeTo: '2026-11-02T05:00:00.000Z',
    });
    const financeInbox = await globalFinance.ops.paymentReview('m1', { view: 'finance' });
    const scopedInbox = await localFinance.ops.paymentReview('m1', { view: 'finance' });
    expect(financeInbox.deadJobs.length).toBeGreaterThan(scopedInbox.deadJobs.length);
    expect(financeInbox.reconciliationExceptions.length).toBeGreaterThan(scopedInbox.reconciliationExceptions.length);
    expect((await ops.ops.paymentReview('m1')).reconciliationExceptions).toEqual([]);
  });

  it('denies each ungranted inbox selector without returning payment or reconciliation evidence', async () => {
    const { signIn } = setup();
    const ops = await signIn('staff-ops');
    const localFinance = await signIn('staff-market-finance');
    const globalFinance = await signIn('staff-finance');
    const owner = await signIn('staff-owner');
    const denial = { status: 403, code: 'missing_grant', details: { code: 'missing_grant' } };
    for (const staff of [localFinance, globalFinance, owner]) {
      await expect(staff.ops.paymentReview('m1')).rejects.toMatchObject(denial);
    }
    await expect(ops.ops.paymentReview('m1', { view: 'finance' })).rejects.toMatchObject(denial);
    await expect(localFinance.ops.paymentReview('m2', { view: 'finance' })).rejects.toMatchObject(denial);
    expect(await owner.ops.paymentReview('m1', { view: 'finance' })).toMatchObject({
      deadJobs: [{ id: 'job-md-review' }, { id: 'job-platform-review' }], reconciliationExceptions: [],
    });
  });
});
