import {
  addToBasket, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type ApiClient, type CheckoutOutcome, type PublicListing,
} from '@sah/contracts';
import { PILOT_MARKET_ID } from '../src/config';
import { fixtureFetch } from '../src/fixtures';

const clientFor = (personId: string) =>
  createApiClient({ baseUrl: 'http://localhost:3000', getToken: () => `fixture-session-${personId}`, fetchImpl: fixtureFetch });
const buyer = clientFor('sandbox-buyer');
const maker = clientFor('sandbox-maker');
const store = memoryCheckoutStore();

/** Places one request through the shared checkout controller, as the app does. */
async function place(client: ApiClient, items: PublicListing[], card: string): Promise<CheckoutOutcome> {
  const cart = await getOrCreateCart(store, 'buyer', PILOT_MARKET_ID);
  const updated = await replaceCartLines(store, 'buyer', cart, items.reduce((lines, item) => addToBasket(lines, item), [] as ReturnType<typeof addToBasket>));
  const flow = createCheckoutFlow(client, store, 'buyer');
  flow.setSelection(updated, card);
  const prompt = await flow.prepareCheckout();
  if (!('binding' in prompt) || prompt.step !== 'review') throw new Error(`expected a review prompt, got ${prompt.step}`);
  const outcome = await flow.placeRequest(prompt) as CheckoutOutcome;
  expect(outcome.step).toBe('result');
  await flow.acknowledge(outcome);
  return outcome;
}

afterEach(() => { jest.useRealTimers(); });

/** The in-app sandbox backend must satisfy the shared checkout controller end to end. */
it('prices, places once and answers a lookup for the same request', async () => {
  // This shared fixture's later journeys move forward through December 7–9.
  // Using the wall clock here makes those requests look like earlier duplicates.
  jest.useFakeTimers({ now: Date.parse('2026-12-06T15:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const { listings } = await buyer.discovery(PILOT_MARKET_ID);
  const outcome = await place(buyer, [listings[0], listings[1]], 'pm_fake_visa');
  expect(outcome.result.orders.map((order) => order.totalMinor)).toEqual([2120, 1590]);
  expect((await buyer.intent(outcome.result.clientIntentId)).orders).toHaveLength(2);
  expect((await buyer.listing(listings[0].listingId)).available).toBe(listings[0].available - 1);

  // The placed order can be read and cancelled for free, which returns its stock.
  const orderId = outcome.result.orders[0].sellerOrderId;
  const placed = await buyer.order(orderId);
  expect(placed.status).toBe('held');
  await expect(buyer.cancel(orderId, placed.version + 1)).rejects.toMatchObject({ code: 'stale_version' });
  const canceled = await buyer.cancel(orderId, placed.version);
  expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [] });
  expect((await buyer.listing(listings[0].listingId)).available).toBe(listings[0].available);
  expect((await buyer.intent(outcome.result.clientIntentId)).orders[0].currentStatus).toBe('canceled');
});

it('plays both sides: maker accepts, pickup code completes, and the statement shows the earning', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-07T15:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const { listings } = await buyer.discovery(PILOT_MARKET_ID);
  const outcome = await place(buyer, [listings[0]], 'pm_fake_visa');
  const orderId = outcome.result.orders[0].sellerOrderId;
  expect((await maker.ownedMaker()).id).toBe(listings[0].maker.id);
  expect((await maker.makerQueue()).orders.map((order) => order.id)).not.toContain(orderId); // still in the free-cancel buffer

  jest.setSystemTime(Date.parse('2026-12-07T15:06:00.000Z'));
  const queued = (await maker.makerQueue()).orders.find((order) => order.id === orderId)!;
  expect(queued).toMatchObject({ status: 'maker_pending', nextActions: ['accept', 'decline'] });
  expect(queued.totals).toMatchObject({ commissionMinor: 320, makerPayableMinor: 1680 });
  await expect(maker.accept(orderId, queued.version - 1)).rejects.toMatchObject({ code: 'stale_version' });
  const accepted = await maker.accept(orderId, queued.version);
  expect(accepted.order).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
  expect((await buyer.intent(outcome.result.clientIntentId)).orders[0]).toMatchObject({ currentStatus: 'confirmed', chargedMinor: 2120 });

  const { code } = await buyer.handoffCode(orderId);
  await expect(maker.submitCode(orderId, code === '000000' ? '111111' : '000000')).rejects.toMatchObject({ code: 'invalid_code', details: { remainingAttempts: 4 } });
  await expect(maker.submitCode(orderId, code)).resolves.toMatchObject({ status: 'completed' });
  expect((await buyer.order(orderId)).status).toBe('completed');

  const statement = await maker.statement();
  const line = statement.lines.find((entry) => entry.sellerOrderId === orderId)!;
  expect(line).toMatchObject({ payableStatus: 'earned', makerPayableMinor: 1680, commissionMinor: 320, earningReason: 'verified_handoff' });
  expect(line.eligibleAt).toBe('2026-12-09T15:06:00.000Z');
});

it('retries a declined card, then lets the maker cancel before pickup with a full refund', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-08T15:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const { listings } = await buyer.discovery(PILOT_MARKET_ID);
  const before = listings[0].available;
  const outcome = await place(buyer, [listings[0]], 'pm_fake_declined');
  const orderId = outcome.result.orders[0].sellerOrderId;
  jest.setSystemTime(Date.parse('2026-12-08T15:06:00.000Z'));
  const queued = (await maker.makerQueue()).orders.find((order) => order.id === orderId)!;
  await maker.accept(orderId, queued.version);
  expect(await buyer.order(orderId)).toMatchObject({ status: 'accepted', paymentStatus: 'definite_failure', nextActions: ['cancel', 'retry_payment'] });

  const retried = await buyer.retryPayment(orderId, 'pm_fake_visa');
  expect(retried.order).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
  const confirmed = await maker.order(orderId);
  expect(confirmed.nextActions).toEqual(['enter_handoff_code', 'confirm_handoff', 'maker_cancel']);

  const canceled = await maker.makerCancel(orderId, confirmed.version, 'Canceled by maker before pickup', 'return_to_stock');
  expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled' });
  expect(canceled.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
  expect((await buyer.listing(listings[0].listingId)).available).toBe(before);
  const statement = await maker.statement();
  expect(statement.lines.find((entry) => entry.sellerOrderId === orderId)).toMatchObject({ payableStatus: 'reversed', payableMinor: 0, earningReason: 'order_reversed' });
  expect(statement.adjustments).toEqual([expect.objectContaining({ sellerOrderId: orderId, amountMinor: -91 })]); // 2.9% of $21.20 + $0.30
});

it('lets the bank check finish the same charge, and keeps other makers\' orders out of the queue', async () => {
  jest.useFakeTimers({ now: Date.parse('2026-12-09T15:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  const { listings } = await buyer.discovery(PILOT_MARKET_ID);
  const outcome = await place(buyer, [listings[0], listings[1]], 'pm_fake_bank');
  const [mine, other] = outcome.result.orders.map((order) => order.sellerOrderId);
  jest.setSystemTime(Date.parse('2026-12-09T15:06:00.000Z'));
  const queue = (await maker.makerQueue()).orders.map((order) => order.id);
  expect(queue).toContain(mine);
  expect(queue).not.toContain(other); // Maker B's order is not in Maker A's queue
  await expect(maker.order(other)).rejects.toMatchObject({ code: 'order_not_found' });

  const queued = await maker.order(mine);
  await maker.accept(mine, queued.version);
  expect(await buyer.order(mine)).toMatchObject({ paymentStatus: 'action_required', nextActions: ['cancel', 'complete_payment_action'] });
  expect((await buyer.paymentAction(mine)).provider).toBe('fake');
  await buyer.completePaymentAction(mine);
  await buyer.dev.approvePaymentAction(mine, 'succeeded');
  const paid = await buyer.order(mine);
  expect(paid).toMatchObject({ status: 'confirmed', paymentStatus: 'succeeded' });
  expect(paid.payment.attempts).toHaveLength(1); // the same charge, not a second one
});
