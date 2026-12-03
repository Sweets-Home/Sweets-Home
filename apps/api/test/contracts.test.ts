import { randomUUID } from 'node:crypto';
import {
  CheckoutResult, Discovery, Health, IntentBodyChanged, IntentList, Market, Me, PaymentSetup, Personas, Preview,
  PublicListing, PurchaseInProgress, RecentIntents, Session, Statement, createApiClient, createCheckoutFlow, getOrCreateCart,
  memoryCheckoutStore, offersToCheckout, purchaseIntentId, replaceCartLines, resumePendingCheckout, submitCheckoutOnce,
  type Offer, type PreviewRequest,
} from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';
import { withTx } from '../src/db/pool';
import { loadActor } from '../src/modules/identity/actor';
import { reserveStock } from '../src/modules/inventory/stock';
import { ACCOUNTS, postJournal } from '../src/modules/ledger/journals';
import { createPendingPayable, markPayableEarned } from '../src/modules/ledger/payables';
import { postCaptureJournal } from '../src/modules/ledger/postings';
import { settleAdmissions } from '../src/modules/orders/checkout';
import { registerCheckout } from '../src/modules/orders/registration';
import { getOrder } from '../src/modules/orders/repo';
import { api, checkoutOne, drain, releaseToMaker, setupPayment, tokenFor, type ApiResponse, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, PRIVATE_PICKUP_MARKER, STOCK_IDS } from '../src/sandbox/seed';
import { buildServer } from '../src/server';
import { freshSandbox, freshWorld } from './helpers/sandbox';

const brownieSeller = { makerId: CATALOG_IDS.makers.a, lines: [{ listingVersionId: CATALOG_IDS.versions.brownies, quantity: 1 }] };
const ghorayebaSeller = { makerId: CATALOG_IDS.makers.b, lines: [{ listingVersionId: CATALOG_IDS.versions.ghorayeba, quantity: 1 }] };
const alternateCard = 'pm_fake_other';

async function quote(sb: Sandbox, buyer: string, marketId: string, sellers: PreviewRequest['sellers'] = [brownieSeller]) {
  const response = await api<unknown>(sb, buyer, 'POST', '/v1/checkout/preview', { marketId, sellers });
  expect(response.status).toBe(200);
  return Preview.parse(response.body);
}

async function addBrownieTray(sb: Sandbox, maker: string) {
  const response = await api<unknown>(sb, maker, 'POST', `/v1/listings/${CATALOG_IDS.listings.brownies}/stock`, {
    quantity: 1, reason: 'Spare tray for checkout contract',
  });
  expect(response).toMatchObject({ status: 200, body: { onHand: 2, held: 0, available: 2 } });
}

async function seedAlternateCard(sb: Sandbox, buyer: string) {
  // The fake setup route supplies one card. Add an owned synthetic reference to exercise card changes.
  await sb.deps.pool.query('INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $2)', [buyer, alternateCard]);
}

function conflictError(response: ApiResponse<unknown>, code: string) {
  expect(response.status).toBe(409);
  const error = (response.body as { error?: unknown } | undefined)?.error;
  expect(error).toMatchObject({ code, messageKey: `errors.${code}` });
  return error;
}

type Exchange = { method: string; path: string; status: number; payload: string | undefined };

async function signedClient(sb: Sandbox, buyer: string, observe: (exchange: Exchange) => void) {
  const token = await tokenFor(sb, buyer);
  return createApiClient({
    baseUrl: 'https://checkout.test',
    getToken: () => token,
    fetchImpl: async (input, init) => {
      const request = new Request(input, init);
      const { pathname, search } = new URL(request.url);
      const { method } = request;
      if (method !== 'GET' && method !== 'POST' && method !== 'PUT') throw new Error(`Unexpected method ${method}`);
      const payload = request.body ? await request.text() : undefined;
      const response = await sb.app.inject({
        method, url: pathname + search, payload, headers: Object.fromEntries(request.headers),
      });
      observe({ method, path: pathname + search, status: response.statusCode, payload });
      return new Response(response.body, { status: response.statusCode });
    },
  });
}

async function independentCart(buyer: string, marketId: string, offers: readonly Offer[]) {
  const store = memoryCheckoutStore();
  const empty = await getOrCreateCart(store, buyer, marketId);
  const draft = await replaceCartLines(store, buyer, empty, offers.flatMap((offer) => offer.lines.map((line) => ({
    listingId: line.listingId, versionId: line.listingVersionId, makerId: offer.makerId, makerName: offer.makerId,
    title: line.title, unitPriceMinor: line.unitPriceMinor, currency: offer.currency, quantity: line.quantity,
  }))));
  return { store, draft };
}

function stage<Step extends { step: string }, Kind extends Step['step']>(value: Step, kind: Kind): Extract<Step, { step: Kind }> {
  expect(value.step).toBe(kind);
  return value as Extract<Step, { step: Kind }>;
}

describe('API responses match the shared client contracts', () => {
  it('serves the documented health response from the real API', async () => {
    const app = await buildServer({ config: loadConfig() });
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(200);
      expect(Health.parse(response.json())).toEqual({ status: 'ok', build: 'local', environment: 'test' });
    } finally {
      await app.close();
    }
  });

  it('L3: parses market, persona, sandbox session and signed-in identity responses', async () => {
    const { sb, ids: { markets, people } } = await freshSandbox();
    try {
      for (const market of [
        { id: markets.pilot, code: 'US-MD-PILOT', currency: 'USD', timezone: 'America/New_York', checkoutEnabled: true },
        { id: markets.london, code: 'GB-LDN-SANDBOX', currency: 'GBP', timezone: 'Europe/London', checkoutEnabled: false },
      ]) {
        const response = await sb.app.inject({ method: 'GET', url: `/v1/markets/${market.id}` });
        expect(response.statusCode).toBe(200);
        expect(Market.parse(response.json())).toMatchObject({ ...market, currencyExponent: 2, languages: ['en', 'ar'] });
      }

      const listed = await sb.app.inject({ method: 'GET', url: '/v1/dev/personas' });
      expect(listed.statusCode).toBe(200);
      const { personas } = Personas.parse(listed.json());
      expect(personas.map(({ id }) => id).sort()).toEqual(Object.values(people).sort());

      for (const { personId, displayName, preferredLanguage, grants } of [
        {
          personId: people.support, displayName: 'Support Agent (sandbox)', preferredLanguage: 'en',
          grants: [{ role: 'SUP', marketId: markets.pilot, expiresAt: null }],
        },
        { personId: people.buyer2, displayName: 'Buyer Two (sandbox)', preferredLanguage: 'ar', grants: [] },
      ]) {
        expect(personas).toContainEqual({ id: personId, displayName, preferredLanguage });
        const signedIn = await sb.app.inject({ method: 'POST', url: '/v1/dev/sessions', payload: { personId } });
        expect(signedIn.statusCode).toBe(200);
        expect(signedIn.headers['cache-control']).toBe('no-store');
        const session = Session.parse(signedIn.json());
        expect(session.personId).toBe(personId);

        const me = await sb.app.inject({
          method: 'GET', url: '/v1/me', headers: { authorization: `Bearer ${session.token}` },
        });
        expect(me.statusCode).toBe(200);
        expect(me.headers['cache-control']).toBe('no-store');
        expect(Me.parse(me.json())).toEqual({ personId, displayName, preferredLanguage, grants });
      }

      for (const headers of [{}, { authorization: 'Bearer not-a-token' }]) {
        const rejected = await sb.app.inject({ method: 'GET', url: '/v1/me', headers });
        expect(rejected.statusCode).toBe(401);
        expect(rejected.json()).toEqual({ error: { code: 'unauthenticated', messageKey: 'errors.unauthenticated' } });
      }
    } finally {
      await sb.app.close();
    }
  });

  it('O2/O3: parses public listing and discovery with current availability and allergens', async () => {
    const { sb, ids: { markets, people } } = await freshWorld();
    const listingId = CATALOG_IDS.listings.brownies;
    const listingUrl = `/v1/listings/${listingId}`;
    const pilotUrl = `/v1/discovery?marketId=${markets.pilot}`;
    try {
      const initial = await sb.app.inject({ method: 'GET', url: listingUrl });
      expect(initial.statusCode).toBe(200);
      const published = PublicListing.parse(initial.json());
      expect(published).toMatchObject({
        listingId, versionId: CATALOG_IDS.versions.brownies, title: 'Brownie tray', available: 1,
        currency: 'USD', allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'],
        maker: { id: CATALOG_IDS.makers.a, publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
      });

      const draft = await api(sb, people.makerA, 'PUT', listingUrl, {
        title: 'Unpublished brownie draft', allergensDeclared: ['wheat', 'milk', 'egg', 'soy'],
      });
      expect(draft.status).toBe(200);
      expect(draft.body).toMatchObject({ listingId, version: 2 });

      const sellerOrderId = randomUUID();
      await withTx(sb.deps.pool, (tx) => reserveStock(tx, {
        sellerOrderId, items: [{ stockItemId: STOCK_IDS.brownies, quantity: 1 }], now: sb.clock.now(),
      }));

      const detail = await sb.app.inject({ method: 'GET', url: listingUrl });
      expect(detail.statusCode).toBe(200);
      const rawDetail = detail.json();
      const listing = PublicListing.parse(rawDetail);
      expect(listing).toEqual({ ...published, available: 0 });
      expect(rawDetail).toEqual(listing);

      const pilot = await sb.app.inject({ method: 'GET', url: pilotUrl });
      expect(pilot.statusCode).toBe(200);
      const rawDiscovery = pilot.json();
      const discovery = Discovery.parse(rawDiscovery);
      expect(discovery.market).toMatchObject({ id: markets.pilot, currency: 'USD', checkoutEnabled: true });
      expect(discovery.listings.find((entry) => entry.listingId === listingId)).toEqual(listing);
      expect(discovery.listings).toContainEqual(expect.objectContaining({ listingId: CATALOG_IDS.listings.maamoul, available: 5 }));
      expect(rawDiscovery).toEqual(discovery);
      for (const response of [detail, pilot]) {
        expect(response.body).not.toContain(PRIVATE_PICKUP_MARKER);
        expect(response.body).not.toContain(sellerOrderId);
      }

      const london = await sb.app.inject({ method: 'GET', url: `/v1/discovery?marketId=${markets.london}` });
      expect(london.statusCode).toBe(200);
      expect(Discovery.parse(london.json())).toMatchObject({
        market: { id: markets.london, currency: 'GBP', checkoutEnabled: false }, listings: [],
      });
    } finally {
      await sb.app.close();
    }
  });

  it('O4: parse payment setup, preview, processing lookup, complete and rejected responses, and recent intent history', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, buyer2 } } } = await freshWorld();
    try {
      const setup = await api<unknown>(sb, buyer1, 'POST', '/v1/payment-methods/setup', {});
      expect(setup).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      const pendingSetup = PaymentSetup.parse(setup.body);
      expect(pendingSetup.provider).toBe('fake');
      const foreignSetup = await api<unknown>(sb, buyer2, 'POST', '/v1/payment-methods/setup', {});
      expect(foreignSetup.status).toBe(200);
      expect(PaymentSetup.parse(foreignSetup.body).customerRef).not.toBe(pendingSetup.customerRef);
      expect(await api(sb, buyer2, 'POST', '/v1/payment-methods/complete', { setupId: pendingSetup.setupId })).toMatchObject({
        status: 422, body: { error: { code: 'payment_setup_not_owned' } },
      });
      const completedSetup = await api<unknown>(sb, buyer1, 'POST', '/v1/payment-methods/complete', { setupId: pendingSetup.setupId });
      expect(completedSetup).toMatchObject({
        status: 200, headers: { 'cache-control': 'no-store' }, body: { paymentMethodRef: 'pm_fake_visa' },
      });

      const preview = await quote(sb, buyer1, pilot);
      expect(preview).toMatchObject({
        marketId: pilot, unavailable: [], totals: [{ currency: 'USD', totalMinor: 2120 }],
        offers: [{ makerId: CATALOG_IDS.makers.a, lines: [{
          listingId: CATALOG_IDS.listings.brownies, listingVersionId: CATALOG_IDS.versions.brownies,
          allergensDeclared: ['wheat', 'milk', 'egg'], available: 1,
        }] }],
      });
      const clientIntentId = randomUUID();
      const body = offersToCheckout(preview.offers, pilot, clientIntentId, 'pm_fake_visa');
      body.offers.push({ offerId: randomUUID(), digest: 'd'.repeat(64) });
      const lookup = `/v1/checkout-intents/${clientIntentId}`;
      const blocker = await sb.deps.pool.connect();
      try {
        await blocker.query('BEGIN');
        const held = await blocker.query('SELECT id FROM stock_items WHERE id = $1 FOR UPDATE', [STOCK_IDS.brownies]);
        expect(held.rowCount).toBe(1);
        const submitted = await api<unknown>(sb, buyer1, 'POST', '/v1/checkouts', body);
        expect(submitted).toMatchObject({ status: 202, headers: { location: lookup, 'cache-control': 'no-store' } });
        const receipt = CheckoutResult.parse(submitted.body);
        expect(receipt).toMatchObject({
          clientIntentId, marketId: pilot, paymentMethodRef: 'pm_fake_visa', status: 'processing', lookup,
          basketDigest: basketDigest(preview.offers), basketContentsDigest: basketContentsDigest(preview.offers),
          orders: [], pendingMakers: [CATALOG_IDS.makers.a], rejected: [{ makerId: null, code: 'offer_not_found' }],
        });
        const { rows } = await sb.deps.pool.query<{ receipt: unknown }>(
          'SELECT processing_receipt AS receipt FROM checkout_sessions WHERE id = $1', [receipt.sessionId],
        );
        expect(CheckoutResult.parse(rows[0]?.receipt)).toEqual(receipt);
        const processing = await api<unknown>(sb, buyer1, 'GET', lookup);
        expect(processing).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
        expect(CheckoutResult.parse(processing.body)).toEqual(receipt);
        expect(await api(sb, buyer2, 'GET', lookup)).toMatchObject({ status: 404, body: { error: { code: 'intent_not_found' } } });
        expect(await api(sb, null, 'GET', lookup)).toMatchObject({ status: 401, body: { error: { code: 'unauthenticated' } } });
      } finally {
        try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      }

      await settleAdmissions();
      const admitted = await api<unknown>(sb, buyer1, 'GET', lookup);
      expect(admitted).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      const done = CheckoutResult.parse(admitted.body);
      expect(done).toMatchObject({
        clientIntentId, status: 'complete', pendingMakers: [], rejected: [{ makerId: null, code: 'offer_not_found' }],
        orders: [{ makerId: CATALOG_IDS.makers.a, status: 'held', currentStatus: 'held', totalMinor: 2120, chargedMinor: 0 }],
      });

      const expiring = await quote(sb, buyer1, pilot, [ghorayebaSeller]);
      sb.clock.advance(15 * 60_000);
      const rejectedId = randomUUID();
      const rejectedResponse = await api<unknown>(sb, buyer1, 'POST', '/v1/checkouts', offersToCheckout(expiring.offers, pilot, rejectedId, 'pm_fake_visa'));
      expect(rejectedResponse.headers).toMatchObject({ location: `/v1/checkout-intents/${rejectedId}`, 'cache-control': 'no-store' });
      const rejected = CheckoutResult.parse(conflictError(rejectedResponse, 'checkout_rejected'));
      expect(rejected).toMatchObject({
        clientIntentId: rejectedId, paymentMethodRef: 'pm_fake_visa', status: 'complete', orders: [], pendingMakers: [],
        rejected: [{ makerId: CATALOG_IDS.makers.b, code: 'offer_expired', changes: [], offer: { totalMinor: 1590 } }],
      });
      expect(rejected.rejected[0].offer?.offerId).not.toBe(expiring.offers[0].offerId);

      const history = await api<unknown>(sb, buyer1, 'GET', '/v1/checkout-intents');
      expect(history).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(IntentList.parse(history.body)).toEqual({ intents: [rejected, done], nextCursor: null, serverNow: sb.clock.now().toISOString() });
      const recentUrl = `/v1/checkout-intents/recent?digest=${done.basketDigest}`;
      const recent = await api<unknown>(sb, buyer1, 'GET', recentUrl);
      expect(recent).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(RecentIntents.parse(recent.body)).toEqual({
        matches: [done], since: '2026-12-07T14:45:00.000Z', serverNow: sb.clock.now().toISOString(),
      });
      const foreignRecent = await api<unknown>(sb, buyer2, 'GET', recentUrl);
      expect(foreignRecent).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(RecentIntents.parse(foreignRecent.body).matches).toEqual([]);
    } finally {
      await sb.app.close();
    }
  });

  it('O4: recover a checkout after its reply is lost with two trays in stock, proving exactly one order and one reservation', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, makerA } } } = await freshWorld();
    try {
      const paymentMethodRef = await setupPayment(sb, buyer1);
      await addBrownieTray(sb, makerA);
      const exchanges: Exchange[] = [];
      const client = await signedClient(sb, buyer1, (exchange) => {
        exchanges.push(exchange);
        if (exchange.method === 'POST' && exchange.path === '/v1/checkouts') throw new Error('Drop the reply after the real API wrote it');
      });
      const { offers } = await client.preview({ marketId: pilot, sellers: [brownieSeller] });
      expect(offers[0].lines[0].available).toBe(2);
      const { store, draft } = await independentCart(buyer1, pilot, offers);
      const clientIntentId = purchaseIntentId(buyer1, draft);
      await expect(submitCheckoutOnce(client, store, { personId: buyer1, draft, offers, paymentMethodRef }))
        .rejects.toMatchObject({ status: 0, code: 'network_error' });

      await settleAdmissions();
      const recovered = await resumePendingCheckout(client, store, buyer1);
      expect(recovered).toMatchObject({
        resumed: true, disposition: 'own', result: { clientIntentId, status: 'complete', paymentMethodRef },
      });
      expect(exchanges.map(({ method, path }) => [method, path])).toEqual([
        ['POST', '/v1/checkout/preview'], ['POST', '/v1/checkouts'], ['GET', `/v1/checkout-intents/${clientIntentId}`],
      ]);
      expect([201, 202]).toContain(exchanges[1].status);
      const { rows: orders } = await sb.deps.pool.query('SELECT id, session_id FROM seller_orders');
      expect(orders).toEqual([{ id: recovered?.result.orders[0].sellerOrderId, session_id: recovered?.result.sessionId }]);
      const { rows: reservations } = await sb.deps.pool.query('SELECT seller_order_id, stock_item_id, quantity, status FROM reservations');
      expect(reservations).toEqual([{ seller_order_id: orders[0].id, stock_item_id: STOCK_IDS.brownies, quantity: 1, status: 'held' }]);
    } finally {
      await sb.app.close();
    }
  });

  it('O4: use two independent previews of the same cart, proving equivalent terms replay and a different card reports intent_body_changed', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, makerA } } } = await freshWorld();
    try {
      const card = await setupPayment(sb, buyer1);
      await seedAlternateCard(sb, buyer1);
      await addBrownieTray(sb, makerA);
      const [firstPreview, secondPreview] = await Promise.all([quote(sb, buyer1, pilot), quote(sb, buyer1, pilot)]);
      expect(firstPreview.offers[0].offerId).not.toBe(secondPreview.offers[0].offerId);
      expect(firstPreview.offers[0].digest).toBe(secondPreview.offers[0].digest);

      const intentId = randomUUID();
      const first = await api<unknown>(sb, buyer1, 'POST', '/v1/checkouts', offersToCheckout(firstPreview.offers, pilot, intentId, card));
      expect(first.status).toBe(201);
      const original = CheckoutResult.parse(first.body);
      const secondBody = offersToCheckout(secondPreview.offers, pilot, intentId, card);
      const equivalent = await api<unknown>(sb, buyer1, 'POST', '/v1/checkouts', secondBody);
      expect(equivalent).toMatchObject({
        status: 200, headers: { 'idempotent-replayed': 'false', location: original.lookup, 'cache-control': 'no-store' },
      });
      expect(CheckoutResult.parse(equivalent.body)).toEqual({ ...original, equivalent: true });
      const changed = await api<unknown>(sb, buyer1, 'POST', '/v1/checkouts', { ...secondBody, paymentMethodRef: alternateCard });
      expect(IntentBodyChanged.parse(conflictError(changed, 'intent_body_changed'))).toEqual({
        clientIntentId: intentId, differs: ['payment_method'],
      });
      expect((await sb.deps.pool.query('SELECT id, session_id FROM seller_orders')).rows)
        .toEqual([{ id: original.orders[0].sellerOrderId, session_id: original.sessionId }]);
    } finally {
      await sb.app.close();
    }
  });

  it('O4: submit simultaneously from independent stores, proving claimedBy, purchase_in_progress and an explicit repeatOf', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, makerA } } } = await freshWorld();
    try {
      const card = await setupPayment(sb, buyer1);
      await seedAlternateCard(sb, buyer1);
      const exchanges: Exchange[] = [];
      const client = await signedClient(sb, buyer1, (exchange) => { exchanges.push(exchange); });
      const submissions = () => exchanges.filter(({ method, path }) => method === 'POST' && path === '/v1/checkouts');
      await addBrownieTray(sb, makerA);
      const initial = await client.preview({ marketId: pilot, sellers: [brownieSeller] });
      const devices = await Promise.all([independentCart(buyer1, pilot, initial.offers), independentCart(buyer1, pilot, initial.offers)]);
      const flows = devices.map(({ store, draft }) => {
        const flow = createCheckoutFlow(client, store, buyer1);
        flow.setSelection(draft, card);
        return flow;
      });
      const reviewed = await Promise.all(flows.map(async (flow) => stage(await flow.prepareCheckout(), 'review')));
      expect(reviewed[0].offers[0].offerId).not.toBe(reviewed[1].offers[0].offerId);
      const outcomes = await Promise.all(flows.map(async (flow, index) => stage(await flow.placeRequest(reviewed[index]), 'result')));
      expect(outcomes.map(({ disposition }) => disposition).sort()).toEqual(['claimed', 'own']);
      const own = outcomes.find(({ disposition }) => disposition === 'own')!.result;
      const claimed = outcomes.find(({ disposition }) => disposition === 'claimed')!.result;
      const submitted = submissions();
      expect(submitted).toHaveLength(2);
      expect(new Set(submitted.map(({ payload }) => JSON.parse(payload!).clientIntentId)))
        .toEqual(new Set(devices.map(({ draft }) => purchaseIntentId(buyer1, draft))));
      expect(purchaseIntentId(buyer1, devices[0].draft)).not.toBe(purchaseIntentId(buyer1, devices[1].draft));
      expect(claimed).toMatchObject({ clientIntentId: own.clientIntentId, sessionId: own.sessionId, claimedBy: own.clientIntentId, lookup: own.lookup });
      await settleAdmissions();
      const original = await client.intent(own.clientIntentId);
      expect(original).toMatchObject({
        status: 'complete', orders: [{ makerId: CATALOG_IDS.makers.a, totalMinor: 2120, chargedMinor: 0 }], paymentMethodRef: card,
      });

      const listing = `/v1/listings/${CATALOG_IDS.listings.brownies}`;
      expect((await api(sb, makerA, 'PUT', listing, { priceMinor: 2200, allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] })).status).toBe(200);
      expect((await api(sb, makerA, 'POST', `${listing}/publish`)).status).toBe(200);
      const updated = await client.preview({ marketId: pilot, sellers: [brownieSeller] });
      expect(basketDigest(updated.offers)).not.toBe(original.basketDigest);
      expect(basketContentsDigest(updated.offers)).toBe(original.basketContentsDigest);
      const other = await independentCart(buyer1, pilot, updated.offers);
      const flow = createCheckoutFlow(client, other.store, buyer1);
      flow.setSelection(other.draft, alternateCard);
      const prompt = stage(await flow.prepareCheckout(), 'review');
      const blocked = stage(await flow.placeRequest(prompt), 'purchase_in_progress');
      const saved = await other.store.transaction(buyer1, (tx) => tx.getResult(purchaseIntentId(buyer1, other.draft)));
      if (!saved || !('conflict' in saved)) throw new Error('The client did not bind the typed purchase conflict');
      expect(saved.conflict).toMatchObject({ status: 409, code: 'purchase_in_progress' });
      const conflict = PurchaseInProgress.parse(saved.conflict.details);
      expect(conflict.purchase).toEqual(original);
      expect([...conflict.differs].sort()).toEqual(['allergens', 'payment_method', 'price']);
      expect(blocked.earlier.clientIntentId).toBe(original.clientIntentId);
      expect(await flow.placeRequest(blocked)).toBe(blocked);
      expect(submissions()).toHaveLength(3);
      expect((await sb.deps.pool.query('SELECT id, session_id FROM seller_orders')).rows)
        .toEqual([{ id: original.orders[0].sellerOrderId, session_id: original.sessionId }]);

      const repeat = stage(await flow.placeRequest(blocked, 'send_new_request'), 'result');
      expect(repeat.disposition).toBe('own');
      await settleAdmissions();
      const newPurchase = await client.intent(repeat.result.clientIntentId);
      expect(newPurchase).toMatchObject({
        status: 'complete', paymentMethodRef: alternateCard, basketContentsDigest: original.basketContentsDigest,
        orders: [{ makerId: CATALOG_IDS.makers.a, totalMinor: 2332, chargedMinor: 0 }],
      });
      expect(newPurchase.clientIntentId).not.toBe(original.clientIntentId);
      expect(newPurchase.orders[0].sellerOrderId).not.toBe(original.orders[0].sellerOrderId);
      expect(submissions()).toHaveLength(4);
      expect(JSON.parse(submissions()[3].payload!)).toMatchObject({
        clientIntentId: newPurchase.clientIntentId, repeatOf: original.clientIntentId, basketDigest: basketDigest(updated.offers),
      });
      const { rows: claims } = await sb.deps.pool.query(`SELECT c.generation, c.session_id, s.repeat_of_session_id
        FROM purchase_claims c JOIN checkout_sessions s ON s.id = c.session_id ORDER BY c.generation`);
      expect(claims).toEqual([
        { generation: 1, session_id: original.sessionId, repeat_of_session_id: null },
        { generation: 2, session_id: newPurchase.sessionId, repeat_of_session_id: original.sessionId },
      ]);
      expect((await sb.deps.pool.query('SELECT id FROM seller_orders')).rowCount).toBe(2);
    } finally {
      await sb.app.close();
    }
  });
  it('O4: decodes the scoped checkout attention inbox, retries one staff action and returns fresh terms for buyer review', async () => {
    const { sb, ids: { markets: { pilot, london }, people: { buyer1, founderB, support } } } = await freshWorld();
    try {
      const card = await setupPayment(sb, buyer1);
      const brownie = await quote(sb, buyer1, pilot);
      const ghorayeba = await quote(sb, buyer1, pilot, [ghorayebaSeller]);
      const first = offersToCheckout(brownie.offers, pilot, randomUUID(), card);
      const second = offersToCheckout(ghorayeba.offers, pilot, randomUUID(), card);
      // Set up durable pending intents before inline admission, then run the actual leased backstop at its cutoff.
      for (const body of [first, second]) {
        await withTx(sb.deps.pool, async (tx) => registerCheckout({
          tx, actor: await loadActor(tx, buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now(),
        }, body));
      }
      sb.clock.advance(30 * 60_000);
      await drain(sb);

      const staffs = await signedClient(sb, founderB, () => {});
      const unauthorized = await signedClient(sb, support, () => {});
      await expect(unauthorized.ops.paymentReview(pilot)).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
      await expect(staffs.ops.paymentReview(london)).rejects.toMatchObject({ status: 403, code: 'missing_grant' });
      const entries = (await staffs.ops.paymentReview(pilot)).checkoutAttention;
      expect(entries).toHaveLength(2);
      const toAdmit = entries?.find((row) => row.clientIntentId === first.clientIntentId);
      const toReject = entries?.find((row) => row.clientIntentId === second.clientIntentId);
      if (!toAdmit || !toReject) throw new Error('Expected one attention item per registered intent');
      expect([toAdmit, toReject]).toEqual([
        { childId: expect.any(String), clientIntentId: first.clientIntentId, makerId: CATALOG_IDS.makers.a,
          marketId: pilot, status: 'needs_attention', chargedMinor: 0, since: sb.clock.now().toISOString() },
        { childId: expect.any(String), clientIntentId: second.clientIntentId, makerId: CATALOG_IDS.makers.b,
          marketId: pilot, status: 'needs_attention', chargedMinor: 0, since: sb.clock.now().toISOString() },
      ]);
      const blockedCall = { idempotencyKey: 'w8-c2-checkout-reject' };
      const reason = 'Synthetic pickup issue';
      await expect(unauthorized.ops.rejectCheckoutAttention(pilot, toReject.childId, reason, blockedCall))
        .rejects.toMatchObject({ status: 403, code: 'missing_grant' });
      await expect(staffs.ops.rejectCheckoutAttention(london, toReject.childId, reason, blockedCall))
        .rejects.toMatchObject({ status: 403, code: 'missing_grant' });
      const blocker = await sb.deps.pool.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('SELECT id FROM checkout_children WHERE id = $1 FOR UPDATE', [toReject.childId]);
        await expect(staffs.ops.rejectCheckoutAttention(pilot, toReject.childId, reason, blockedCall))
          .rejects.toMatchObject({ status: 503, code: 'checkout_attention_busy' });
      } finally {
        try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
      }
      await expect(staffs.ops.rejectCheckoutAttention(pilot, toReject.childId, reason, blockedCall))
        .resolves.toEqual({ childId: toReject.childId, status: 'rejected' });
      const replay = await api<unknown>(sb, founderB, 'POST', `/v1/ops/payment-review/checkout-children/${toReject.childId}/reject`,
        { marketId: pilot, reason }, blockedCall);
      expect(replay).toMatchObject({ status: 200, headers: { 'idempotent-replayed': 'true', 'cache-control': 'no-store' } });
      await expect(staffs.ops.admitCheckoutAttention(pilot, toAdmit.childId, { idempotencyKey: 'w8-c2-checkout-admit' }))
        .resolves.toEqual({ childId: toAdmit.childId, status: 'rejected' });
      expect((await staffs.ops.paymentReview(pilot)).checkoutAttention).toEqual([]);
      expect((await sb.deps.pool.query(`SELECT action, reason FROM audit_events
        WHERE action IN ('checkout.ops_admit', 'checkout.ops_reject') ORDER BY action`)).rows).toEqual([
        { action: 'checkout.ops_admit', reason: null }, { action: 'checkout.ops_reject', reason },
      ]);

      const buyerWrites: Exchange[] = [];
      const buyer = await signedClient(sb, buyer1, (exchange) => {
        if (exchange.method === 'POST' && exchange.path === '/v1/checkouts') buyerWrites.push(exchange);
      });
      const { intents } = await buyer.intents();
      const resolved = await buyer.intent(first.clientIntentId);
      expect(intents).toContainEqual(resolved);
      expect(resolved).toMatchObject({
        status: 'complete', paymentMethodRef: card, orders: [], needsAttention: [],
        rejected: [{ makerId: toAdmit.makerId, code: 'offer_expired', offer: { totalMinor: 2120 } }],
      });
      expect((await buyer.intent(second.clientIntentId)).rejected).toEqual([{ makerId: toReject.makerId, code: 'ops_rejected' }]);
      const { store, draft } = await independentCart(buyer1, pilot, brownie.offers);
      const flow = createCheckoutFlow(buyer, store, buyer1);
      flow.setSelection(draft, card);
      const prompt = stage(await flow.prepareRevision(resolved, toAdmit.makerId), 'review');
      expect(prompt.binding.paymentMethodRef).toBe(card);
      expect(prompt.offers).toEqual([resolved.rejected[0].offer]);
      expect(buyerWrites).toEqual([]);
      expect((await sb.deps.pool.query('SELECT id FROM seller_orders')).rowCount).toBe(0);
      const outcome = stage(await flow.placeRequest(prompt), 'result');
      expect(buyerWrites).toHaveLength(1);
      expect(outcome.result.revises).toEqual({
        clientIntentId: first.clientIntentId, makerId: toAdmit.makerId, offerDigest: prompt.offers[0].digest,
      });
      expect(outcome.result.paymentMethodRef).toBe(card);
    } finally {
      await sb.app.close();
    }
  });

  it('O4/F3/F7: parse per-maker recovery and the actual successful charge, including after a fresh history lookup', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, buyer2, makerA, makerB, founderA } } } = await freshWorld();
    try {
      const writes: Exchange[] = [];
      const buyer = await signedClient(sb, buyer1, exchange => { if (exchange.method !== 'GET') writes.push(exchange); });
      const maker = await signedClient(sb, makerA, () => {});
      const decliningMaker = await signedClient(sb, makerB, () => {});
      const staff = await signedClient(sb, founderA, () => {});
      const setup = await buyer.setupPayment();
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      const preview = await buyer.preview({ marketId: pilot, sellers: [brownieSeller, ghorayebaSeller] });
      const clientIntentId = randomUUID();
      const request = offersToCheckout(preview.offers, pilot, clientIntentId, paymentMethodRef);
      const placed = await buyer.checkout(request, { idempotencyKey: clientIntentId });
      expect(placed.orders).toHaveLength(2);
      const orderA = placed.orders.find(order => order.makerId === CATALOG_IDS.makers.a)!.sellerOrderId;
      const orderB = placed.orders.find(order => order.makerId === CATALOG_IDS.makers.b)!.sellerOrderId;
      await releaseToMaker(sb);
      await maker.accept(orderA, (await maker.order(orderA)).version);
      await decliningMaker.decline(orderB, (await decliningMaker.order(orderB)).version, 'Synthetic unavailable box');
      await drain(sb);

      // A separate client has no device cart or pending controller state: recover from the account history.
      const recoveredExchanges: Exchange[] = [];
      const freshBuyer = await signedClient(sb, buyer1, exchange => recoveredExchanges.push(exchange));
      const history = await freshBuyer.intents();
      expect(history.intents.filter(receipt => receipt.clientIntentId === clientIntentId)).toHaveLength(1);
      const receipt = await freshBuyer.intent(clientIntentId);
      expect(receipt).toMatchObject({ clientIntentId, sessionId: placed.sessionId, marketId: pilot, paymentMethodRef,
        rejected: [], pendingMakers: [], status: 'complete' });
      expect(receipt.orders).toEqual(expect.arrayContaining([
        expect.objectContaining({ sellerOrderId: orderA, makerId: CATALOG_IDS.makers.a, currentStatus: 'confirmed', totalMinor: 2120, chargedMinor: 2120 }),
        expect.objectContaining({ sellerOrderId: orderB, makerId: CATALOG_IDS.makers.b, currentStatus: 'declined', totalMinor: 1590, chargedMinor: 0 }),
      ]));
      expect(history.intents.find(item => item.clientIntentId === clientIntentId)).toEqual(receipt);
      expect(recoveredExchanges.every(exchange => exchange.method === 'GET')).toBe(true);
      expect(recoveredExchanges.map(exchange => exchange.path)).toEqual(['/v1/checkout-intents', `/v1/checkout-intents/${clientIntentId}`]);
      expect(writes.filter(exchange => exchange.path === '/v1/checkouts')).toHaveLength(1);
      const order = await freshBuyer.order(orderA);
      expect(order.payment.attempts).toEqual([expect.objectContaining({ status: 'succeeded', amountMinor: 2120 })]);
      expect((await freshBuyer.order(orderB)).payment.attempts).toEqual([]);
      expect(sb.fake.calls.createCharge).toHaveLength(1);
      expect((await sb.deps.pool.query("SELECT id FROM journals WHERE seller_order_id=$1 AND kind='capture'", [orderA])).rowCount).toBe(1);
      const timeline = await staff.ops.timeline(orderA);
      expect(timeline).toMatchObject({ orderId: orderA, marketId: pilot, status: 'confirmed', paymentStatus: 'succeeded' });
      expect(timeline.entries.map(entry => entry.type)).toEqual(expect.arrayContaining(['order.submitted', 'order.confirmed', 'capture']));
      expect(JSON.stringify({ history, receipt, timeline })).not.toContain(PRIVATE_PICKUP_MARKER);
      const stranger = await signedClient(sb, buyer2, () => {});
      expect((await stranger.intents()).intents).toEqual([]);
      await expect(stranger.intent(clientIntentId)).rejects.toMatchObject({ status: 404 });
    } finally { await sb.app.close(); }
  });
  it('O5/F3: parse order details, maker queue and accept response with serverNow, then confirm the successful order', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, buyer2, makerA, makerB } } } = await freshWorld();
    try {
      const makerExchanges: Exchange[] = [];
      const buyer = await signedClient(sb, buyer1, () => {});
      const maker = await signedClient(sb, makerA, (exchange) => makerExchanges.push(exchange));
      const otherMaker = await signedClient(sb, makerB, () => {});
      const setup = await buyer.setupPayment();
      expect(setup.provider).toBe('fake');
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      expect(paymentMethodRef).toBeTruthy();

      const { offers } = await buyer.preview({ marketId: pilot, sellers: [brownieSeller] });
      const clientIntentId = randomUUID();
      const checkout = await buyer.checkout(offersToCheckout(offers, pilot, clientIntentId, paymentMethodRef));
      expect(checkout).toMatchObject({
        clientIntentId, marketId: pilot, paymentMethodRef, status: 'complete', rejected: [], pendingMakers: [],
        orders: [{ makerId: CATALOG_IDS.makers.a, status: 'held', currentStatus: 'held', totalMinor: 2120, chargedMinor: 0 }],
      });
      const [{ sellerOrderId: orderId }] = checkout.orders;
      const orderIdentity = {
        id: orderId, sessionId: checkout.sessionId, method: 'pickup', currency: 'USD', maker: { id: CATALOG_IDS.makers.a },
      };
      const buyerTotals = { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 };
      const makerTotals = { ...buyerTotals, commissionMinor: 320, makerPayableMinor: 1680 };
      const held = await buyer.order(orderId);
      expect(held).toMatchObject({
        ...orderIdentity, status: 'held', paymentStatus: 'none', serverNow: sb.clock.now().toISOString(),
        confirmedAt: null, pickup: null, totals: buyerTotals, nextActions: ['cancel'], items: [{
          listingId: CATALOG_IDS.listings.brownies, listingVersionId: CATALOG_IDS.versions.brownies,
          title: 'Brownie tray', quantity: 1, unitPriceMinor: 2000, netMinor: 2000, allergensDeclared: ['wheat', 'milk', 'egg'],
        }],
      });
      expect(await maker.makerQueue()).toEqual({ orders: [] });
      await expect(maker.order(orderId)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });

      await releaseToMaker(sb);
      const releaseTime = sb.clock.now().toISOString();
      const { orders } = await maker.makerQueue();
      expect(orders).toHaveLength(1);
      const [pending] = orders;
      expect(pending).toMatchObject({
        ...orderIdentity, items: held.items, status: 'maker_pending', paymentStatus: 'none', version: held.version + 1,
        serverNow: releaseTime, deadlines: { bufferEndsAt: releaseTime, responseDeadlineAt: '2026-12-07T15:35:00.000Z' },
        totals: makerTotals, pickup: null, nextActions: ['accept', 'decline'],
      });
      expect(await otherMaker.makerQueue()).toEqual({ orders: [] });
      await expect(otherMaker.accept(orderId, pending.version)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });

      const { order: accepted, operationId, operationUrl } = await maker.accept(pending.id, pending.version);
      expect(makerExchanges.at(-1)).toMatchObject({ method: 'POST', path: `/v1/orders/${orderId}/accept`, status: 202 });
      expect(operationUrl).toBe(`/v1/operations/${operationId}`);
      expect(accepted).toMatchObject({
        ...orderIdentity, items: held.items, status: 'accepted', paymentStatus: 'processing', version: pending.version + 1,
        serverNow: releaseTime, totals: makerTotals, confirmedAt: null, nextActions: [], payment: { attempts: [], refunds: [] },
      });
      expect(await api(sb, buyer1, 'GET', operationUrl)).toMatchObject({
        status: 200, body: { id: operationId, kind: 'order.payment', status: 'pending', result: null, updatedAt: releaseTime },
      });
      expect(sb.fake.calls.createCharge).toEqual([]);

      sb.clock.advance(1_000);
      await drain(sb);
      const confirmationTime = sb.clock.now().toISOString();
      expect(sb.fake.calls.createCharge).toMatchObject([{
        currency: 'USD', amountMinor: 2120, customerRef: setup.customerRef, paymentMethodRef,
        operationKey: `payment.start:${orderId}:1`, metadata: { seller_order_id: orderId, operation_id: operationId },
      }]);
      const confirmed = await buyer.order(orderId);
      expect(confirmed).toMatchObject({
        ...orderIdentity, items: held.items, status: 'confirmed', paymentStatus: 'succeeded', version: accepted.version + 1,
        serverNow: confirmationTime, confirmedAt: confirmationTime, pickup: { instructions: PRIVATE_PICKUP_MARKER },
        payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, amountMinor: 2120 }], refunds: [] },
      });
      expect(confirmed.totals).toEqual(buyerTotals);
      const [capture] = confirmed.payment.attempts;
      expect(capture.providerRef).toBeTruthy();

      const makerConfirmed = await maker.order(orderId);
      expect(makerConfirmed).toMatchObject({
        ...orderIdentity, items: held.items, status: 'confirmed', paymentStatus: 'succeeded', version: confirmed.version,
        serverNow: confirmationTime, confirmedAt: confirmationTime, totals: makerTotals, pickup: null,
        payment: { attempts: [{ ...capture, providerRef: null }], refunds: [] },
      });
      expect(await maker.makerQueue()).toEqual({ orders: [makerConfirmed] });
      const { currency, lines } = await maker.statement();
      expect(currency).toBe('USD');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        sellerOrderId: orderId, payableMinor: 1680, payableStatus: 'pending', eligibleAt: null,
      });
      for (const participant of [buyer1, makerA]) {
        expect(await api(sb, participant, 'GET', operationUrl)).toMatchObject({
          status: 200, body: { id: operationId, kind: 'order.payment', status: 'succeeded',
            result: { orderId, status: 'confirmed' }, updatedAt: confirmationTime },
        });
      }
      expect(await api(sb, buyer2, 'GET', `/v1/orders/${orderId}`)).toMatchObject({ status: 404, body: { error: { code: 'order_not_found' } } });
      expect(await api(sb, buyer2, 'GET', operationUrl)).toMatchObject({ status: 404, body: { error: { code: 'operation_not_found' } } });
    } finally {
      await sb.app.close();
    }
  });
  it('O6: parse pickup handoff responses across the completed journey', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, buyer2, makerA, makerB } } } = await freshWorld();
    try {
      const buyer = await signedClient(sb, buyer1, () => {});
      const otherBuyer = await signedClient(sb, buyer2, () => {});
      const makerExchanges: Exchange[] = [];
      const maker = await signedClient(sb, makerA, (exchange) => makerExchanges.push(exchange));
      const otherMaker = await signedClient(sb, makerB, () => {});
      const setup = await buyer.setupPayment();
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      const { offers } = await buyer.preview({ marketId: pilot, sellers: [brownieSeller] });
      const checkout = await buyer.checkout(offersToCheckout(offers, pilot, randomUUID(), paymentMethodRef));
      expect(checkout.orders).toHaveLength(1);
      const [{ sellerOrderId: orderId }] = checkout.orders;
      const orderPath = `/v1/orders/${orderId}`;
      const codePath = `${orderPath}/handoff-code`;
      const submitPath = `${orderPath}/handoffs/code`;
      await expect(buyer.handoffCode(orderId)).rejects.toMatchObject({ status: 409, code: 'code_not_available' });

      await releaseToMaker(sb);
      const pending = await maker.order(orderId);
      await maker.accept(orderId, pending.version);
      await drain(sb);
      const confirmed = await buyer.order(orderId);
      expect(confirmed).toMatchObject({
        id: orderId, status: 'confirmed', paymentStatus: 'succeeded', completedAt: null,
        pickup: { instructions: PRIVATE_PICKUP_MARKER }, nextActions: ['show_handoff_code', 'confirm_handoff'],
        payment: { attempts: [{ attemptNo: 1, status: 'succeeded', amountMinor: 2120 }], refunds: [] },
      });
      const makerConfirmed = await maker.order(orderId);
      expect(makerConfirmed).toMatchObject({
        id: orderId, status: 'confirmed', pickup: null, nextActions: ['enter_handoff_code', 'confirm_handoff', 'maker_cancel'],
      });
      await expect(maker.statement()).resolves.toMatchObject({
        currency: 'USD', lines: [{ sellerOrderId: orderId, orderStatus: 'confirmed', payableStatus: 'pending', payableMinor: 1680, eligibleAt: null }],
        totals: { pendingMinor: 1680, earnedMinor: 0, ledgerOwedToMakerMinor: 1680 },
      });

      const { code } = await buyer.handoffCode(orderId);
      expect(code).toMatch(/^[0-9]{6}$/);
      const privateCode = await api<unknown>(sb, buyer1, 'GET', codePath);
      expect(privateCode).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(privateCode.body).toEqual({ code });
      const notFound = { status: 404, code: 'order_not_found' };
      await expect(otherBuyer.order(orderId)).rejects.toMatchObject(notFound);
      await expect(otherBuyer.handoffCode(orderId)).rejects.toMatchObject(notFound);
      await expect(maker.handoffCode(orderId)).rejects.toMatchObject(notFound);
      for (const unassigned of [buyer, otherBuyer, otherMaker]) {
        await expect(unassigned.submitCode(orderId, code)).rejects.toMatchObject(notFound);
      }
      await expect(buyer.confirmHandoff(orderId)).resolves.toEqual({ status: 'pending_other_party', confirmedBy: ['customer'] });
      await expect(buyer.order(orderId)).resolves.toEqual(confirmed);

      sb.clock.advance(60_000);
      const completedAt = sb.clock.now().toISOString();
      const eligibleAt = new Date(sb.clock.now().getTime() + 48 * 60 * 60 * 1_000).toISOString();
      const completed = { status: 'completed', method: 'code', alreadyCompleted: false };
      await expect(maker.submitCode(orderId, code)).resolves.toEqual(completed);
      expect(makerExchanges.at(-1)).toEqual({ method: 'POST', path: submitPath, status: 200, payload: JSON.stringify({ code }) });
      const buyerCompleted = await buyer.order(orderId);
      const makerCompleted = await maker.order(orderId);
      const completion = { status: 'completed', completedAt, version: confirmed.version + 1, nextActions: [], serverNow: completedAt };
      expect(buyerCompleted).toEqual({ ...confirmed, ...completion });
      expect(makerCompleted).toEqual({ ...makerConfirmed, ...completion });
      const earned = await maker.statement();
      expect(earned).toMatchObject({
        currency: 'USD', lines: [{ sellerOrderId: orderId, orderStatus: 'completed', makerPayableMinor: 1680,
          payableMinor: 1680, payableStatus: 'earned', eligibleAt, earningReason: 'verified_handoff' }],
        adjustments: [], totals: { pendingMinor: 0, earnedMinor: 1680, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 1680 },
      });

      sb.clock.advance(60_000);
      await expect(maker.submitCode(orderId, code)).resolves.toEqual({ ...completed, alreadyCompleted: true });
      await expect(maker.confirmHandoff(orderId)).resolves.toEqual({ status: 'completed', confirmedBy: ['customer'] });
      await expect(buyer.order(orderId)).resolves.toEqual({ ...buyerCompleted, serverNow: sb.clock.now().toISOString() });
      await expect(maker.statement()).resolves.toEqual(earned);
      expect((await otherMaker.statement()).lines).toEqual([]);
      await expect(otherBuyer.submitCode(orderId, code)).rejects.toMatchObject(notFound);
      await expect(buyer.handoffCode(orderId)).rejects.toMatchObject({ status: 409, code: 'code_not_available' });
      expect(sb.fake.chargeCount()).toBe(1);
      expect(sb.fake.calls.createRefund).toEqual([]);

      const rawRepeat = await api<unknown>(sb, makerA, 'POST', submitPath, { code });
      expect(rawRepeat).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(rawRepeat.body).toEqual({ ...completed, alreadyCompleted: true });
      const rawBuyer = await api<unknown>(sb, buyer1, 'GET', orderPath);
      expect(rawBuyer.status).toBe(200);
      expect(JSON.stringify(rawBuyer.body)).not.toContain(JSON.stringify(code));
      for (const raw of [await api<unknown>(sb, makerA, 'GET', orderPath),
        await api<unknown>(sb, makerA, 'GET', '/v1/maker/statement')]) {
        expect(raw.status).toBe(200);
        expect(JSON.stringify(raw.body)).not.toContain(JSON.stringify(code));
        expect(JSON.stringify(raw.body)).not.toContain(PRIVATE_PICKUP_MARKER);
      }
    } finally {
      await sb.app.close();
    }
  });
  it('F2: parse maker statement', async () => {
    const { sb, ids: { people: { buyer1, makerA, makerB } } } = await freshWorld();
    try {
      const paymentMethodRef = await setupPayment(sb, buyer1);
      const placed = await checkoutOne(sb, buyer1, {
        makerId: CATALOG_IDS.makers.a, listingVersionId: CATALOG_IDS.versions.brownies,
        expectedTotalMinor: 2120, paymentMethodRef,
      });
      expect(placed.status).toBe(201);
      const { orders } = CheckoutResult.parse(placed.body);
      expect(orders).toHaveLength(1);
      const [{ sellerOrderId }] = orders;
      const now = sb.clock.now();
      const providerRef = 'pi_fake_w1_f2_statement';
      const reason = 'Synthetic fixture fee correction';
      await withTx(sb.deps.pool, async (tx) => {
        const order = await getOrder(tx, sellerOrderId);
        // Seed accounting only. The order stays held and the sandbox never sends a charge or runs a handoff.
        await postCaptureJournal(tx, { order, attemptId: randomUUID(), providerRef, now });
        await createPendingPayable(tx, { order, now });
        const { journalId } = await postJournal(tx, {
          economicEventKey: 'w1-f2:fixture-adjustment', kind: 'maker_adjustment', sellerOrderId: null, currency: 'USD', now,
          postings: [
            { account: ACCOUNTS.makerPayable, ownerId: order.makerId, amountMinor: 75 },
            { account: ACCOUNTS.makerCostRecovery, amountMinor: -75 },
          ],
        });
        await tx.query(
          `INSERT INTO maker_adjustments (adjustment_key, maker_id, currency, amount_minor, reason, journal_id, created_at)
           VALUES ($1, $2, 'USD', -75, $3, $4, $5)`, ['w1-f2:fixture-adjustment', order.makerId, reason, journalId, now],
        );
      });

      const path = '/v1/maker/statement';
      const raw = await api<unknown>(sb, makerA, 'GET', path);
      expect(raw).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(JSON.stringify(raw.body)).not.toContain(PRIVATE_PICKUP_MARKER);
      const pending = Statement.parse(raw.body);
      expect(pending).toEqual({
        currency: 'USD',
        lines: [{
          sellerOrderId, createdAt: '2026-12-07T15:00:00.000Z', orderStatus: 'held',
          productNetMinor: 2000, commissionMinor: 320, deliveryMinor: 0, makerPayableMinor: 1680,
          payableStatus: 'pending', payableMinor: 1680, eligibleAt: null, providerRef, earningReason: 'awaiting_handoff',
        }],
        adjustments: [{ sellerOrderId: null, amountMinor: -75, reason, createdAt: now.toISOString() }],
        totals: { pendingMinor: 1680, earnedMinor: 0, adjustmentsMinor: -75, ledgerOwedToMakerMinor: 1605 },
      });

      await withTx(sb.deps.pool, (tx) => markPayableEarned(tx, { sellerOrderId, now }));
      const exchanges: Exchange[] = [];
      const owner = await signedClient(sb, makerA, (exchange) => exchanges.push(exchange));
      await expect(owner.statement()).resolves.toEqual({
        ...pending,
        lines: [{ ...pending.lines[0], payableStatus: 'earned', eligibleAt: '2026-12-09T15:00:00.000Z', earningReason: 'verified_handoff' }],
        totals: { ...pending.totals, pendingMinor: 0, earnedMinor: 1680 },
      });
      expect(exchanges).toEqual([{ method: 'GET', path, status: 200, payload: undefined }]);

      const other = await api<unknown>(sb, makerB, 'GET', path);
      expect(other).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(other.body).toEqual({
        currency: 'USD', lines: [], adjustments: [],
        totals: { pendingMinor: 0, earnedMinor: 0, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 0 },
      });
      const buyer = await signedClient(sb, buyer1, () => {});
      await expect(buyer.statement()).rejects.toMatchObject({ status: 404, code: 'maker_not_found' });
      expect(await api<unknown>(sb, null, 'GET', path)).toMatchObject({
        status: 401, body: { error: { code: 'unauthenticated', messageKey: 'errors.unauthenticated' } },
      });
      expect(sb.fake.calls).toEqual({ createCharge: [], createRefund: [] });
    } finally {
      await sb.app.close();
    }
  });
  it('F4: parse payment retry and bank-action responses', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, buyer2, makerA } } } = await freshWorld();
    try {
      const buyerExchanges: Exchange[] = [];
      const buyer = await signedClient(sb, buyer1, (exchange) => buyerExchanges.push(exchange));
      const otherBuyer = await signedClient(sb, buyer2, () => {});
      const maker = await signedClient(sb, makerA, () => {});
      const setup = await buyer.setupPayment();
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      const { offers } = await buyer.preview({ marketId: pilot, sellers: [brownieSeller] });
      const checkout = await buyer.checkout(offersToCheckout(offers, pilot, randomUUID(), paymentMethodRef));
      expect(checkout.orders).toHaveLength(1);
      const [{ sellerOrderId: orderId }] = checkout.orders;
      const orderPath = `/v1/orders/${orderId}`;
      const retryPath = `${orderPath}/payment-retry`;
      const actionPath = `${orderPath}/payment-action`;

      sb.fake.scriptCharges('fail', 'requires_action');
      await releaseToMaker(sb);
      const pending = await maker.order(orderId);
      const accepted = await maker.accept(orderId, pending.version);
      await drain(sb);
      const cutoff = '2026-12-07T15:10:00.000Z';
      const failed = await buyer.order(orderId);
      expect(failed).toMatchObject({
        id: orderId, sessionId: checkout.sessionId, status: 'accepted', paymentStatus: 'definite_failure', currency: 'USD',
        deadlines: { retryDeadlineAt: cutoff }, serverNow: sb.clock.now().toISOString(), pickup: null,
        totals: { totalMinor: 2120 }, nextActions: ['cancel', 'retry_payment'],
        payment: { attempts: [{ attemptNo: 1, status: 'definite_failure', failureCode: 'card_declined', amountMinor: 2120 }], refunds: [] },
      });
      const [firstAttempt] = failed.payment.attempts;
      expect(await api<unknown>(sb, buyer1, 'GET', accepted.operationUrl)).toMatchObject({
        status: 200, body: { id: accepted.operationId, status: 'failed',
          result: { orderId, code: 'card_declined', status: 'retry_available', retryUntil: cutoff } },
      });
      await expect(buyer.paymentAction(orderId)).rejects.toMatchObject({ status: 409, code: 'payment_action_unavailable' });
      await expect(otherBuyer.retryPayment(orderId)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });
      await expect(buyer.retryPayment(orderId, 'pm_fake_unowned')).rejects.toMatchObject({ status: 422, code: 'payment_method_not_owned' });
      await expect(buyer.order(orderId)).resolves.toEqual(failed);
      expect(sb.fake.calls.createCharge).toHaveLength(1);

      await seedAlternateCard(sb, buyer1);
      sb.clock.advance(120_000);
      const retry = await buyer.retryPayment(orderId, alternateCard);
      expect(buyerExchanges.at(-1)).toEqual({ method: 'POST', path: retryPath, status: 202,
        payload: JSON.stringify({ paymentMethodRef: alternateCard }) });
      expect(retry.operationId).not.toBe(accepted.operationId);
      expect(retry.operationUrl).toBe(`/v1/operations/${retry.operationId}`);
      expect(retry.order).toEqual({ ...failed, paymentStatus: 'processing', version: failed.version + 1,
        nextActions: ['cancel'], serverNow: sb.clock.now().toISOString() });
      expect(await api<unknown>(sb, buyer1, 'GET', retry.operationUrl)).toMatchObject({
        status: 200, body: { id: retry.operationId, kind: 'order.payment', status: 'pending', result: null },
      });
      await drain(sb);
      const needsBank = await buyer.order(orderId);
      expect(needsBank).toMatchObject({
        id: orderId, sessionId: failed.sessionId, status: 'accepted', paymentStatus: 'action_required',
        deadlines: { retryDeadlineAt: cutoff }, totals: failed.totals, items: failed.items, nextActions: ['cancel', 'complete_payment_action'],
        payment: { attempts: [firstAttempt, { attemptNo: 2, status: 'action_required',
          failureCode: 'authentication_required', amountMinor: 2120 }], refunds: [] },
      });
      const [, bankAttempt] = needsBank.payment.attempts;
      const providerRef = bankAttempt.providerRef;
      if (!providerRef) throw new Error('The bank action must identify its provider object');
      expect(firstAttempt.providerRef).toBeTruthy();
      expect(providerRef).not.toBe(firstAttempt.providerRef);
      const { rows: attempts } = await sb.deps.pool.query<{ id: string }>(
        `SELECT id, predecessor_id, operation_id, payment_method_ref FROM payment_attempts
         WHERE seller_order_id = $1 ORDER BY attempt_no`, [orderId],
      );
      expect(attempts).toHaveLength(2);
      expect(attempts).toMatchObject([
        { predecessor_id: null, operation_id: accepted.operationId, payment_method_ref: paymentMethodRef },
        { predecessor_id: attempts[0].id, operation_id: retry.operationId, payment_method_ref: alternateCard },
      ]);
      const chargeCalls = [
        { operationKey: `payment.start:${orderId}:1`, paymentMethodRef,
          metadata: { seller_order_id: orderId, operation_id: accepted.operationId } },
        { operationKey: `payment.start:${orderId}:2`, paymentMethodRef: alternateCard,
          metadata: { seller_order_id: orderId, operation_id: retry.operationId } },
      ].map((call) => ({ ...call, customerRef: setup.customerRef, amountMinor: 2120, currency: 'USD' }));
      expect(sb.fake.calls.createCharge).toMatchObject(chargeCalls);

      const action = await buyer.paymentAction(orderId);
      expect(buyerExchanges.at(-1)).toEqual({ method: 'GET', path: actionPath, status: 200, payload: undefined });
      const providerSnapshot = await sb.fake.retrievePayment(providerRef);
      expect(providerSnapshot).toMatchObject({ objectId: providerRef, status: 'requires_action',
        operationKey: `payment.start:${orderId}:2`, clientSecret: expect.stringMatching(/_secret_sandbox$/) });
      expect(action).toEqual({ provider: 'fake', clientSecret: providerSnapshot.clientSecret, paymentMethodRef: alternateCard, until: cutoff });
      const rawAction = await api<unknown>(sb, buyer1, 'GET', actionPath);
      expect(rawAction).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store' } });
      expect(rawAction.body).toEqual(action);
      await expect(otherBuyer.paymentAction(orderId)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });
      await expect(otherBuyer.completePaymentAction(orderId)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });
      await expect(maker.paymentAction(orderId)).rejects.toMatchObject({ status: 404, code: 'order_not_found' });
      await expect(buyer.retryPayment(orderId, alternateCard)).rejects.toMatchObject({ status: 409, code: 'attempt_in_progress' });
      const makerOrder = await api<unknown>(sb, makerA, 'GET', orderPath);
      expect(makerOrder).toMatchObject({ status: 200, body: { payment: { attempts: [
        { attemptNo: 1, providerRef: null }, { attemptNo: 2, providerRef: null },
      ] } } });
      const foreignAction = await api<unknown>(sb, buyer2, 'GET', actionPath);
      expect(foreignAction).toMatchObject({ status: 404, body: { error: { code: 'order_not_found' } } });
      const [buyerOrder, pendingOperation] = await Promise.all([
        api<unknown>(sb, buyer1, 'GET', orderPath), api<unknown>(sb, buyer1, 'GET', retry.operationUrl),
      ]);
      expect(buyerOrder).toMatchObject({ status: 200, body: { id: orderId, paymentStatus: 'action_required' } });
      expect(pendingOperation).toMatchObject({ status: 200, body: { id: retry.operationId, status: 'pending' } });
      for (const raw of [buyerOrder, makerOrder, pendingOperation, foreignAction]) {
        const wire = JSON.stringify(raw.body);
        expect(wire).not.toContain('clientSecret');
        expect(wire).not.toContain(action.clientSecret);
      }

      // The in-process bank settles the same object. The client nudge still has to reconcile it.
      sb.fake.settleCharge(providerRef, 'succeeded');
      await expect(buyer.completePaymentAction(orderId)).resolves.toEqual({ operationId: retry.operationId });
      expect(buyerExchanges.at(-1)).toEqual({ method: 'POST', path: `${actionPath}/complete`, status: 202, payload: '{}' });
      await drain(sb);
      await expect(buyer.order(orderId)).resolves.toMatchObject({
        id: orderId, status: 'confirmed', paymentStatus: 'succeeded', totals: failed.totals,
        deadlines: { retryDeadlineAt: null }, confirmedAt: sb.clock.now().toISOString(),
        payment: { attempts: [firstAttempt, { ...bankAttempt, status: 'succeeded', failureCode: null }], refunds: [] },
      });
      expect(await api<unknown>(sb, buyer1, 'GET', retry.operationUrl)).toMatchObject({
        status: 200, body: { id: retry.operationId, status: 'succeeded', result: { orderId, status: 'confirmed' } },
      });
      const closedAction = await api<unknown>(sb, buyer1, 'GET', actionPath);
      expect(closedAction).toMatchObject({ status: 409, headers: { 'cache-control': 'no-store' } });
      expect(closedAction.body).toEqual({ error: { code: 'payment_action_unavailable', messageKey: 'errors.payment_action_unavailable' } });
      expect(sb.fake.calls.createCharge).toMatchObject(chargeCalls);
      expect(sb.fake.chargeCount()).toBe(2);
      expect(sb.fake.calls.createRefund).toEqual([]);
    } finally {
      await sb.app.close();
    }
  });
  it('F6/F7: parse operations review, order timeline, money trail and reconciliation', async () => {
    const { sb, ids: { markets: { pilot, london }, people: { buyer1, buyer2, makerA, founderA, founderB, support } } } = await freshWorld();
    try {
      const buyer = await signedClient(sb, buyer1, () => {});
      const maker = await signedClient(sb, makerA, () => {});
      const staff = await signedClient(sb, founderA, () => {});
      const financeExchanges: Exchange[] = [];
      const finance = await signedClient(sb, founderB, exchange => financeExchanges.push(exchange));
      const stranger = await signedClient(sb, buyer2, () => {});
      const setup = await buyer.setupPayment();
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      const preview = await buyer.preview({ marketId: pilot, sellers: [brownieSeller] });
      const placed = await buyer.checkout(offersToCheckout(preview.offers, pilot, randomUUID(), paymentMethodRef));
      const orderId = placed.orders[0].sellerOrderId;
      await releaseToMaker(sb);
      await maker.accept(orderId, (await maker.order(orderId)).version);
      await drain(sb);
      const secondPreview = await buyer.preview({ marketId: pilot, sellers: [{ makerId: CATALOG_IDS.makers.a,
        lines: [{ listingVersionId: CATALOG_IDS.versions.maamoul, quantity: 1 }] }] });
      const second = await buyer.checkout(offersToCheckout(secondPreview.offers, pilot, randomUUID(), paymentMethodRef));
      const completedId = second.orders[0].sellerOrderId;
      await releaseToMaker(sb);
      await maker.accept(completedId, (await maker.order(completedId)).version);
      await drain(sb);
      await maker.submitCode(completedId, (await buyer.handoffCode(completedId)).code);
      expect((await buyer.order(completedId)).status).toBe('completed');
      const proposal = await api<unknown>(sb, support, 'POST', '/v1/ops/approvals/goodwill-credits',
        { orderId: completedId, amountMinor: 500, reason: 'Synthetic customer care' });
      expect(proposal.status).toBe(201);
      const requestId = (proposal.body as { requestId: string }).requestId;
      const inbox = await staff.ops.paymentReview(pilot);
      expect(inbox).toMatchObject({ unresolvedPayments: [], refundsNeedingAttention: [], checkoutAttention: [],
        pendingApprovals: [expect.objectContaining({ id: requestId, orderId: completedId, revision: 1 })] });
      const timeline = await staff.ops.timeline(orderId);
      expect(timeline.entries.map(entry => entry.type)).toEqual(expect.arrayContaining(['order.submitted', 'order.confirmed', 'capture']));
      const before = await staff.ops.moneyTrail(orderId);
      expect(before).toMatchObject({ orderId, marketId: pilot, totalMinor: 2120,
        charges: [expect.objectContaining({ status: 'succeeded', amountMinor: 2120 })] });
      expect(before.charges?.[0].providerObjectId).toBeTruthy();
      expect(JSON.stringify({ inbox, timeline, before })).not.toContain(PRIVATE_PICKUP_MARKER);
      for (const client of [stranger, maker]) {
        await expect(client.ops.paymentReview(pilot)).rejects.toMatchObject({ status: 403 });
        await expect(client.ops.timeline(orderId)).rejects.toMatchObject({ status: 403 });
        await expect(client.ops.moneyTrail(orderId)).rejects.toMatchObject({ status: 403 });
      }
      // Founder B has global OWN/LEAD but no London OPS. Finance view must be explicit and typed.
      await expect(finance.ops.paymentReview(london)).rejects.toMatchObject({ status: 403 });
      expect(await finance.ops.paymentReview(london, { view: 'finance' })).toMatchObject({
        checkoutAttention: [], unresolvedPayments: [], pendingApprovals: [],
      });
      expect(financeExchanges.at(-1)).toMatchObject({ method: 'GET', path: `/v1/ops/payment-review?marketId=${london}&view=finance`, status: 200 });

      await maker.makerCancel(orderId, (await maker.order(orderId)).version, 'Synthetic damaged tray', 'waste');
      await drain(sb);
      const canceled = await buyer.order(orderId);
      expect(canceled).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled',
        payment: { refunds: [expect.objectContaining({ amountMinor: 2120, status: 'settled' })] } });
      const trail = await staff.ops.moneyTrail(orderId);
      expect(trail.refunds).toEqual([expect.objectContaining({ amountMinor: 2120, status: 'settled' })]);
      expect(trail.journals?.map(journal => journal.kind)).toEqual(expect.arrayContaining(['capture', 'maker_cancel_reversal', 'refund_settled']));
      const reconciliation = await staff.ops.reconcile(pilot, '2026-12-07');
      expect(reconciliation).toMatchObject({ marketId: pilot, localDate: '2026-12-07', timeZone: 'America/New_York',
        rangeFrom: '2026-12-07T05:00:00.000Z', rangeTo: '2026-12-08T05:00:00.000Z', matched: 3, openExceptions: [] });
      expect(reconciliation.runId).toBeTruthy();
      expect((await staff.ops.reconcile(pilot, '2026-12-07')).matched).toBe(3);
      expect(sb.fake.calls.createCharge).toHaveLength(2);
      expect(sb.fake.calls.createRefund).toHaveLength(1);
    } finally { await sb.app.close(); }
  });
  it('L6: parse sandbox clock and job-drain responses', async () => {
    const { sb, ids: { markets: { pilot }, people: { buyer1, makerA, founderA } } } = await freshWorld();
    try {
      const operator = await signedClient(sb, founderA, () => {});
      const buyer = await signedClient(sb, buyer1, () => {});
      const maker = await signedClient(sb, makerA, () => {});
      const anonymous = createApiClient({ baseUrl: 'https://checkout.test', getToken: () => null,
        fetchImpl: async (input, init) => { const reply = await sb.app.inject({ method: 'GET', url: new URL(String(input)).pathname });
          return new Response(reply.body, { status: reply.statusCode }); } });
      const initial = sb.clock.now().toISOString();
      expect(await operator.dev.clock()).toEqual({ now: initial });
      await expect(anonymous.dev.clock()).rejects.toMatchObject({ status: 401 });
      await expect(buyer.dev.clock()).rejects.toMatchObject({ status: 403 });
      await expect(buyer.dev.advanceClock(1000)).rejects.toMatchObject({ status: 403 });
      await expect(buyer.dev.drain()).rejects.toMatchObject({ status: 403 });
      expect(await operator.dev.clock()).toEqual({ now: initial });
      const setup = await buyer.setupPayment();
      const { paymentMethodRef } = await buyer.completePayment(setup.setupId);
      const { offers } = await buyer.preview({ marketId: pilot, sellers: [brownieSeller] });
      const placed = await buyer.checkout(offersToCheckout(offers, pilot, randomUUID(), paymentMethodRef));
      const orderId = placed.orders[0].sellerOrderId;
      expect(await operator.dev.advanceClock(299_000)).toEqual({ now: new Date(Date.parse(initial) + 299_000).toISOString() });
      const beforeRelease = await operator.dev.drain();
      expect(Number.isInteger(beforeRelease.processed) && beforeRelease.processed >= 0).toBe(true);
      expect(await maker.makerQueue()).toEqual({ orders: [] });
      expect(await operator.dev.advanceClock(1000)).toEqual({ now: new Date(Date.parse(initial) + 300_000).toISOString() });
      expect((await operator.dev.drain()).processed).toBeGreaterThan(0);
      expect((await maker.order(orderId)).status).toBe('maker_pending');
      expect(await operator.dev.drain()).toEqual({ processed: 0 });
      expect(sb.fake.calls.createCharge).toEqual([]);
      expect(sb.fake.calls.createRefund).toEqual([]);
    } finally { await sb.app.close(); }
  });
});
