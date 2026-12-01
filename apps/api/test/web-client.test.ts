import {
  addToBasket, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
} from '@sah/contracts';
import { expect, it } from 'vitest';
import { createSandboxTransport, resolveSandboxBackend } from '../../web/src/lib/sandbox-backend';
import { settleAdmissions } from '../src/modules/orders/checkout';
import { releaseToMaker } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

it('W8-C3 uses the web transport over local HTTP for authenticated checkout and a staged maker acceptance', async () => {
  const { sb, ids } = await freshWorld();
  try {
    const baseUrl = await sb.app.listen({ host: '127.0.0.1', port: 0 });
    const marketId = ids.markets.pilot;
    const backend = resolveSandboxBackend({ environment: 'development', mode: 'real', apiUrl: baseUrl, marketId });
    expect(backend).toMatchObject({ kind: 'real', marketId });
    const wire: { path: string; bearer: boolean; method: string; body?: unknown; status: number }[] = [];
    const transport = createSandboxTransport(backend, {
      pageOrigin: 'http://localhost:3200',
      fetchImpl: async (input, init) => {
        const response = await fetch(input, init);
        const { pathname, search } = new URL(String(input));
        const body = pathname === '/v1/checkouts' && init?.body ? JSON.parse(String(init.body)) : undefined;
        wire.push({
          path: pathname + search, bearer: new Headers(init?.headers).has('authorization'),
          method: init?.method ?? 'GET', status: response.status, body,
        });
        return response;
      },
    });
    const guest = transport.client(() => null);
    expect(await guest.health()).toMatchObject({ status: 'ok', environment: sb.deps.config.APP_ENV });
    expect(await guest.market(marketId)).toMatchObject({ id: marketId, checkoutEnabled: true, currency: 'USD' });
    const discovery = await guest.discovery(marketId);
    expect(discovery.market.id).toBe(marketId);
    const listing = discovery.listings.find((item) => item.listingId === CATALOG_IDS.listings.brownies)!;
    expect(listing).toMatchObject({ versionId: CATALOG_IDS.versions.brownies, maker: { id: CATALOG_IDS.makers.a }, available: 1 });
    expect(await guest.listing(listing.listingId)).toEqual(listing);
    expect(JSON.stringify(discovery)).not.toContain(PRIVATE_PICKUP_MARKER);
    expect(JSON.stringify(listing)).not.toMatch(/kitchenAddress|pickupInstructions|personId/);
    await expect(guest.me()).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });

    const personas = await guest.personas();
    expect(personas.personas.map(({ id }) => id)).toEqual(expect.arrayContaining([ids.people.buyer1, ids.people.buyer2, ids.people.makerA]));
    expect(JSON.stringify(personas)).not.toMatch(/email|token|kitchenAddress/);
    async function signIn(id: string) {
      const session = await guest.signIn(id);
      expect(session.personId).toBe(id);
      const client = transport.client(() => session.token);
      expect(await client.me()).toMatchObject({ personId: id, grants: [] });
      return client;
    }
    const buyer = await signIn(ids.people.buyer1);
    const stranger = await signIn(ids.people.buyer2);
    const maker = await signIn(ids.people.makerA);
    await expect(buyer.ownedMaker()).rejects.toMatchObject({ status: 404, code: 'maker_not_found' });
    expect(await maker.ownedMaker()).toEqual({ id: CATALOG_IDS.makers.a, personId: ids.people.makerA, marketId });
    expect(await maker.statement()).toMatchObject({ currency: 'USD', lines: [], totals: { pendingMinor: 0 } });

    const pending = await buyer.setupPayment();
    expect(pending.provider).toBe('fake');
    await stranger.setupPayment();
    await expect(stranger.completePayment(pending.setupId)).rejects.toMatchObject({ status: 422, code: 'payment_setup_not_owned' });
    const paymentMethodRef = await transport.setupFakeCard(buyer);
    expect(paymentMethodRef).toEqual(expect.any(String));
    expect(paymentMethodRef).not.toBe('');
    const store = memoryCheckoutStore();
    const empty = await getOrCreateCart(store, ids.people.buyer1, marketId);
    const draft = await replaceCartLines(store, ids.people.buyer1, empty, addToBasket([], listing));
    const flow = createCheckoutFlow(buyer, store, ids.people.buyer1);
    flow.setSelection(draft, paymentMethodRef);
    const review = await flow.prepareCheckout();
    expect(review).toMatchObject({ step: 'review', binding: { marketId, paymentMethodRef }, offers: [{
      makerId: CATALOG_IDS.makers.a, totalMinor: 2120, lines: [{ listingVersionId: listing.versionId }],
    }] });
    expect(wire.filter(({ path }) => path === '/v1/checkouts')).toEqual([]);
    if (review.step !== 'review') throw new Error('A review is required to submit the test checkout');
    const placed = await flow.placeRequest(review);
    expect(placed).toMatchObject({ step: 'result', disposition: 'own' });
    if (placed.step !== 'result') throw new Error('Expected an owned checkout result');
    await settleAdmissions();
    const receipt = placed.result.status === 'processing' ? (await flow.pollOutcome(placed)).result : placed.result;
    expect(receipt).toMatchObject({
      status: 'complete', marketId, paymentMethodRef, pendingMakers: [],
      orders: [{ makerId: CATALOG_IDS.makers.a, currentStatus: 'held', totalMinor: 2120, chargedMinor: 0 }],
    });
    expect(wire.filter(({ path }) => path === '/v1/checkouts')).toEqual([
      expect.objectContaining({ method: 'POST', bearer: true, status: expect.any(Number), body: expect.objectContaining({
        marketId, paymentMethodRef, clientIntentId: receipt.clientIntentId, basketDigest: receipt.basketDigest,
      }) }),
    ]);
    expect(await buyer.checkoutReceipt(receipt.lookup!, receipt.clientIntentId)).toEqual(receipt);
    await expect(stranger.intent(receipt.clientIntentId)).rejects.toMatchObject({ status: 404, code: 'intent_not_found' });
    expect((await stranger.intents()).intents).toEqual([]);
    const orderId = receipt.orders[0].sellerOrderId;
    expect(await maker.makerQueue()).toEqual({ orders: [] });
    await releaseToMaker(sb);
    const queue = await maker.makerQueue();
    expect(queue.orders).toMatchObject([{ id: orderId, status: 'maker_pending', paymentStatus: 'none' }]);
    await expect(stranger.order(orderId)).rejects.toMatchObject({ status: 404 });
    const staged = await maker.accept(orderId, queue.orders[0].version);
    expect(staged).toMatchObject({
      operationUrl: '/v1/operations/' + staged.operationId, order: { id: orderId, status: 'accepted', paymentStatus: 'processing' },
    });
    expect((await buyer.intent(receipt.clientIntentId)).orders[0]).toMatchObject({ currentStatus: 'accepted', chargedMinor: 0 });
    expect(sb.fake.calls.createCharge).toEqual([]);
    expect(sb.fake.calls.createRefund).toEqual([]);
    expect(wire.filter(({ path }) => path === '/health').every(({ bearer }) => !bearer)).toBe(true);
  } finally {
    await sb.app.close();
  }
});
