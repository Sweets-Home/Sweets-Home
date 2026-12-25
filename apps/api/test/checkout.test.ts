import { basketContentsDigest, basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chargeStatus, CheckoutResult, Order } from '@sah/contracts';
import { getAvailability } from '../src/modules/inventory/stock';
import { withTx, type Pool, type Tx } from '../src/db/pool';
import { loadActor } from '../src/modules/identity/actor';
import { connectWithin } from '../src/modules/orders/budget';
import { admissionRetryDelay, admitChild, isAdmissionBusy, registerCheckout, settleAdmissions } from '../src/modules/orders/checkout';
import type { PreviewInput } from '../src/modules/orders/offers';
import type { PaymentProvider } from '../src/modules/payments/provider';
import { claimJobs } from '../src/platform/jobs';
import { api, checkout, checkoutOne, createSandbox, drain, getOrderAs, preview, setupPayment, type Sandbox } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { buildServer } from '../src/server';
import { freshWorld } from './helpers/sandbox';

let sb: Sandbox;
const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;
const START = '2026-12-07T15:00:00.000Z';
const brownies = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const trayA = { makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] };
const boxB = (quantity = 1) => ({ makerId: C.makers.b, lines: [{ listingVersionId: C.versions.ghorayeba, quantity }] });

describe('checkout with owned PostgreSQL', () => {
  const stockBlockers = new Set<() => Promise<void>>();
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: START }));
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.buyer2);
  });
  afterEach(async () => {
    await Promise.all([...stockBlockers].map((release) => release()));
    await settleAdmissions();
    await sb?.app.close();
  });

  const makerNotifications = async () => (await sb.deps.pool.query(`SELECT kind FROM notifications WHERE recipient_id = $1 ORDER BY created_at`, [P.makerA])).rows.map((r) => r.kind);
  const count = async (sql: string) => (await sb.deps.pool.query(sql)).rows[0].n as number;
  const addTray = () => api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 1, reason: 'second tray' });
  /** Submits accepted offers as one buyer intent. The key is the transport key; the intent is the purchase. */
  type AcceptedOffer = { offerId: string; digest: string; makerId?: string; lines?: { listingVersionId: string; quantity: number }[] };
  type Consent = { repeatOf?: string; revises?: { clientIntentId: string; makerId: string; offerDigest: string }; marketId?: string };
  function checkoutBody(offers: AcceptedOffer[], clientIntentId: string, paymentMethodRef?: string, extra: Consent = {}) {
    const known = offers.filter((offer) => offer.makerId && offer.lines);
    return {
      marketId: SANDBOX_IDS.markets.pilot, clientIntentId, paymentMethodRef, ...extra,
      basketDigest: basketDigest(known.map(({ makerId, lines }) => ({ makerId: makerId!, lines: lines! }))),
      offers: offers.map(({ offerId, digest }) => ({ offerId, digest })),
    };
  }
  const submit = (person: string, offers: AcceptedOffer[], clientIntentId = randomUUID(), idempotencyKey?: string, paymentMethodRef?: string, extra?: Consent) =>
    api(sb, person, 'POST', '/v1/checkouts', checkoutBody(offers, clientIntentId, paymentMethodRef, extra), { idempotencyKey });
  const publishAllergens = async (allergensDeclared: string[]) => {
    await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { allergensDeclared });
    await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
  };
  const peanutAdded = { kind: 'allergens', listingId: C.listings.brownies, title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };

  /** Another transaction holds a listing's stock row, as a concurrent last-unit admission would. Returns its backend PID. */
  async function holdStock(listingId: string) {
    const blocker = await sb.deps.pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT id FROM stock_items WHERE listing_id = $1 FOR UPDATE`, [listingId]);
    const pid = (await blocker.query<{ pid: number }>(`SELECT pg_backend_pid() AS pid`)).rows[0].pid;
    const release = async () => {
      if (!stockBlockers.delete(release)) return;
      try { await blocker.query('ROLLBACK'); } finally { blocker.release(); }
    };
    stockBlockers.add(release);
    return { pid, release };
  }
  /**
   * R3: resolves once an admission statement is blocked by that specific holder (pg_blocking_pids), not just once any lock
   * wait exists anywhere in the database.
   */
  async function untilBlockedBy(holder: { pid: number }, relation = 'stock_items') {
    for (let i = 0; i < 250; i += 1) {
      const { rows } = await sb.deps.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query ILIKE $2`, [holder.pid, `%${relation}%`]);
      if (rows[0].n > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no admission became blocked by backend ${holder.pid}`);
  }
  /** R3: waits until a maker's order is committed and visible to another connection. */
  async function untilOrderCommitted(makerId: string) {
    for (let i = 0; i < 250; i += 1) {
      if ((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = $1`, [makerId])).rows[0].n > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`maker ${makerId} has no committed order`);
  }

  describe('Stripe checkout card ownership', () => {
    const stripeBuyer = P.support;
    const defaultCard = 'pm_stripe_checkout_default';
    const selectedCard = 'pm_stripe_checkout_selected';
    const foreignCard = 'pm_stripe_checkout_foreign';
    const providerCall = vi.fn((): never => { throw new Error('Checkout called its payment provider'); });
    const payments: PaymentProvider = {
      name: 'stripe', account: 'acct_stripe_checkout_test', environment: 'test', createReplayWindowMs: 0,
      createPaymentSetup: providerCall, completePaymentSetup: providerCall, createCharge: providerCall,
      retrievePayment: providerCall, retrieveCharge: providerCall, replayCreate: providerCall, blockCharge: providerCall,
      reconcilePayment: providerCall, cancelPayment: providerCall, createRefund: providerCall,
      retrieveRefund: providerCall, verifyEvent: providerCall, listTransactions: providerCall,
    };
    let stripe: Sandbox;

    beforeEach(async () => {
      providerCall.mockClear();
      await sb.deps.pool.query(
        `INSERT INTO payment_customers (person_id, provider, customer_ref, default_payment_method_ref, created_at)
         VALUES ($1, 'stripe', 'cus_stripe_checkout_buyer', $3, $5),
                ($2, 'stripe', 'cus_stripe_checkout_other', $4, $5)`,
        [stripeBuyer, P.founderA, defaultCard, foreignCard, START],
      );
      await sb.deps.pool.query(
        `INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, $3), ($1, $4), ($2, $5)`,
        [stripeBuyer, P.founderA, defaultCard, selectedCard, foreignCard],
      );
      // The test config still selects fake. Checkout must scope its lookup to the injected server payment port.
      const deps = { ...sb.deps, payments };
      stripe = { ...sb, deps, app: await buildServer(deps) };
    });

    afterEach(async () => {
      await stripe?.app.close();
      expect(providerCall).not.toHaveBeenCalled();
    });

    const checkoutState = async () => (await sb.deps.pool.query(`
      SELECT (SELECT count(*)::int FROM checkout_sessions) AS sessions,
             (SELECT count(*)::int FROM purchase_claims) AS claims,
             (SELECT count(*)::int FROM seller_orders) AS orders,
             (SELECT count(*)::int FROM reservations) AS reservations,
             (SELECT count(*)::int FROM payment_attempts) AS attempts,
             (SELECT count(*)::int FROM jobs WHERE kind = 'payment.start') AS payment_jobs`
    )).rows[0];

    it.each([
      { selection: 'its default', explicit: undefined, expected: defaultCard },
      { selection: 'an explicitly selected', explicit: selectedCard, expected: selectedCard },
    ])('admits $selection owned Stripe card and retains one claim and hold across retries', async ({ explicit, expected }) => {
      const quote = await preview(stripe, stripeBuyer, { sellers: [trayA] });
      expect(quote.status).toBe(200);
      const intent = randomUUID();
      const key = randomUUID();
      const body = checkoutBody(quote.body.offers, intent, explicit);
      const send = () => api(stripe, stripeBuyer, 'POST', '/v1/checkouts', body, { idempotencyKey: key });
      const placed = await send();
      expect(placed).toMatchObject({ status: 201, body: { clientIntentId: intent, paymentMethodRef: expected,
        orders: [expect.objectContaining({ makerId: C.makers.a, currentStatus: 'held', chargedMinor: 0 })] } });
      const { sessionId } = placed.body;
      expect(await send()).toMatchObject({ status: 201, headers: { 'idempotent-replayed': 'true' }, body: { sessionId } });
      const claimed = await api(stripe, stripeBuyer, 'POST', '/v1/checkouts', { ...body, clientIntentId: randomUUID() });
      expect(claimed).toMatchObject({ status: 201, body: { sessionId, claimedBy: intent, paymentMethodRef: expected } });
      expect(await checkoutState()).toEqual({ sessions: 1, claims: 1, orders: 1, reservations: 1, attempts: 0, payment_jobs: 0 });
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 1, available: 0 });
    });

    it.each([
      { card: 'another Stripe buyer’s saved card', personId: stripeBuyer, explicit: foreignCard, code: 'payment_method_not_owned' },
      { card: 'a fake default card', personId: P.buyer1, explicit: undefined, code: 'payment_method_required' },
      { card: 'an explicitly selected fake card', personId: P.buyer1, explicit: 'pm_fake_visa', code: 'payment_method_required' },
    ])('rejects $card before creating a purchase', async ({ personId, explicit, code }) => {
      const quote = await preview(stripe, personId, { sellers: [trayA] });
      expect(quote.status).toBe(200);
      const result = await api(stripe, personId, 'POST', '/v1/checkouts', checkoutBody(quote.body.offers, randomUUID(), explicit));
      expect(result).toMatchObject({ status: 422, body: { error: { code } } });
      expect(await checkoutState()).toEqual({ sessions: 0, claims: 0, orders: 0, reservations: 0, attempts: 0, payment_jobs: 0 });
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0, available: 1 });
    });
  });

  describe('checkout preview and submission', () => {
    it('prices each maker on the server without holding stock or starting the five-minute clock (A07)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      expect(quote.status).toBe(200);
      expect(quote.body.offers.map((o: { makerId: string; netProductMinor: number; serviceFeeMinor: number; totalMinor: number }) => [o.makerId, o.netProductMinor, o.serviceFeeMinor, o.totalMinor]))
        .toEqual([[C.makers.a, 2000, 120, 2120], [C.makers.b, 1500, 90, 1590]]);
      expect(quote.body.totals).toEqual([{ currency: 'USD', totalMinor: 3710 }]);
      expect(quote.body.offers[0].lines[0]).toMatchObject({ title: 'Brownie tray', quantity: 1, available: 1 });
      const again = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      expect(again.body.offers.map((o: { digest: string }) => o.digest)).toEqual(quote.body.offers.map((o: { digest: string }) => o.digest)); // stable terms, stable digest
      const twoBoxes = await preview(sb, P.buyer1, { sellers: [trayA, boxB(2)] });
      expect(twoBoxes.body.offers[1].totalMinor).toBe(3180);
      expect(twoBoxes.body.totals).toEqual([{ currency: 'USD', totalMinor: 5300 }]);
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0, available: 1 });
      expect(await count(`SELECT count(*)::int AS n FROM jobs WHERE kind = 'order.release_buffer'`)).toBe(0);
    });

    it('admits an accepted offer: server-priced snapshot, one hold, buffer deadline', async () => {
      const res = await checkoutOne(sb, P.buyer1, brownies);
      expect(res.status).toBe(201);
      expect(res.body.rejected).toEqual([]);
      const [o] = res.body.orders;
      expect(o).toMatchObject({ makerId: C.makers.a, status: 'held', currentStatus: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' });
      const row = (await sb.deps.pool.query(`SELECT net_product_minor, service_fee_minor, commission_minor, maker_payable_minor, total_minor FROM seller_orders WHERE id = $1`, [o.sellerOrderId])).rows[0];
      expect(row).toEqual({ net_product_minor: 2000, service_fee_minor: 120, commission_minor: 320, maker_payable_minor: 1680, total_minor: 2120 });
      const view = await getOrderAs(sb, P.buyer1, o.sellerOrderId);
      expect(view.body.items[0]).toMatchObject({ title: 'Brownie tray', quantity: 1, allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'] });
      expect(view.body.nextActions).toEqual(['cancel']);
      expect(view.body.serverNow).toBe(START); // the server clock travels with every order view (single owner: this plan)
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 1, available: 0 });
    });

    it('asks again when a maker changes the price after the preview, says by how much, and keeps the other maker (A07)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { priceMinor: 2200 });
      await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res.status).toBe(201);
      expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]);
      expect(res.body.rejected).toEqual([expect.objectContaining({
        makerId: C.makers.a, code: 'offer_changed', previousTotalMinor: 2120, offer: expect.objectContaining({ totalMinor: 2332 }),
        changes: [{ kind: 'price', listingId: C.listings.brownies, title: 'Brownie tray', beforeMinor: 2000, afterMinor: 2200 }],
      })]);
      expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
      // The buyer accepts the new price explicitly, as a new request. Maker B's order is untouched.
      const retryOffer = res.body.rejected[0].offer;
      const again = await submit(P.buyer1, [retryOffer], randomUUID(), undefined, res.body.paymentMethodRef, {
        revises: { clientIntentId: res.body.clientIntentId, makerId: C.makers.a, offerDigest: retryOffer.digest },
      });
      expect(again.body.orders).toEqual([expect.objectContaining({ makerId: C.makers.a, totalMinor: 2332 })]);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.b}'`)).toBe(1);
    });

    it('prices a basket line saved at an older version at the current one and reports the actual change (A07, R2)', async () => {
      await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { description: 'Now with walnuts', allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] });
      const published = await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      expect(quote.body.unavailable).toEqual([]);
      // Not just "item_details": the buyer is told which allergen was added before accepting.
      expect(quote.body.offers[0]).toMatchObject({ makerId: C.makers.a, changes: [peanutAdded], lines: [expect.objectContaining({ listingVersionId: published.body.versionId })] });
      expect(quote.body.offers[1].changes).toEqual([]);
      await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { description: 'Walnuts, toasted' }); // no material change
      const v3 = await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
      const stale = await preview(sb, P.buyer1, { sellers: [{ makerId: C.makers.a, lines: [{ listingVersionId: published.body.versionId, quantity: 1 }] }] });
      expect(stale.body.offers[0].changes).toEqual([{ kind: 'item_details', listingId: C.listings.brownies, title: 'Brownie tray', beforeTitle: 'Brownie tray', beforeVersionId: published.body.versionId, afterVersionId: v3.body.versionId }]);
    });

    it('asks again when only an allergen changes after the preview, though the total is the same (A07)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res.status).toBe(201);
      expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]); // the unaffected maker keeps its order
      expect(res.body.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', previousTotalMinor: 2120, changes: [peanutAdded],
        offer: expect.objectContaining({ totalMinor: 2120, changes: [peanutAdded] }) })]);
    });

    it('asks again when the pickup locality changes, with the old and new place (A07, R2)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' });
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res.status).toBe(409);
      expect(res.body.error.rejected[0].changes).toEqual([{ kind: 'pickup', before: { method: 'pickup', locality: 'Perry Hall, MD' }, after: { method: 'pickup', locality: 'Nottingham, MD' } }]);
    });

    it('requires fresh consent for a changed private pickup address within the same locality', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      const privateValue = 'O4 Synthetic Changed Pickup';
      await api(sb, P.makerA, 'PUT', '/v1/makers/me', {
        kitchenAddress: { line1: privateValue, city: 'Perry Hall', region: 'MD', postalCode: '21128' },
      });
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res).toMatchObject({
        status: 409, body: { error: { rejected: [expect.objectContaining({ code: 'offer_changed',
          changes: [expect.objectContaining({ kind: 'pickup' })], offer: expect.anything() })] } },
      });
      expect(JSON.stringify(res.body)).not.toContain(privateValue);
      expect(JSON.stringify(res.body)).not.toContain('pickupContextRevision');
    });

    it('keeps a half-admitted checkout visible as processing on another device and finishes it once (A01, DL-34)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      const intent = randomUUID();
      const body = checkoutBody(quote.body.offers, intent);
      // The process stops after registering the intent and admitting only the first maker.
      await withTx(sb.deps.pool, async (tx) => registerCheckout({ tx, actor: await loadActor(tx, P.buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now() }, body));
      const first = (await sb.deps.pool.query(`SELECT id FROM checkout_children ORDER BY maker_id LIMIT 1`)).rows[0];
      await withTx(sb.deps.pool, (tx) => admitChild(tx, sb.deps, first.id));
      // A second device, with nothing saved locally, finds the purchase in progress.
      const seen = (await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body.intents[0];
      expect(seen).toMatchObject({ clientIntentId: intent, status: 'processing', orders: [expect.objectContaining({ makerId: C.makers.a })], pendingMakers: [C.makers.b] });
      sb.clock.advance(30_000);
      await drain(sb); // the checkout.admit backstop finishes maker B
      const done = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body;
      expect(done).toMatchObject({ status: 'complete', pendingMakers: [] });
      expect(done.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.a, C.makers.b]);
      const resent = await submit(P.buyer1, quote.body.offers, intent);
      expect(resent.body.orders).toEqual(done.orders); // the original admissions, not new ones
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(2);
    });

    it('answers a busy maker with a bounded 202 and a lookup, then finishes each maker once (A01, R2)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      const intent = randomUUID();
      const busy = await holdStock(C.listings.ghorayeba); // maker B's last-unit row is held by another admission
      const started = Date.now();
      const res = await submit(P.buyer1, quote.body.offers, intent, 'key-busy-0001');
      expect(Date.now() - started).toBeLessThan(2_500); // bounded: the buyer is not left on a spinner
      expect(res.status).toBe(202);
      expect(res.headers.location).toBe(`/v1/checkout-intents/${intent}`);
      expect(res.body).toMatchObject({ status: 'processing', lookup: `/v1/checkout-intents/${intent}`, orders: [], pendingMakers: [C.makers.a, C.makers.b] });
      // A second device sees the same parent while maker B is still waiting.
      expect((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body.intents).toEqual([expect.objectContaining({ clientIntentId: intent, status: 'processing' })]);
      await busy.release();
      await settleAdmissions(); // the background admission finishes maker B
      sb.clock.advance(30_000);
      await drain(sb); // the backstop finds nothing left to do
      const done = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body;
      expect(done).toMatchObject({ status: 'complete', pendingMakers: [] });
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(2); // each maker exactly once
      // Replay: the original admission next to the order's status now.
      const a = done.orders.find((o: { makerId: string }) => o.makerId === C.makers.a);
      await api(sb, P.buyer1, 'POST', `/v1/orders/${a.sellerOrderId}/cancel`, { expectedVersion: 1 });
      const replay = await submit(P.buyer1, quote.body.offers, intent, 'key-busy-0001');
      expect(replay.body.orders.find((o: { makerId: string }) => o.makerId === C.makers.a)).toMatchObject({ status: 'held', currentStatus: 'canceled' });
    });

    it.each(Array.from({ length: 20 }, (_, index) => index + 1))('decides after the stock lock: an offer that expires while waiting creates nothing, and keeps its change reasons (A07, R2) #%s', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      sb.clock.advance(14 * 60_000); // one minute of the offer left
      const busy = await holdStock(C.listings.brownies);
      const sending = submit(P.buyer1, quote.body.offers);
      await untilBlockedBy(busy);
      sb.clock.advance(2 * 60_000); // the offer expires while the admission waits for the stock row
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']); // and a new allergen is published at the same time
      await busy.release();
      const res = await sending;
      expect(res.status).toBe(409);
      expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'offer_expired', changes: [peanutAdded], offer: expect.objectContaining({ changes: [peanutAdded] }) })]);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(0);
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0, available: 1 });
    });

    it.each(Array.from({ length: 20 }, (_, index) => index + 1))('decides after the stock lock: an allergen published while waiting rejects only that maker (A07, R2) #%s', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      const busy = await holdStock(C.listings.brownies);
      const sending = submit(P.buyer1, quote.body.offers);
      await untilBlockedBy(busy);
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      await busy.release();
      const res = await sending;
      expect(res.status).toBe(201);
      expect(res.body.orders.map((o: { makerId: string }) => o.makerId)).toEqual([C.makers.b]); // the second maker is unaffected
      expect(res.body.rejected).toEqual([expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', changes: [peanutAdded] })]);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.a}'`)).toBe(0);
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ held: 0 });
    });

    it.each(Array.from({ length: 20 }, (_, index) => index + 1))('decides after the stock lock: a market paused while waiting admits nothing (A07, R2) #%s', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      const busy = await holdStock(C.listings.brownies);
      const sending = submit(P.buyer1, quote.body.offers);
      await untilBlockedBy(busy);
      await api(sb, P.founderB, 'POST', `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/pause`, { reason: 'coverage' });
      await busy.release();
      const res = await sending;
      expect(res.status).toBe(409);
      expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'market_paused' })]);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(0);
    });

    it.each(Array.from({ length: 20 }, (_, index) => index + 1))('starts each maker\'s five-minute buffer when that maker\'s stock hold is made (R2) #%s', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      const busy = await holdStock(C.listings.ghorayeba);
      const sending = submit(P.buyer1, quote.body.offers);
      await untilBlockedBy(busy);
      await untilOrderCommitted(C.makers.a); // R3: maker A's hold is committed before the clock moves
      sb.clock.advance(40_000); // maker B's hold is made 40 seconds after maker A's
      await busy.release();
      await sending;
      await settleAdmissions();
      const rows = (await sb.deps.pool.query(`SELECT maker_id, buffer_ends_at FROM seller_orders ORDER BY buffer_ends_at`)).rows;
      expect(rows.map((r) => [r.maker_id, r.buffer_ends_at.toISOString()])).toEqual([
        [C.makers.a, '2026-12-07T15:05:00.000Z'], [C.makers.b, '2026-12-07T15:05:40.000Z'],
      ]);
    });

    it('refuses a repeated offer ID before storing anything, with a documented code (R2)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      const [o] = quote.body.offers;
      const res = await submit(P.buyer1, [o, o]);
      expect(res).toMatchObject({ status: 422, body: { error: { code: 'duplicate_offer', offerId: o.offerId } } });
      expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(0);
    });

    it('returns a structured 409 with every maker\'s reason and new terms when every maker is rejected (R2)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      await api(sb, P.makerB, 'PUT', `/v1/listings/${C.listings.ghorayeba}`, { priceMinor: 1600 });
      await api(sb, P.makerB, 'POST', `/v1/listings/${C.listings.ghorayeba}/publish`);
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'checkout_rejected', status: 'complete', orders: [], pendingMakers: [] });
      expect(res.body.error.rejected).toEqual(expect.arrayContaining([
        expect.objectContaining({ makerId: C.makers.a, code: 'offer_changed', changes: [peanutAdded], offer: expect.objectContaining({ totalMinor: 2120 }) }),
        expect.objectContaining({ makerId: C.makers.b, code: 'offer_changed', changes: [expect.objectContaining({ kind: 'price', beforeMinor: 1500, afterMinor: 1600 })], offer: expect.objectContaining({ totalMinor: 1696 }) }),
      ]));
      expect(res.body.error.rejected).toHaveLength(2);
    });

    it('keeps the original card when the buyer accepts a revised offer, and leaves the other maker alone (R2)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const first = await submit(P.buyer1, quote.body.offers, randomUUID(), undefined, 'pm_fake_visa');
      expect(first.body.paymentMethodRef).toBe('pm_fake_visa');
      // The buyer later saves another card as the default. Accepting the revised offer must not switch cards silently.
      await sb.deps.pool.query(`UPDATE payment_customers SET default_payment_method_ref = 'pm_fake_other' WHERE person_id = $1`, [P.buyer1]);
      const retryOffer = first.body.rejected[0].offer;
      const revised = await submit(P.buyer1, [retryOffer], randomUUID(), undefined, first.body.paymentMethodRef, {
        revises: { clientIntentId: first.body.clientIntentId, makerId: C.makers.a, offerDigest: retryOffer.digest },
      });
      expect(revised.status).toBe(201);
      expect(revised.body.paymentMethodRef).toBe('pm_fake_visa');
      expect((await sb.deps.pool.query(`SELECT payment_method_ref FROM checkout_sessions ORDER BY created_at`)).rows.map((r) => r.payment_method_ref)).toEqual(['pm_fake_visa', 'pm_fake_visa']);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders WHERE maker_id = '${C.makers.b}'`)).toBe(1);
    });

    it('refuses new checkouts while the market is paused', async () => {
      await api(sb, P.founderB, 'POST', `/v1/ops/markets/${SANDBOX_IDS.markets.pilot}/pause`, { reason: 'coverage' });
      const res = await checkoutOne(sb, P.buyer1, brownies);
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('market_paused');
      expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(0);
    });

    it('sells the last tray once and records the other buyer\'s definite rejection', async () => {
      expect((await checkoutOne(sb, P.buyer1, brownies)).status).toBe(201);
      const second = await checkoutOne(sb, P.buyer2, brownies);
      expect(second.status).toBe(409);
      expect(second.body.error.rejected[0]).toMatchObject({ code: 'insufficient_stock', available: 0 });
      const mine = (await api(sb, P.buyer2, 'GET', '/v1/checkout-intents')).body.intents;
      expect(mine).toEqual([expect.objectContaining({ clientIntentId: second.body.error.clientIntentId, orders: [], rejected: [expect.objectContaining({ code: 'insufficient_stock' })] })]);
    });

    it('requires a payment method', async () => {
      const res = await checkoutOne(sb, P.founderA, brownies);
      expect(res.status).toBe(422);
      expect(res.body.error.code).toBe('payment_method_required');
    });

    it('binds fake setup and customer ownership across an actual provider restart', async () => {
      const start = (personId: string) => api(sb, personId, 'POST', '/v1/payment-methods/setup');
      const complete = (personId: string, setupId: string) =>
        api(sb, personId, 'POST', '/v1/payment-methods/complete', { setupId });
      const first = await start(P.buyer1);
      expect(first.status).toBe(200);
      const { pool } = sb.deps;
      const { clock, fake: oldProvider } = sb;
      await sb.app.close();
      sb = await createSandbox({ pool, clock });
      expect(sb.fake).not.toBe(oldProvider);

      const other = await start(P.support);
      const newFirst = await start(P.buyer1);
      expect(other.status).toBe(200);
      expect(newFirst.status).toBe(200);
      expect(other.body.customerRef).not.toBe(first.body.customerRef);
      expect(newFirst.body.customerRef).toBe(first.body.customerRef);
      expect(new Set([first.body.setupId, other.body.setupId, newFirst.body.setupId]).size).toBe(3);
      expect((await complete(P.buyer1, first.body.setupId)).status).toBe(422);
      expect((await complete(P.support, first.body.setupId)).status).toBe(422);
      expect((await complete(P.buyer1, other.body.setupId)).status).toBe(422);
      expect((await complete(P.support, newFirst.body.setupId)).status).toBe(422);
      expect((await complete(P.support, other.body.setupId)).status).toBe(200);
      expect((await complete(P.buyer1, newFirst.body.setupId)).status).toBe(200);
      const { rows } = await pool.query('SELECT customer_ref FROM payment_customers');
      expect(new Set(rows.map((row) => row.customer_ref)).size).toBe(rows.length);
      expect([oldProvider.chargeCount(), sb.fake.chargeCount()]).toEqual([0, 0]);
    });

    it('replaces an offer older than 15 minutes with a fresh one to accept (DL-33)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      sb.clock.advance(15 * 60_000);
      const res = await submit(P.buyer1, quote.body.offers);
      expect(res.status).toBe(409);
      expect(res.body.error.rejected).toEqual([expect.objectContaining({ code: 'offer_expired', changes: [], offer: expect.objectContaining({ totalMinor: 2120 }) })]);
      expect((await submit(P.buyer1, [res.body.error.rejected[0].offer], randomUUID(), undefined, res.body.error.paymentMethodRef, {
        repeatOf: res.body.error.clientIntentId,
      })).status).toBe(201);
    });

    it('returns the original result when the same intent is sent again, even under a new key and with spare stock (A01)', async () => {
      await addTray(); // 2 in stock, so a second order would be possible and visible
      const quote = await preview(sb, P.buyer1, { sellers: [trayA] });
      const intent = randomUUID();
      const first = await submit(P.buyer1, quote.body.offers, intent, 'key-first-0001');
      const replay = await submit(P.buyer1, quote.body.offers, intent, 'key-first-0001'); // the reply was lost
      const resumed = await submit(P.buyer1, quote.body.offers, intent, 'key-after-signin-0001'); // resent after a 401 and a new sign-in, or from the web
      expect(replay.body).toEqual(first.body);
      expect(resumed.status).toBe(201);
      expect(resumed.body.orders).toEqual(first.body.orders);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(1);
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 2, held: 1, available: 1 });
    });

    it('refuses a different basket under the same intent, and a different body under the same key (A01)', async () => {
      const quote = await preview(sb, P.buyer1, { sellers: [trayA, boxB()] });
      const intent = randomUUID();
      expect((await submit(P.buyer1, [quote.body.offers[0]], intent, 'key-change-0001')).status).toBe(201);
      const changed = await submit(P.buyer1, quote.body.offers, intent, 'key-change-0002');
      expect(changed).toMatchObject({ status: 409, body: { error: { code: 'intent_body_changed', clientIntentId: intent } } });
      const reusedKey = await submit(P.buyer1, quote.body.offers, randomUUID(), 'key-change-0001');
      expect(reusedKey).toMatchObject({ status: 409, body: { error: { code: 'idempotency_key_reused' } } });
    });

    it('admits one checkout when two tabs send the same purchase with their own previews (A01, R2)', async () => {
      await addTray(); // stock for two, so a second order would be possible
      const tabA = await preview(sb, P.buyer1, { sellers: [trayA] });
      const tabB = await preview(sb, P.buyer1, { sellers: [trayA] }); // independent preview, different offer ID
      const intent = randomUUID(); // both tabs derive the same purchase ID from the shared draft (Plan 02 Task 1)
      const [a, b] = await Promise.all([submit(P.buyer1, tabA.body.offers, intent, 'key-tab-a-0001'), submit(P.buyer1, tabB.body.offers, intent, 'key-tab-b-0001')]);
      const winner = a.status === 201 ? a : b;
      const equivalent = winner === a ? b : a;
      expect(equivalent).toMatchObject({ status: 200, body: { equivalent: true, clientIntentId: intent } });
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`)).body.orders).toEqual(winner.body.orders);
      expect(await count(`SELECT count(*)::int AS n FROM checkout_sessions`)).toBe(1);
      expect(await count(`SELECT count(*)::int AS n FROM seller_orders`)).toBe(1);
    });

    it('lets the signed-in buyer find every checkout from any device, and nobody else (A01)', async () => {
      const res = await checkoutOne(sb, P.buyer1, brownies);
      const list = await api(sb, P.buyer1, 'GET', '/v1/checkout-intents');
      expect(list.body.intents).toEqual([expect.objectContaining({
        clientIntentId: res.body.clientIntentId, sessionId: res.body.sessionId, status: 'complete',
        basketDigest: basketDigest([trayA]), orders: [expect.objectContaining({ makerId: C.makers.a, totalMinor: 2120 })],
      })]);
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${res.body.clientIntentId}`)).body.orders).toHaveLength(1);
      expect((await api(sb, P.buyer2, 'GET', '/v1/checkout-intents')).body.intents).toEqual([]);
      expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/${res.body.clientIntentId}`)).status).toBe(404);
      // An intent that never reached the server is absent: the client may resend it with the original body and key.
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${randomUUID()}`)).status).toBe(404);
    });

    it('pages the checkout list with a cursor', async () => {
      let repeatOf: string | undefined;
      for (let i = 0; i < 3; i += 1) {
        const request = await checkout(sb, P.buyer1, { repeatOf, sellers: [{ makerId: C.makers.b, expectedTotalMinor: 1590, lines: [{ listingVersionId: C.versions.ghorayeba, quantity: 1 }] }] });
        expect(request.status).toBe(201);
        repeatOf = request.body.clientIntentId;
        sb.clock.advance(1000);
      }
      const first = (await api(sb, P.buyer1, 'GET', '/v1/checkout-intents?limit=2')).body;
      expect(first.intents).toHaveLength(2);
      const second = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
      expect(second.intents).toHaveLength(1);
      expect(second.nextCursor).toBeNull();
    });

    it('finds a recent identical basket in one server lookup, even behind more than five pages of checkouts (DL-31, R2)', async () => {
      const res = await checkoutOne(sb, P.buyer1, brownies);
      // 120 later checkouts with other baskets: far more than five pages of 20.
      await sb.deps.pool.query(
        `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref, basket_digest, basket_contents_digest, status, created_at)
         SELECT $1, $2, gen_random_uuid(), 'filler', 'pm_fake_visa', lpad(g::text, 64, '0'), lpad(g::text, 64, '0'), 'complete', $3::timestamptz + (g || ' seconds')::interval FROM generate_series(1, 120) g`,
        [P.buyer1, SANDBOX_IDS.markets.pilot, START]);
      sb.clock.advance(29 * 60_000);
      const fp = encodeURIComponent(basketDigest([trayA]));
      const hit = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?digest=${fp}`)).body;
      expect(hit.matches.map((m: { clientIntentId: string }) => m.clientIntentId)).toEqual([res.body.clientIntentId]);
      expect(hit.serverNow).toBe('2026-12-07T15:29:00.000Z');
      expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/recent?digest=${fp}`)).body.matches).toEqual([]); // never another buyer's
      sb.clock.advance(60_000); // past 30 minutes
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?digest=${fp}`)).body.matches).toEqual([]);
      // A checkout where every maker was rejected placed nothing, so it is not reported as a duplicate.
      const lost = await checkoutOne(sb, P.buyer2, brownies);
      expect(lost.status).toBe(409);
      expect((await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/recent?digest=${fp}`)).body.matches).toEqual([]);
    });
  });

  describe('five-minute buffer', () => {
    it('hides the request from the maker until 5:00 and then releases it with a 30-minute response window', async () => {
      const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
      sb.clock.set('2026-12-07T15:04:59.999Z');
      await drain(sb);
      expect(await makerNotifications()).toEqual([]);
      expect((await getOrderAs(sb, P.makerA, id)).status).toBe(404);
      sb.clock.set('2026-12-07T15:05:00.000Z');
      await drain(sb);
      const maker = await getOrderAs(sb, P.makerA, id);
      expect(maker.status).toBe(200);
      expect(maker.body).toMatchObject({ status: 'maker_pending', deadlines: { responseDeadlineAt: '2026-12-07T15:35:00.000Z' }, nextActions: ['accept', 'decline'] });
      expect(await makerNotifications()).toEqual(['order.request_released']);
    });

    it('cancels free during the buffer and after release, releasing the hold once', async () => {
      const first = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0];
      sb.clock.set('2026-12-07T15:04:59.000Z');
      const canceled = await api(sb, P.buyer1, 'POST', `/v1/orders/${first.sellerOrderId}/cancel`, { expectedVersion: 1 });
      expect(canceled.body).toMatchObject({ status: 'canceled', paymentStatus: 'none', cancelReason: 'customer_free_cancel' });
      expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
      await drain(sb);
      expect(await makerNotifications()).toEqual([]);
      expect((await getOrderAs(sb, P.makerA, first.sellerOrderId)).status).toBe(404);

      const second = (await checkoutOne(sb, P.buyer2, brownies)).body.orders[0];
      sb.clock.advance(5 * 60_000);
      await drain(sb);
      sb.clock.advance(1000);
      const view = await getOrderAs(sb, P.buyer2, second.sellerOrderId);
      const late = await api(sb, P.buyer2, 'POST', `/v1/orders/${second.sellerOrderId}/cancel`, { expectedVersion: view.body.version });
      expect(late.body.status).toBe('canceled');
      expect(await makerNotifications()).toEqual(['order.request_released', 'order.canceled_by_customer']);
    });

    it('rejects a cancel with a stale version', async () => {
      const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
      sb.clock.advance(5 * 60_000);
      await drain(sb);
      const res = await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: 1 });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ code: 'stale_version', version: 2 });
    });

    it('resolves a cancel/release race to one consistent outcome, and a replay changes nothing', async () => {
      const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
      sb.clock.set('2026-12-07T15:05:00.000Z');
      await Promise.all([api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: 1 }), drain(sb)]);
      let order = (await getOrderAs(sb, P.buyer1, id)).body;
      if (order.status !== 'canceled') {
        expect(order.status).toBe('maker_pending');
        order = (await api(sb, P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: order.version })).body;
      }
      expect(order.status).toBe('canceled');
      await sb.deps.pool.query("UPDATE jobs SET status = 'ready' WHERE operation_key = $1", [`order.release_buffer:${id}`]);
      await drain(sb);
      expect((await getOrderAs(sb, P.buyer1, id)).body.status).toBe('canceled');
      expect(await getAvailability(sb.deps.pool, C.listings.brownies)).toMatchObject({ onHand: 1, held: 0, available: 1 });
    });

    it('never shows the order to another customer or another maker', async () => {
      const id = (await checkoutOne(sb, P.buyer1, brownies)).body.orders[0].sellerOrderId;
      sb.clock.advance(5 * 60_000);
      await drain(sb);
      expect((await getOrderAs(sb, P.buyer2, id)).status).toBe(404);
      expect((await getOrderAs(sb, P.makerB, id)).status).toBe(404);
    });
  });

  describe('binding checkout cases', () => {
    const pilot = SANDBOX_IDS.markets.pilot;
    const london = SANDBOX_IDS.markets.london;
    const ops = `/v1/ops/payment-review?marketId=${pilot}`;
    const recover = (childId: string, action: 'admit' | 'reject') => `/v1/ops/payment-review/checkout-children/${childId}/${action}`;
    const bodyView = (res: Awaited<ReturnType<typeof submit>>) => res.status === 409 && res.body.error.code === 'checkout_rejected'
      ? res.body.error : res.body;
    const quoteFor = async (sellers: PreviewInput['sellers'] = [trayA], person: string = P.buyer1) => {
      const quote = await preview(sb, person, { sellers });
      expect(quote.status).toBe(200);
      return quote.body.offers as AcceptedOffer[];
    };
    const register = (offers: AcceptedOffer[], clientIntentId = randomUUID()) =>
      withTx(sb.deps.pool, async (tx) => registerCheckout({
        tx, actor: await loadActor(tx, P.buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now(),
      }, checkoutBody(offers, clientIntentId)));
    const attentionChild = async (sessionId: string) => (await sb.deps.pool.query<{ id: string }>(
      "SELECT id FROM checkout_children WHERE session_id = $1 AND status = 'needs_attention'", [sessionId],
    )).rows[0].id;

    it('replays an equivalent preview and refuses changed card, contents, or terms on the same intent', async () => {
      await addTray();
      const saved = await quoteFor();
      const intent = randomUUID();
      const placed = await submit(P.buyer1, saved, intent);
      expect(placed.status).toBe(201);
      const equivalent = await submit(P.buyer1, await quoteFor(), intent);
      expect(equivalent).toMatchObject({ status: 200, body: { equivalent: true, sessionId: placed.body.sessionId } });
      await sb.deps.pool.query("INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, 'pm_fake_other')", [P.buyer1]);
      expect(await submit(P.buyer1, saved, intent, undefined, 'pm_fake_other')).toMatchObject({
        status: 409, body: { error: { code: 'intent_body_changed', differs: ['payment_method'] } },
      });
      expect(await submit(P.buyer1, await quoteFor([boxB()]), intent)).toMatchObject({
        status: 409, body: { error: { code: 'intent_body_changed', differs: expect.arrayContaining(['contents']) } },
      });
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      expect(await submit(P.buyer1, await quoteFor(), intent)).toMatchObject({
        status: 409, body: { error: { code: 'intent_body_changed', differs: ['terms'] } },
      });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('claims one purchase across separate client IDs, limits repeatOf to the owner/market/family, and permits one deliberate repeat', async () => {
      await addTray();
      const [phone, web] = await Promise.all([quoteFor([trayA, boxB()]), quoteFor([boxB(), trayA])]);
      const results = await Promise.all([submit(P.buyer1, phone), submit(P.buyer1, web)]);
      const claimed = results.find((r) => r.body.claimedBy);
      const original = results.find((r) => !r.body.claimedBy);
      expect(claimed?.body.claimedBy).toBe(original?.body.clientIntentId);
      expect(claimed?.body.sessionId).toBe(original?.body.sessionId);
      expect(await count('SELECT count(*)::int AS n FROM checkout_sessions')).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(2);
      expect(sb.fake.chargeCount()).toBe(0);

      const repeatOf = original!.body.clientIntentId;
      expect((await submit(P.buyer2, await quoteFor([trayA], P.buyer2), randomUUID(), undefined, undefined, { repeatOf })).status).toBe(404);
      expect((await submit(P.buyer1, await quoteFor([trayA]), randomUUID(), undefined, undefined, { repeatOf })).status).toBe(409);
      expect((await submit(P.buyer1, phone, randomUUID(), undefined, undefined, { repeatOf, marketId: london })).status).toBe(409);
      expect((await submit(P.buyer1, await quoteFor([trayA, boxB()]), randomUUID(), undefined, undefined, { repeatOf })).status).toBe(201);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(4);
      const digest = original!.body.basketDigest;
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?digest=${digest}`)).body.matches).toHaveLength(2);
    });

    it('keeps the logical claim across a republished price/allergen and reports typed fresh-consent differences', async () => {
      await addTray();
      const first = await submit(P.buyer1, await quoteFor());
      await api(sb, P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, {
        priceMinor: 2200, allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'],
      });
      await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`);
      const latest = await quoteFor();
      const second = await submit(P.buyer1, latest);
      expect(second).toMatchObject({ status: 409, body: { error: {
        code: 'purchase_in_progress', differs: expect.arrayContaining(['allergens', 'price']),
        purchase: { clientIntentId: first.body.clientIntentId, basketContentsDigest: first.body.basketContentsDigest },
      } } });
      expect(basketDigest(latest as Parameters<typeof basketDigest>[0])).not.toBe(first.body.basketDigest);
      expect(first.body.basketContentsDigest).toBe(basketContentsDigest([{ makerId: C.makers.a, lines: [{ listingId: C.listings.brownies, quantity: 1 }] }]));
      expect(await count('SELECT count(*)::int AS n FROM checkout_sessions')).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('reports card and pickup differences on an existing claim and does not create another order', async () => {
      await addTray();
      const first = await submit(P.buyer1, await quoteFor());
      await sb.deps.pool.query("INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, 'pm_fake_other')", [P.buyer1]);
      await api(sb, P.makerA, 'PUT', '/v1/makers/me', { locality: 'Nottingham, MD' });
      const second = await submit(P.buyer1, await quoteFor(), randomUUID(), undefined, 'pm_fake_other');
      expect(second).toMatchObject({ status: 409, body: { error: {
        code: 'purchase_in_progress', differs: expect.arrayContaining(['payment_method', 'pickup']),
        purchase: { clientIntentId: first.body.clientIntentId },
      } } });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('links one successor per rejected maker across devices and refuses revisions of accepted or foreign portions', async () => {
      const offered = await quoteFor([trayA, boxB()]);
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const parent = await submit(P.buyer1, offered);
      const revised = parent.body.rejected[0].offer;
      const revises = { clientIntentId: parent.body.clientIntentId, makerId: C.makers.a, offerDigest: revised.digest };
      expect((await submit(P.buyer1, [offered[1]], randomUUID(), undefined, undefined, {
        revises: { ...revises, makerId: C.makers.b, offerDigest: offered[1].digest },
      })).status).toBe(409);
      expect((await submit(P.buyer2, await quoteFor([trayA], P.buyer2), randomUUID(), undefined, undefined, { revises })).status).toBe(404);
      const outcomes = await Promise.all([
        submit(P.buyer1, [revised], randomUUID(), undefined, parent.body.paymentMethodRef, { revises }),
        submit(P.buyer1, [revised], randomUUID(), undefined, parent.body.paymentMethodRef, { revises }),
      ]);
      expect(outcomes.map((res) => bodyView(res).sessionId)).toEqual([bodyView(outcomes[0]).sessionId, bodyView(outcomes[0]).sessionId]);
      expect(bodyView(outcomes[0]).revises).toEqual(revises);
      expect((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${parent.body.clientIntentId}`)).body.revisedBy)
        .toEqual([{ clientIntentId: bodyView(outcomes[0]).clientIntentId, makerId: C.makers.a, offerDigest: revised.digest }]);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(2);
    });

    it('keeps a revision linked and returns its own newly changed terms when rejected again', async () => {
      const original = await quoteFor();
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const first = await submit(P.buyer1, original);
      const view = bodyView(first);
      const retry = view.rejected[0].offer;
      const revises = { clientIntentId: view.clientIntentId, makerId: C.makers.a, offerDigest: retry.digest };
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut', 'sesame']);
      const res = await submit(P.buyer1, [retry], randomUUID(), undefined, view.paymentMethodRef, { revises });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({ revises, rejected: [expect.objectContaining({ code: 'offer_changed',
        changes: [expect.objectContaining({ kind: 'allergens', added: ['sesame'] })], offer: expect.anything() })] });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(0);
    });

    it('keeps the consented card when a linked revision omits it after the default changed', async () => {
      const old = await quoteFor();
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const original = bodyView(await submit(P.buyer1, old));
      const retry = original.rejected[0].offer;
      const revises = { clientIntentId: original.clientIntentId, makerId: C.makers.a, offerDigest: retry.digest };
      await sb.deps.pool.query("INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, 'pm_fake_other')", [P.buyer1]);
      await sb.deps.pool.query("UPDATE payment_customers SET default_payment_method_ref = 'pm_fake_other' WHERE person_id = $1", [P.buyer1]);
      const [omitted, selected] = await Promise.all([
        submit(P.buyer1, [retry], randomUUID(), undefined, undefined, { revises }),
        submit(P.buyer1, [retry], randomUUID(), undefined, original.paymentMethodRef, { revises }),
      ]);
      expect(bodyView(omitted)).toMatchObject({ paymentMethodRef: original.paymentMethodRef, revises });
      expect(bodyView(selected).sessionId).toBe(bodyView(omitted).sessionId);
      const alternate = await submit(P.buyer1, [retry], randomUUID(), undefined, 'pm_fake_other', { revises });
      expect(alternate).toMatchObject({ status: 409, body: { error: { code: 'purchase_in_progress',
        differs: ['payment_method'], purchase: { sessionId: bodyView(omitted).sessionId, paymentMethodRef: original.paymentMethodRef } } } });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('rejects a conflicting owned card before linking a successor and permits the consented card', async () => {
      const originalOffers = await quoteFor();
      await publishAllergens(['wheat', 'milk', 'egg', 'peanut']);
      const original = bodyView(await submit(P.buyer1, originalOffers));
      const retry = original.rejected[0].offer;
      const revises = { clientIntentId: original.clientIntentId, makerId: C.makers.a, offerDigest: retry.digest };
      await sb.deps.pool.query("INSERT INTO payment_methods (person_id, payment_method_ref) VALUES ($1, 'pm_fake_other')", [P.buyer1]);
      await sb.deps.pool.query("UPDATE payment_customers SET default_payment_method_ref = 'pm_fake_other' WHERE person_id = $1", [P.buyer1]);
      const selected = await submit(P.buyer1, [retry], randomUUID(), undefined, 'pm_fake_other', { revises });
      expect(selected).toMatchObject({ status: 409, body: { error: { code: 'checkout_revision_payment_method_changed',
        clientIntentId: original.clientIntentId, differs: ['payment_method'] } } });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(0);
      const consented = await submit(P.buyer1, [retry], randomUUID(), undefined, original.paymentMethodRef, { revises });
      expect(consented).toMatchObject({ status: 201, body: { paymentMethodRef: original.paymentMethodRef, revises } });
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it.each(['accepted', 'confirmed', 'canceled', 'completed', 'declined', 'expired'] as const)(
      'expires a settled %s purchase claim at thirty minutes',
      async (status) => {
        await addTray();
        const first = await submit(P.buyer1, await quoteFor());
        expect(first.status).toBe(201);
        await sb.deps.pool.query('UPDATE seller_orders SET status = $2 WHERE id = $1', [first.body.orders[0].sellerOrderId, status]);
        sb.clock.advance(30 * 60_000 - 1);
        const within = await submit(P.buyer1, await quoteFor());
        expect(within.body.claimedBy).toBe(first.body.clientIntentId);
        sb.clock.advance(1);
        const next = await submit(P.buyer1, await quoteFor());
        expect(next.status).toBe(201);
        expect(next.body.claimedBy).toBeUndefined();
        expect(next.body.sessionId).not.toBe(first.body.sessionId);
        expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(2);
      },
    );

    it('keeps a maker-pending purchase claimed after the window', async () => {
      await addTray();
      const first = await submit(P.buyer1, await quoteFor());
      sb.clock.advance(5 * 60_000);
      await drain(sb);
      sb.clock.advance(25 * 60_000);
      const revived = await submit(P.buyer1, await quoteFor());
      expect(revived.body.claimedBy).toBe(first.body.clientIntentId);
      expect(revived.body.orders[0].currentStatus).toBe('maker_pending');
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('keeps one duplicate-maker rejection and excludes its ambiguous quantity from a mixed purchase claim', async () => {
      const [one] = await quoteFor();
      const [two] = await quoteFor([{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 2 }] }]);
      const [other] = await quoteFor([boxB()]);
      const result = await submit(P.buyer1, [two, other, one]);
      expect(result.status).toBe(201);
      expect(result.body.rejected).toEqual([{ makerId: C.makers.a, code: 'duplicate_maker' }]);
      expect(result.body.orders).toEqual([expect.objectContaining({ makerId: C.makers.b })]);
      expect(result.body.basketContentsDigest).toBe(basketContentsDigest([
        { makerId: C.makers.b, lines: [{ listingId: C.listings.ghorayeba, quantity: 1 }] },
      ]));
      expect((await sb.deps.pool.query('SELECT maker_id, status FROM checkout_children ORDER BY maker_id')).rows).toEqual([
        { maker_id: C.makers.a, status: 'rejected' }, { maker_id: C.makers.b, status: 'admitted' },
      ]);
      expect((await getAvailability(sb.deps.pool, C.listings.brownies)).held).toBe(0);
    });

    it('keeps an owned digest mismatch visible alongside an independently pending portion in the durable receipt', async () => {
      const [first, second] = await quoteFor([trayA, boxB()]);
      const intent = randomUUID();
      const response = await register([{ ...first, digest: 'd'.repeat(64) }, second], intent);
      expect(CheckoutResult.parse(response.body.receipt)).toMatchObject({ clientIntentId: intent,
        pendingMakers: [C.makers.b], rejected: [{ makerId: C.makers.a, code: 'offer_digest_mismatch' }], orders: [] });
    });

    it('does not attribute another order’s succeeded payment to this checkout', async () => {
      const owned = await submit(P.buyer1, await quoteFor());
      const other = await submit(P.buyer2, await quoteFor([boxB()], P.buyer2));
      expect([owned.status, other.status]).toEqual([201, 201]);
      await sb.deps.pool.query(`INSERT INTO payment_attempts (seller_order_id, attempt_no, operation_key, provider,
        provider_account, environment, customer_ref, payment_method_ref, amount_minor, currency, status, created_at, updated_at)
        VALUES ($1, 1, 'o4-other-order-attempt', 'fake', 'sandbox', 'test', 'cus_synthetic', 'pm_fake_visa', 900, 'USD', 'succeeded', $2, $2)`,
      [other.body.orders[0].sellerOrderId, sb.clock.now()]);
      const found = await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${owned.body.clientIntentId}`);
      expect(CheckoutResult.parse(found.body).orders.map((order) => order.chargedMinor)).toEqual([0]);
      const foundOther = await api(sb, P.buyer2, 'GET', `/v1/checkout-intents/${other.body.clientIntentId}`);
      expect(CheckoutResult.parse(foundOther.body).orders.map((order) => order.chargedMinor)).toEqual([900]);
      const ownedDetail = Order.parse((await getOrderAs(sb, P.buyer1, owned.body.orders[0].sellerOrderId)).body);
      expect(ownedDetail.payment.attempts).toEqual([]);
      expect(chargeStatus(ownedDetail)).toEqual({ key: 'charge.not_yet', amountMinor: null });
      const otherDetail = Order.parse((await getOrderAs(sb, P.buyer2, other.body.orders[0].sellerOrderId)).body);
      expect(chargeStatus(otherDetail)).toEqual({ key: 'charge.charged', amountMinor: 900 });
    });

    it('stores known rejections in the receipt and responds without another connection when admissions cannot connect', async () => {
      const [known] = await quoteFor();
      const unknown = { offerId: randomUUID(), digest: 'a'.repeat(64) };
      const pool = sb.deps.pool;
      const connect = pool.connect.bind(pool);
      let open!: () => void;
      const blocked = new Promise<void>((resolve) => { open = resolve; });
      let requests = 0;
      const spy = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
        requests++;
        if (requests === 1) return Reflect.apply(connect, pool, args);
        if (args.length) { void blocked.then(() => Reflect.apply(connect, pool, args)); return; }
        return blocked.then(() => Reflect.apply(connect, pool, args));
      }) as typeof pool.connect);
      try {
        const started = performance.now();
        const response = await submit(P.buyer1, [known, unknown]);
        expect(performance.now() - started).toBeLessThan(2500);
        expect(response.status).toBe(202);
        expect(requests).toBe(2);
        expect(CheckoutResult.parse(response.body)).toMatchObject({
          pendingMakers: [C.makers.a], orders: [], rejected: [expect.objectContaining({ code: 'offer_not_found' })],
        });
      } finally {
        open();
        spy.mockRestore();
        await settleAdmissions();
      }
    });

    it('uses the saved receipt if the optional final read cannot obtain a connection within the remaining budget', async () => {
      const offers = await quoteFor();
      const pool = sb.deps.pool;
      const connect = pool.connect.bind(pool);
      const intent = randomUUID();
      let proceed!: () => void;
      const busy = new Promise<void>((resolve) => { proceed = resolve; });
      let calls = 0;
      const lateRelease = vi.fn();
      const spy = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
        calls++;
        if (calls <= 3) return Reflect.apply(connect, pool, args);
        return busy.then(() => connect()).then((client) => {
          const release = client.release.bind(client);
          client.release = (error) => { lateRelease(); release(error); };
          return client;
        });
      }) as typeof pool.connect);
      try {
        const start = performance.now();
        const receipt = await submit(P.buyer1, offers, intent);
        expect(performance.now() - start).toBeLessThan(2500);
        expect(CheckoutResult.parse(receipt.body)).toMatchObject({ clientIntentId: intent, status: 'processing', orders: [] });
        expect(receipt.status).toBe(202);
        expect(calls).toBe(4);
      } finally {
        spy.mockRestore();
        proceed();
      }
      await vi.waitFor(() => expect(lateRelease).toHaveBeenCalledOnce());
      const found = await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${intent}`);
      expect(found.body).toMatchObject({ status: 'complete', orders: [expect.objectContaining({ makerId: C.makers.a })] });
    });

    it('admits at most four makers across concurrent checkouts with headroom for other connections', async () => {
      const ids: string[] = [];
      const [offer] = await quoteFor();
      let repeatOf: string | undefined;
      for (let i = 0; i < 6; i++) {
        const intent = randomUUID();
        await withTx(sb.deps.pool, async (tx) => registerCheckout({
          tx, actor: await loadActor(tx, P.buyer1, sb.clock.now()), deps: sb.deps, now: sb.clock.now(),
        }, checkoutBody(i ? await quoteFor() : [offer], intent, undefined, { repeatOf })));
        ids.push((await sb.deps.pool.query('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', [intent])).rows[0].id);
        repeatOf = intent;
      }
      const busy = await holdStock(C.listings.brownies);
      const { admitCheckout } = await import('../src/modules/orders/checkout');
      const pool = sb.deps.pool;
      const connect = pool.connect.bind(pool);
      let acquisitions = 0;
      let peak = 0;
      const spy = vi.spyOn(pool, 'connect').mockImplementation(((...args: unknown[]) => {
        if (args.length) return Reflect.apply(connect, pool, args);
        acquisitions++;
        peak = Math.max(peak, acquisitions);
        return connect().then((client) => {
          const release = client.release.bind(client);
          client.release = (error) => { acquisitions--; release(error); };
          return client;
        }, (error: unknown) => { acquisitions--; throw error; });
      }) as typeof pool.connect);
      const pending = Promise.all(ids.map((id) => admitCheckout(sb.deps, id))).catch((error: unknown) => error);
      try {
        await untilBlockedBy(busy);
        await vi.waitFor(async () => {
          const { rows } = await sb.deps.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%stock_items%'`);
          expect(rows[0].n).toBe(4);
        }, { timeout: 5000, interval: 20 });
        expect(peak).toBe(4);
        expect((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).status).toBe(200);
      } finally {
        await busy.release();
        await pending;
        spy.mockRestore();
      }
      expect(await pending).toEqual([0, 0, 0, 0, 0, 0]);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
    });

    it('exposes a mixed charged and unadmitted result after timeout, persists it across reads, and rejects expired recovery with fresh consent', async () => {
      const clientIntentId = randomUUID();
      await register(await quoteFor([trayA, boxB()]), clientIntentId);
      const session = (await sb.deps.pool.query('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', [clientIntentId])).rows[0].id;
      const child = (await sb.deps.pool.query('SELECT id FROM checkout_children WHERE session_id = $1 AND maker_id = $2', [session, C.makers.a])).rows[0].id;
      await withTx(sb.deps.pool, (tx) => admitChild(tx, sb.deps, child));
      const order = (await sb.deps.pool.query('SELECT id FROM seller_orders WHERE session_id = $1', [session])).rows[0].id;
      await sb.deps.pool.query("UPDATE seller_orders SET status = 'confirmed', payment_status = 'succeeded' WHERE id = $1", [order]);
      await sb.deps.pool.query(`INSERT INTO payment_attempts (seller_order_id, attempt_no, operation_key, provider, provider_account,
        environment, customer_ref, payment_method_ref, amount_minor, currency, status, created_at, updated_at)
        VALUES ($1, 1, 'o4-synthetic-attempt-one', 'fake', 'sandbox', 'test', 'cus_synthetic', 'pm_fake_visa', 1000, 'USD', 'succeeded', $2, $2),
          ($1, 2, 'o4-synthetic-attempt-two', 'fake', 'sandbox', 'test', 'cus_synthetic', 'pm_fake_visa', 975, 'USD', 'succeeded', $2, $2),
          ($1, 3, 'o4-synthetic-attempt-failed', 'fake', 'sandbox', 'test', 'cus_synthetic', 'pm_fake_visa', 2120, 'USD', 'definite_failure', $2, $2),
          ($1, 4, 'o4-synthetic-attempt-foreign-currency', 'fake', 'sandbox', 'test', 'cus_synthetic', 'pm_fake_visa', 333, 'GBP', 'succeeded', $2, $2)`,
      [order, sb.clock.now()]);
      expect((await api(sb, P.founderB, 'GET', ops)).body.checkoutAttention).toEqual([]);
      sb.clock.advance(30 * 60_000);
      const attention = (await sb.deps.pool.query<{ id: string }>(
        'SELECT id FROM checkout_children WHERE session_id = $1 AND maker_id = $2', [session, C.makers.b],
      )).rows[0].id;
      const holder = await sb.deps.pool.connect();
      const stock = await holdStock(C.listings.ghorayeba);
      let childReleased = false;
      const releaseChild = async () => {
        if (childReleased) return;
        childReleased = true;
        await holder.query('ROLLBACK');
        holder.release();
      };
      let worker: Promise<number> | undefined;
      let manual: ReturnType<typeof api> | undefined;
      let paymentMethodRef: string | undefined;
      try {
        await holder.query('BEGIN');
        const { pid } = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
        await holder.query('SELECT id FROM checkout_children WHERE id = $1 FOR UPDATE', [attention]);
        worker = drain(sb);
        void worker.catch(() => undefined);
        await untilBlockedBy({ pid }, 'checkout_children');
        manual = api(sb, P.founderB, 'POST', recover(attention, 'admit'), { marketId: pilot }, { idempotencyKey: 'o4-ops-expired' });
        await vi.waitFor(async () => {
          const { rows } = await sb.deps.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%FOR UPDATE OF c%'`);
          expect(rows[0].n).toBe(2);
        }, { timeout: 5000, interval: 20 });
        await releaseChild();
        await untilBlockedBy(stock);
        expect(await attentionChild(session)).toBe(attention);
        const resumed = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${clientIntentId}`)).body;
        paymentMethodRef = resumed.paymentMethodRef;
        expect(CheckoutResult.parse(resumed)).toMatchObject({ status: 'needs_attention', pendingMakers: [],
          needsAttention: [{ makerId: C.makers.b, status: 'needs_attention', chargedMinor: 0 }],
          orders: [expect.objectContaining({ currentStatus: 'confirmed', totalMinor: 2120, chargedMinor: 1975 })] });
        const detailResponse = await getOrderAs(sb, P.buyer1, order);
        expect(detailResponse.status).toBe(200);
        const detail = Order.parse(detailResponse.body);
        expect(detail.currency).toBe('USD');
        expect(detail.payment.attempts.map(({ attemptNo, status, amountMinor }) => ({ attemptNo, status, amountMinor }))).toEqual([
          { attemptNo: 1, status: 'succeeded', amountMinor: 1000 },
          { attemptNo: 2, status: 'succeeded', amountMinor: 975 },
          { attemptNo: 3, status: 'definite_failure', amountMinor: 2120 },
        ]);
        expect(chargeStatus(detail)).toEqual({ key: 'charge.charged', amountMinor: resumed.orders[0].chargedMinor });
        const listResponse = await api(sb, P.buyer1, 'GET', '/v1/orders');
        expect(listResponse.status).toBe(200);
        const listed = (listResponse.body.orders as unknown[]).map((entry) => Order.parse(entry));
        expect(listed.map(({ id }) => id)).toEqual([order]);
        expect(chargeStatus(listed[0])).toEqual({ key: 'charge.charged', amountMinor: 1975 });
        expect((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body.intents[0]).toEqual(resumed);
        expect((await api(sb, P.founderB, 'GET', ops)).body.checkoutAttention).toContainEqual(expect.objectContaining({ childId: attention }));
        expect((await api(sb, P.support, 'GET', ops)).status).toBe(403);
        expect((await api(sb, P.founderB, 'GET', `/v1/ops/payment-review?marketId=${london}`)).status).toBe(403);
        expect((await api(sb, P.support, 'POST', recover(attention, 'admit'), { marketId: pilot })).status).toBe(403);
        expect((await api(sb, P.founderB, 'POST', recover(attention, 'admit'), { marketId: london })).status).toBe(403);
        const activeClaim = await submit(P.buyer1, await quoteFor([trayA, boxB()]));
        expect(activeClaim.body.claimedBy).toBe(clientIntentId);
      } finally {
        await releaseChild();
        await stock.release();
        await Promise.allSettled([worker, manual]);
      }
      expect((await manual)?.status).toBe(200);
      await worker;
      expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_admit'")).toBe(1);
      const resolved = (await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${clientIntentId}`)).body;
      const revisedOffer = resolved.rejected[0].offer;
      expect(resolved.rejected[0]).toMatchObject({ makerId: C.makers.b, code: 'offer_expired', offer: expect.anything() });
      expect(resolved.orders[0]).toMatchObject({ sellerOrderId: order, chargedMinor: 1975 });
      expect((await getAvailability(sb.deps.pool, C.listings.ghorayeba)).held).toBe(0);
      expect((await submit(P.buyer1, [revisedOffer], randomUUID(), undefined, paymentMethodRef, {
        revises: { clientIntentId, makerId: C.makers.b, offerDigest: revisedOffer.digest },
      })).status).toBe(201);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(2);
      expect(sb.fake.chargeCount()).toBe(0);
    });

    it('admits a seeded unexpired attention child once, and denies an OPS replay after current authority is revoked', async () => {
      const intent = randomUUID();
      await register(await quoteFor(), intent);
      const session = (await sb.deps.pool.query('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', [intent])).rows[0].id;
      await sb.deps.pool.query("UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE session_id = $1", [session, sb.clock.now()]);
      const child = await attentionChild(session);
      const route = recover(child, 'admit');
      const key = { idempotencyKey: 'o4-ops-unexpired' };
      const requests = await Promise.all([
        api(sb, P.founderB, 'POST', route, { marketId: pilot }, key),
        withTx(sb.deps.pool, (tx) => admitChild(tx, sb.deps, child)),
      ]);
      expect(requests[0].status).toBe(200);
      expect((await api(sb, P.founderB, 'POST', route, { marketId: pilot }, key)).headers['idempotent-replayed']).toBe('true');
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(1);
      expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_admit'")).toBe(1);
      await sb.deps.pool.query(`UPDATE role_grants SET revoked_at = $3, revoked_by = $2, revoke_reason = 'Synthetic test'
        WHERE person_id = $1 AND role = 'OPS'`, [P.founderB, P.founderA, sb.clock.now()]);
      expect((await api(sb, P.founderB, 'POST', route, { marketId: pilot }, key)).status).toBe(403);
    });

    it('requires a reason for a scoped OPS rejection and records the disposition only once', async () => {
      const intent = randomUUID();
      await register(await quoteFor(), intent);
      const session = (await sb.deps.pool.query('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', [intent])).rows[0].id;
      sb.clock.advance(30 * 60_000);
      await drain(sb);
      const child = await attentionChild(session);
      const route = recover(child, 'reject');
      expect((await api(sb, P.founderB, 'POST', route, { marketId: pilot, reason: ' ' })).status).toBe(422);
      const key = { idempotencyKey: 'o4-ops-reject' };
      const rejection = { marketId: pilot, reason: 'Synthetic rejection' };
      const results = await Promise.all([
        api(sb, P.founderB, 'POST', route, rejection, key), api(sb, P.founderB, 'POST', route, rejection, key),
      ]);
      expect(results.map((res) => res.status)).toEqual([200, 200]);
      expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_reject'")).toBe(1);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(0);
    });

    it('rechecks current OPS grants after an actual stock lock wait before making any admission', async () => {
      const intent = randomUUID();
      await register(await quoteFor(), intent);
      const session = (await sb.deps.pool.query('SELECT id FROM checkout_sessions WHERE client_intent_id = $1', [intent])).rows[0].id;
      await sb.deps.pool.query("UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE session_id = $1", [session, sb.clock.now()]);
      const child = await attentionChild(session);
      const busy = await holdStock(C.listings.brownies);
      const pending = api(sb, P.founderB, 'POST', recover(child, 'admit'), { marketId: pilot });
      try {
        await untilBlockedBy(busy);
        await sb.deps.pool.query(`UPDATE role_grants SET revoked_at = $3, revoked_by = $2, revoke_reason = 'Synthetic revocation during wait'
          WHERE person_id = $1 AND role = 'OPS'`, [P.founderB, P.founderA, sb.clock.now()]);
      } finally {
        await busy.release();
      }
      expect((await pending).status).toBe(403);
      expect(await attentionChild(session)).toBe(child);
      expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(0);
      expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_admit'")).toBe(0);
    });

    it.each(['final ready attempt', 'repeated leases expired at the attempt limit'] as const)(
      'keeps a durable attention continuation when a child lock spans the %s',
      async (mode) => {
        const intent = randomUUID();
        const { body } = await register(await quoteFor(), intent);
        const { sessionId } = body.receipt;
        const childId = body.childIds[0];
        sb.clock.advance(30 * 60_000);
        await sb.deps.pool.query("UPDATE jobs SET attempts = max_attempts - 1 WHERE operation_key = $1", [`checkout.admit:${sessionId}`]);
        if (mode === 'repeated leases expired at the attempt limit') {
          const [first] = await claimJobs(sb.deps.pool, { now: sb.clock.now(), leaseMs: 100 });
          expect(first.attempts).toBe(first.maxAttempts);
          sb.clock.advance(100);
          const [second] = await claimJobs(sb.deps.pool, { now: sb.clock.now(), leaseMs: 100 });
          expect(second.id).toBe(first.id);
          expect(second.leaseToken).not.toBe(first.leaseToken);
          expect(second.attempts).toBe(second.maxAttempts + 1);
          sb.clock.advance(100);
        }
        const holder = await sb.deps.pool.connect();
        let processing: Promise<number> | undefined;
        try {
          await holder.query('BEGIN');
          await holder.query('SELECT id FROM checkout_children WHERE id = $1 FOR UPDATE', [childId]);
          const { pid } = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
          processing = drain(sb);
          await untilBlockedBy({ pid }, 'checkout_children');
          const armed = await sb.deps.pool.query(`SELECT operation_key FROM jobs
            WHERE kind = 'checkout.admit' AND payload->>'sessionId' = $1 AND status = 'ready'`, [sessionId]);
          expect(armed.rows).toHaveLength(1);
          await processing;
          expect((await sb.deps.pool.query('SELECT status FROM checkout_children WHERE id = $1', [childId])).rows[0].status).toBe('pending');
          expect((await api(sb, P.founderB, 'GET', ops)).body.checkoutAttention).toEqual([]);
        } finally {
          await holder.query('ROLLBACK');
          holder.release();
        }
        const { rows } = await sb.deps.pool.query<{ due: Date }>(`SELECT due_at AS due FROM jobs
          WHERE kind = 'checkout.admit' AND payload->>'sessionId' = $1 AND status = 'ready' ORDER BY due_at`, [sessionId]);
        expect(rows).toHaveLength(1);
        expect(rows[0].due.getTime() - sb.clock.now().getTime()).toBeGreaterThanOrEqual(30_000);
        sb.clock.set(rows[0].due.toISOString());
        await drain(sb);
        expect(await attentionChild(sessionId)).toBe(childId);
        expect((await api(sb, P.founderB, 'GET', ops)).body.checkoutAttention).toHaveLength(1);
        expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.needs_attention'")).toBe(1);
        expect(await count('SELECT count(*)::int AS n FROM seller_orders')).toBe(0);
      },
    );

    it('bounds the first OPS child lock, rolls back, frees the permits and retries successfully', async () => {
      const { body } = await register(await quoteFor());
      const childId = body.childIds[0];
      const route = recover(childId, 'admit');
      await sb.deps.pool.query("UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE id = $1",
        [childId, sb.clock.now()]);
      const holder = await sb.deps.pool.connect();
      const outcomes: number[] = [];
      let pending: Promise<unknown[]> | undefined;
      const runOps = (index: number) => api(sb, P.founderB, 'POST', route, { marketId: pilot },
        { idempotencyKey: `o4-first-wait-${index}` });
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT id FROM checkout_children WHERE id = $1 FOR UPDATE', [childId]);
        const { pid } = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0];
        const started = performance.now();
        pending = Promise.allSettled(Array.from({ length: 4 }, (_, i) => runOps(i).then((res) => {
          outcomes.push(res.status);
          return res;
        })));
        await untilBlockedBy({ pid }, 'checkout_children');
        await vi.waitFor(() => expect(outcomes).toEqual([503, 503, 503, 503]), { timeout: 12_500, interval: 25 });
        expect(performance.now() - started).toBeGreaterThanOrEqual(10_000);
        expect(await attentionChild(body.receipt.sessionId)).toBe(childId);
        expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_admit'")).toBe(0);
        const separate = await submit(P.buyer1, await quoteFor([boxB()]));
        expect(separate.status).toBe(201);
      } finally {
        await holder.query('ROLLBACK');
        holder.release();
        await pending;
      }
      expect((await runOps(0)).status).toBe(200);
      expect(await count("SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkout.ops_admit'")).toBe(1);
    });

    it('finds a 200-line purchase by its 64-hex digest without consulting history pages', async () => {
      const sellers: PreviewInput['sellers'] = [];
      await withTx(sb.deps.pool, async (tx) => {
        for (let i = 0; i < 10; i++) {
          const personId = randomUUID();
          const makerId = randomUUID();
          await tx.query("INSERT INTO persons (id, email, display_name) VALUES ($1, $2, 'Synthetic stock maker')", [personId, `o4-200-${i}@example.test`]);
          await tx.query(`INSERT INTO makers (id, person_id, market_id, public_name, locality, status, provider_status, created_at)
            VALUES ($1, $2, $3, 'Synthetic maker', 'Perry Hall, MD', 'active', 'enabled', $4)`, [makerId, personId, pilot, sb.clock.now()]);
          const lines = [];
          for (let j = 0; j < 20; j++) {
            const listingId = randomUUID();
            const listingVersionId = randomUUID();
            await tx.query(`INSERT INTO listings (id, maker_id, market_id, status, current_version, published_version, created_at)
              VALUES ($1, $2, $3, 'active', 1, 1, $4)`, [listingId, makerId, pilot, sb.clock.now()]);
            await tx.query(`INSERT INTO listing_versions (id, listing_id, version, title, description, price_minor, currency,
              portion, ingredients, allergens_declared, cross_contact, allergen_info_complete, storage, created_by, created_at)
              VALUES ($1, $2, 1, 'Synthetic box', 'Synthetic description', 100, 'USD', '1 unit', '{flour}', '{wheat}',
                '{}', true, 'Synthetic storage', $3, $4)`, [listingVersionId, listingId, personId, sb.clock.now()]);
            await tx.query('INSERT INTO stock_items (listing_id, maker_id, on_hand, updated_at) VALUES ($1, $2, 1, $3)',
              [listingId, makerId, sb.clock.now()]);
            lines.push({ listingVersionId, quantity: 1 });
          }
          sellers.push({ makerId, lines });
        }
      });
      const offers = await quoteFor(sellers);
      const intent = randomUUID();
      await register(offers, intent);
      const digest = basketDigest(sellers);
      expect(digest).toMatch(/^[a-f0-9]{64}$/);
      const result = await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/recent?digest=${digest}`);
      expect(result.status).toBe(200);
      expect(result.body.matches).toEqual([expect.objectContaining({ clientIntentId: intent, status: 'processing',
        pendingMakers: expect.arrayContaining(sellers.map(({ makerId }) => makerId)) })]);
      expect((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents/recent?digest=1234')).status).toBe(422);
    });
  });

});

describe('checkout validation', () => {
  it('treats PostgreSQL statement cancellation and lock timeout as retryable admission pressure', () => {
    expect(isAdmissionBusy({ code: '55P03' })).toBe(true);
    expect(isAdmissionBusy({ code: '57014' })).toBe(true);
    expect(isAdmissionBusy({ code: '23505' })).toBe(false);
  });

  it('bounds retry backoff without extending the recovery deadline', () => {
    const now = new Date('2026-12-07T15:00:00Z');
    const giveUp = new Date('2026-12-07T15:30:00Z');
    expect(admissionRetryDelay(1, now, giveUp)).toBe(30_000);
    expect(admissionRetryDelay(2, now, giveUp)).toBe(60_000);
    expect(admissionRetryDelay(10, now, giveUp)).toBe(300_000);
    expect(admissionRetryDelay(10, new Date('2026-12-07T15:29:45Z'), giveUp)).toBe(15_000);
  });

  it('keeps a bounded recovery delay after the deadline instead of a near-zero retry loop', () => {
    const giveUp = new Date('2026-12-07T15:30:00Z');
    expect(admissionRetryDelay(1, giveUp, giveUp)).toBe(30_000);
    expect(admissionRetryDelay(64, giveUp, giveUp)).toBe(300_000);
  });

  it('returns a late acquisition to the pool when its wait times out', async () => {
    vi.useFakeTimers();
    try {
      let connect!: (tx: Tx) => void;
      const release = vi.fn();
      const pool = { connect: () => new Promise<Tx>((resolve) => { connect = resolve; }) } as Pool;
      const waiting = connectWithin(pool, 100);
      await vi.advanceTimersByTimeAsync(100);
      expect(await waiting).toBeNull();
      connect({ release } as unknown as Tx);
      await Promise.resolve();
      expect(release).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
