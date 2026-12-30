import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { ensureFirstAttempt } from '../../src/modules/handoff/handoff';
import type { MediaFacts, ProofDeps } from '../../src/modules/handoff/proof';
import { settleAdmissions } from '../../src/modules/orders/checkout';
import { lockOrder } from '../../src/modules/orders/repo';
import { timeIsFinal, windowIsFinal } from '../../src/modules/orders/reschedule';
import { accept, api, drain, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-12B · Support cancels for a maker who cannot deliver. Synthetic people and food, fake payments.

const P = SANDBOX_IDS.people;
const MARKET = SANDBOX_IDS.markets.pilot;
const LONDON = SANDBOX_IDS.markets.london;
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** Support's own words. They may be read in the staff timeline and nowhere else. */
const WORDS = 'The maker phoned at 14:10, oven broken, marker-7Q';
type Row = Record<string, any>;
type Reply = { status: number; body: any };
interface Place { id: string; startsAt: string; endsAt: string }

describe('P03-12B support cancels for the maker', () => {
  let sb: Sandbox;
  let db: Pool;
  let cake: string;

  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string): Promise<Reply> =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {});
  async function expectStatus(result: Promise<Reply>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  async function refused(result: Promise<Reply>, status: number, code: string) {
    const body = await expectStatus(result, status);
    expect(body.error.code, JSON.stringify(body)).toBe(code);
    return body.error;
  }
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const versionOf = async (id: string) => (await rows('SELECT version FROM seller_orders WHERE id = $1', id))[0].version as number;
  const url = (orderId: string) => `/v1/ops/orders/${orderId}/cancel-for-maker`;
  const cancelFor = async (orderId: string, body: Row = {}, person: string = P.support, key?: string) =>
    call(person, 'POST', url(orderId), { expectedVersion: await versionOf(orderId), reason: WORDS, ...body }, key);
  const makerCancel = async (orderId: string) => call(P.makerA, 'POST', `/v1/orders/${orderId}/maker-cancel`, { expectedVersion: await versionOf(orderId), reason: 'Oven broken', disposition: 'waste' });
  const preview = (orderId: string, person: string = P.support) => call(person, 'GET', url(orderId));
  const list = (person: string = P.support, marketId: string = MARKET) => call(person, 'GET', `/v1/ops/maker-cancellations?marketId=${marketId}`);
  const listed = async (orderId: string) => ((await expectStatus(list(), 200)).orders as Row[]).find((order) => order.sellerOrderId === orderId);
  const view = (orderId: string, person: string) => expectStatus(call(person, 'GET', `/v1/orders/${orderId}`), 200);
  const decisions = (id: string) => rows('SELECT id, trigger_kind, actor_id, refund_total_minor FROM cancel_decisions WHERE seller_order_id = $1', id);
  const returned = async (id: string) => (await rows('SELECT coalesce(sum(amount_minor), 0)::int AS sum FROM refund_reservations WHERE seller_order_id = $1 AND settled_at IS NOT NULL', id))[0].sum as number;
  async function canceled(result: Promise<Reply>) {
    const body = await expectStatus(result, 200);
    expect(body.status).toBe('canceled');
    await drain(sb);
    return body;
  }
  /** What a refused cancellation must leave exactly as it was. */
  async function kept(orderId: string) {
    const out: Row = {};
    for (const table of ['seller_orders', 'journals', 'payables', 'maker_adjustments', 'refund_reservations', 'reservations', 'stock_movements', 'slot_holds', 'handoff_attempts', 'handoff_review_requests', 'cancel_decisions', 'fulfillment_decisions']) {
      out[table] = await rows(`SELECT * FROM ${table} x WHERE ${table === 'seller_orders' ? 'id' : 'seller_order_id'} = $1 ORDER BY to_jsonb(x)::text`, orderId);
    }
    out.notices = await rows(`SELECT id FROM notifications WHERE payload->>'orderId' = $1 ORDER BY id`, orderId);
    out.audit = await rows('SELECT id FROM audit_events WHERE subject_id = $1 ORDER BY id', orderId);
    return out;
  }
  async function changesNothing(orderId: string, act: () => Promise<unknown>) {
    const before = await kept(orderId);
    await act();
    expect(await kept(orderId)).toEqual(before);
  }

  // ---- people ----
  async function person(...grants: [role: string, marketId: string | null][]) {
    const id = randomUUID();
    await db.query(`INSERT INTO persons (id, display_name, email, preferred_language) VALUES ($1, 'Staff (synthetic)', $2, 'en')`, [id, `${id}@example.test`]);
    for (const [role, marketId] of grants) await grant(id, role, marketId);
    return id;
  }
  const grant = (id: string, role: string, marketId: string | null) => db.query('INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4)', [id, role, marketId, sb.clock.now()]);
  const revoke = (id: string) => db.query('UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = \'Synthetic\' WHERE person_id = $1 AND revoked_at IS NULL', [id, sb.clock.now(), P.founderA]);

  // ---- orders ----
  let day = Date.parse('2027-02-01T00:00:00Z');
  async function newPlace(): Promise<Place> {
    day = Math.max(day, Math.floor(sb.clock.now().getTime() / DAY) * DAY + 3 * DAY);
    do day += DAY; while ([0, 6].includes(new Date(day).getUTCDay()));
    return (await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${new Date(day).toISOString().slice(0, 10)}`), 200)).slots[0];
  }
  const DELIVERY = { fulfillment: { method: 'delivery', address: { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' } } };
  async function submitted(seller: Row, buyer: string = P.buyer1) {
    sb.clock.advance(31 * MIN); // past the duplicate-basket window
    const offer = await expectStatus(call(buyer, 'POST', '/v1/checkout/preview', { marketId: MARKET, sellers: [{ makerId: C.makers.a, ...seller }] }), 200);
    return (await expectStatus(call(buyer, 'POST', '/v1/checkouts', { marketId: MARKET, clientIntentId: randomUUID(), basketDigest: basketDigest(offer.offers),
      offers: offer.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })) }), 201)).orders[0].sellerOrderId as string;
  }
  async function confirmed(seller: Row) {
    const orderId = await submitted(seller);
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
    expect(await rows('SELECT status, payment_status FROM seller_orders WHERE id = $1', orderId)).toEqual([{ status: 'confirmed', payment_status: 'succeeded' }]);
    return orderId;
  }
  const BOX = { lines: [] as Row[] };
  const readyPickup = () => confirmed(BOX);
  const readyDelivery = () => confirmed({ ...BOX, ...DELIVERY });
  const dated = async (over: Row = {}) => confirmed({ kind: 'preorder', slotId: (await newPlace()).id, lines: [{ listingVersionId: cake, optionKey: 'cake', quantity: 1 }], ...over });
  async function answered(orderId: string, decision: 'accept' | 'reject') {
    const to = await newPlace();
    const { proposalId } = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: to.startsAt, end: to.endsAt }), 201);
    await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: await versionOf(orderId), decision }), 200);
    sb.clock.advance(MIN);
  }
  /** A time was accepted and a later one refused: the maker cannot cancel alone. */
  async function finalTime(over: Row = {}) {
    const orderId = await dated(over);
    await answered(orderId, 'accept');
    await answered(orderId, 'reject');
    return orderId;
  }
  const depart = async (orderId: string) => expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/start-delivery`, { expectedVersion: await versionOf(orderId) }), 200);
  const confirmHandoff = (orderId: string, who: string) => call(who, 'POST', `/v1/orders/${orderId}/handoffs/confirm`, {});
  const askReview = (orderId: string, who: string) => call(who, 'POST', `/v1/orders/${orderId}/handoffs/review-request`, { reason: 'Nobody is here' });
  const completeReview = (orderId: string, who: string = P.founderB) => call(who, 'POST', `/v1/ops/orders/${orderId}/handoffs/complete-review`, { evidenceNote: 'Synthetic evidence' });
  /** The maker sends a photo for a review. TEST FAKE for the private media store, which the product does not have yet. */
  const uploads = new Map<string, MediaFacts>();
  async function sendPhoto(orderId: string) {
    const mediaId = randomUUID();
    uploads.set(mediaId, { ref: `private/synthetic/${mediaId}`, ownerId: P.makerA, orderId, state: 'ready', uploadedAt: sb.clock.now(), byteLength: 8 });
    await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/photo`, { expectedVersion: await versionOf(orderId), mediaId, location: { latitude: 39.302155, longitude: -76.441733, accuracyMeters: 12.5 } }), 200);
  }
  async function handOver(orderId: string) {
    const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
    return call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code });
  }

  /** SYNTHETIC: the bank disputes a payment of an open order. The product cannot record this yet (see P03-12.md). */
  async function disputed(orderId: string, paymentId: string) {
    const event = { id: randomUUID(), actor: P.founderA, kind: 'dispute', disputeRef: randomUUID() };
    await withTx(db, async (tx) => {
      await tx.query("SET LOCAL session_replication_role = 'replica'");
      await tx.query(`INSERT INTO payout_recovery_events (event_id, payment_attempt_id, seller_order_id, currency, actor_id, recorded_at, event, proof) VALUES ($1, $2, $3, 'USD', $4, $5, $6, '{}')`,
        [event.id, paymentId, orderId, P.founderA, sb.clock.now(), JSON.stringify(event)]);
    });
  }

  // ---- races ----
  const blocked = (n: number) => vi.waitFor(async () => {
    const [{ waiting }] = await rows(`SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    expect(waiting).toBe(n);
  }, { timeout: 8000, interval: 10 });
  /** Starts the requests one after the other, all waiting behind the order this test holds. `meanwhile` runs before it lets go. */
  async function behind(orderId: string, requests: (() => Promise<Reply>)[], meanwhile?: () => Promise<unknown>): Promise<Reply[]> {
    const holder = await db.connect();
    const running: Promise<Reply>[] = [];
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [orderId]);
      for (const request of requests) {
        const started = request();
        void started.catch(() => undefined);
        running.push(started);
        await blocked(running.length);
      }
      await meanwhile?.();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    const results = await Promise.all(running);
    await settleAdmissions();
    await drain(sb);
    return results;
  }
  const seen = (replies: Reply[]) => replies.map(({ status, body }) => (status < 300 ? status : `${status} ${body.error.code}`));

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' }));
    db = sb.deps.pool;
    (sb.deps as ProofDeps).proofMedia = { inspect: async (id) => uploads.get(id) ?? null, read: async () => null };
    BOX.lines = [{ listingVersionId: C.versions.maamoul, quantity: 1 }];
    await setupPayment(sb, P.buyer1);
    await setupPayment(sb, P.support);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 100, reason: 'Synthetic batch for this suite' }), 200);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((d) => [d, [{ start: '09:00', end: '13:00', limitUnits: 4 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { expectedVersion: 0, zone: 'America/New_York', weeklyHours: hours, leadMinutes: 120, cutoffRule: { daysBefore: 1, localTime: '20:00' } }), 200);
    const { version } = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: version, options: [{ optionKey: 'cake', label: 'Cake (synthetic)', priceMinor: 2000, ingredients: ['flour'],
      allergensDeclared: ['egg'], crossContact: [], allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 1 }] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in quotes.test.ts; not founder policy.
    await db.query(`INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
        max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at) VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [MARKET, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', { enabled: true, listingIds: [C.listings.brownies, C.listings.maamoul], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45 }), 200);
  }, 240_000);
  afterAll(async () => { await sb?.app.close(); });
  beforeEach(() => { sb.clock.advance(MIN); });

  describe('a second delivery', () => {
    /** The first delivery failed with a photo, and the second one is under way. Part B of ticket 14 will do this. */
    async function secondDelivery() {
      const orderId = await readyDelivery();
      await depart(orderId);
      await sendPhoto(orderId);
      await db.query("UPDATE handoff_attempts SET result = 'failed', resolved_at = $2, updated_at = $2 WHERE seller_order_id = $1", [orderId, sb.clock.now()]);
      sb.clock.advance(MIN);
      await db.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, created_at, updated_at)
        SELECT id, maker_id, market_id, 2, $2, $2 FROM seller_orders WHERE id = $1`, [orderId, sb.clock.now()]);
      return orderId;
    }

    it('shows support no photo while only the first delivery has one', async () => {
      const orderId = await secondDelivery();
      expect(await expectStatus(preview(orderId), 200)).toMatchObject({ allowed: true, photos: 0 });
      expect(await listed(orderId)).toMatchObject({ photos: 0 });
      await sendPhoto(orderId);
      expect(await expectStatus(preview(orderId), 200)).toMatchObject({ photos: 1 });
    });

    it.each(['the customer', 'the maker', 'support'])('is closed when %s cancels', async (who) => {
      const orderId = await secondDelivery();
      await db.query('UPDATE handoff_review_requests SET resolved_at = $2, resolved_by = $3 WHERE seller_order_id = $1', [orderId, sb.clock.now(), P.support]);
      await canceled(who === 'support' ? cancelFor(orderId) : who === 'the maker' ? makerCancel(orderId)
        : call(P.buyer1, 'POST', `/v1/orders/${orderId}/cancel`, { expectedVersion: await versionOf(orderId) }));
      const [order] = await rows('SELECT terminal_at FROM seller_orders WHERE id = $1', orderId);
      expect(await rows('SELECT sequence, result, reason, resolved_at FROM handoff_attempts WHERE seller_order_id = $1 ORDER BY sequence', orderId)).toEqual([
        { sequence: 1, result: 'failed', reason: null, resolved_at: expect.any(Date) },
        { sequence: 2, result: 'failed', reason: 'order_canceled', resolved_at: order.terminal_at },
      ]);
    });
  });

  describe('when', () => {
    const CASES: [string, () => Promise<string>, paid: number][] = [
      ['a ready pickup', readyPickup, 1908],
      ['a ready delivery that has left', async () => { const id = await readyDelivery(); await depart(id); return id; }, 2358],
      ['a ready pickup that the maker says was handed over', async () => { const id = await readyPickup(); await expectStatus(confirmHandoff(id, P.makerA), 200); return id; }, 1908],
      ['a ready pickup whose customer asked for help', async () => { const id = await readyPickup(); await expectStatus(askReview(id, P.buyer1), 200); return id; }, 1908],
      ['an order for a time that the maker could cancel alone', dated, 2120],
      ['an order whose time is final', finalTime, 2120],
      ['a delivery that has left and whose time is final', async () => { const id = await finalTime(DELIVERY); await depart(id); return id; }, 2570],
    ];
    it.each(CASES)('%s: everything goes back, as if the maker had cancelled', async (_name, make, paid) => {
      const [orderId, other] = [await make(), await make()];
      await withTx(db, async (tx) => ensureFirstAttempt(tx, await lockOrder(tx, orderId), { actorId: null, now: sb.clock.now() }));
      expect(await expectStatus(preview(orderId), 200)).toMatchObject({ version: await versionOf(orderId), allowed: true, blockedBy: null, refundDueMinor: paid });
      expect(await canceled(cancelFor(orderId))).toEqual({ orderId, status: 'canceled', version: await versionOf(orderId), refundDueMinor: paid, currency: 'USD' });
      expect(await returned(orderId)).toBe(paid);
      expect(await decisions(orderId)).toMatchObject([{ trigger_kind: 'support_for_maker', actor_id: P.support, refund_total_minor: paid }]);
      expect(await rows('SELECT result, reason FROM handoff_attempts WHERE seller_order_id = $1', orderId)).toEqual([{ result: 'failed', reason: 'order_canceled' }]);
      expect(await rows('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1 AND resolved_at IS NULL', orderId)).toEqual([]);
      expect(await rows(`SELECT 1 FROM slot_holds WHERE seller_order_id = $1 AND state <> 'released'`, orderId)).toEqual([]);
      // The books are those of the maker's own cancellation. Where the time is final only support can do it, so there is nothing to compare.
      if (_name.includes('final')) return;
      await canceled(makerCancel(other));
      const books = (id: string) => rows(`SELECT j.kind, p.account, p.amount_minor FROM postings p JOIN journals j ON j.id = p.journal_id WHERE j.seller_order_id = $1 ORDER BY 1, 2, 3`, id);
      expect(await books(orderId)).toEqual(await books(other));
      const adjustments = (id: string) => rows('SELECT reason, amount_minor FROM maker_adjustments WHERE seller_order_id = $1 ORDER BY 1, 2', id);
      expect(await adjustments(orderId)).toEqual(await adjustments(other));
    });

    it('never puts the food of a ready order back on sale, and says who recorded it', async () => {
      const onHand = async () => (await rows('SELECT on_hand FROM stock_items WHERE listing_id = $1', C.listings.maamoul))[0].on_hand;
      const orderId = await readyPickup();
      const before = await onHand();
      await canceled(cancelFor(orderId));
      expect(await rows(`SELECT kind, quantity, actor_id, reason FROM stock_movements WHERE seller_order_id = $1 AND kind <> 'sale_commit'`, orderId))
        .toEqual([{ kind: 'waste', quantity: 1, actor_id: P.support, reason: 'support_canceled_for_maker' }]);
      expect(await onHand()).toBe(before);
    });

    it('a delivery that the maker says was handed over and sent photos of: support sees how many, and can still cancel, once', async () => {
      const orderId = await readyDelivery();
      await depart(orderId);
      expect(await expectStatus(preview(orderId), 200)).toMatchObject({ allowed: true, photos: 0 });
      await expectStatus(confirmHandoff(orderId, P.makerA), 200);
      for (let i = 0; i < 2; i += 1) await sendPhoto(orderId);
      const [shown, row] = [await expectStatus(preview(orderId), 200), await listed(orderId)];
      expect(shown).toMatchObject({ allowed: true, blockedBy: null, refundDueMinor: 2358, confirmedBy: ['maker'], photos: 2 });
      expect(row).toMatchObject({ why: ['handoff_review'], photos: 2 });
      expect((await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${MARKET}`), 200)).handoffReviews).toContainEqual(expect.objectContaining({ sellerOrderId: orderId, photos: 2 }));

      const version = await versionOf(orderId);
      await canceled(cancelFor(orderId));
      await refused(cancelFor(orderId, { expectedVersion: version }), 409, 'support_cancel_not_available');
      await drain(sb);
      expect(await returned(orderId)).toBe(2358);
      expect(await rows('SELECT amount_minor FROM refund_reservations WHERE seller_order_id = $1', orderId)).toEqual([{ amount_minor: 2358 }]);
      const audit = await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_for_maker'`, orderId);
      expect(audit).toMatchObject([{ after: { handoffConfirmedBy: ['maker'], photos: 2 } }]);
      // A number only: nothing that names a photo or says where it was taken.
      const proofs = await rows('SELECT id, media_id, media_ref FROM handoff_proofs WHERE seller_order_id = $1', orderId);
      expect(proofs).toHaveLength(2);
      const told = JSON.stringify([shown, row, audit]);
      for (const secret of [...proofs.flatMap((proof) => Object.values(proof)), '39.302155', '76.441733']) expect(told).not.toContain(secret);
    });

    it('not once the customer has confirmed the receipt, also when a review is open', async () => {
      for (const reviewed of [false, true]) {
        const orderId = await readyPickup();
        if (reviewed) await expectStatus(askReview(orderId, P.makerA), 200);
        await expectStatus(confirmHandoff(orderId, P.buyer1), 200);
        await changesNothing(orderId, async () => {
          expect(await refused(cancelFor(orderId), 409, 'support_cancel_not_available')).toMatchObject({ reason: 'customer_confirmed_receipt' });
          expect(await expectStatus(preview(orderId), 200)).toMatchObject({ allowed: false, blockedBy: 'customer_confirmed_receipt', refundDueMinor: null, confirmedBy: ['customer'] });
        });
      }
    });

    it('not while the bank disputes a payment', async () => {
      const orderId = await readyPickup();
      const [payment] = await rows('SELECT id FROM payment_attempts WHERE seller_order_id = $1', orderId);
      await disputed(orderId, payment.id);
      await changesNothing(orderId, async () => {
        expect(await refused(cancelFor(orderId), 409, 'support_cancel_not_available')).toMatchObject({ reason: 'payment_disputed' });
        expect(await expectStatus(preview(orderId), 200)).toMatchObject({ allowed: false, blockedBy: 'payment_disputed' });
      });
    });

    it('not for a completed order, which goes to a case, and not before it is paid or after it is cancelled', async () => {
      const completed = await readyPickup();
      await expectStatus(handOver(completed), 200);
      const twice = await readyPickup();
      await canceled(cancelFor(twice));
      const early = await submitted(BOX); // last: it expires when the clock moves on
      for (const [orderId, status, rest] of [[completed, 'completed', { supportAction: 'open_case' }], [early, 'held', {}], [twice, 'canceled', {}]] as const) {
        await changesNothing(orderId, async () => {
          const error = await refused(cancelFor(orderId), 409, 'support_cancel_not_available');
          expect(error).toMatchObject({ reason: 'order_not_open', status, ...rest });
          expect('supportAction' in error).toBe(status === 'completed');
          expect(await expectStatus(preview(orderId), 200)).toMatchObject({ allowed: false, blockedBy: 'order_not_open', status, refundDueMinor: null });
        });
      }
    });

    it('only with the version that support has seen, a reason, and nothing else', async () => {
      const orderId = await readyPickup();
      await changesNothing(orderId, async () => {
        await refused(cancelFor(orderId, { expectedVersion: 99 }), 409, 'stale_version');
        for (const body of [{ reason: 'no' }, { reason: '  \n ' }, { reason: 'x'.repeat(501) }, { reason: 'nul\0byte' }, { reason: undefined }, { expectedVersion: undefined }, { disposition: 'return_to_stock' }, { refundMinor: 1 }, { responsibility: 'customer' }]) {
          expect((await cancelFor(orderId, body)).status, JSON.stringify(body)).toBe(422);
        }
      });
    });
  });

  describe('who', () => {
    it.each([['OPS', MARKET], ['SUP', MARKET], ['LEAD', MARKET], ['SUP', null]] as const)('%s in %s can', async (role, marketId) => {
      const staff = await person([role, marketId]);
      const orderId = await readyPickup();
      expect(await expectStatus(preview(orderId, staff), 200)).toMatchObject({ allowed: true });
      expect((await list(staff)).status).toBe(200);
      await canceled(cancelFor(orderId, {}, staff));
      expect(await decisions(orderId)).toMatchObject([{ actor_id: staff }]);
      expect(await rows(`SELECT actor_id, after->>'role' AS role FROM audit_events WHERE subject_id = $1 AND action = 'order.canceled_for_maker'`, orderId)).toEqual([{ actor_id: staff, role }]);
    });

    it('nobody else can, whether they hold another role, another market or an ended role', async () => {
      const orderId = await readyPickup();
      const ended = await person(['SUP', MARKET]);
      await revoke(ended);
      const others = [P.buyer2, P.makerB, ended, await person(['SUP', LONDON]), await person(['FIN', null], ['OWN', null], ['COMP', null])];
      await changesNothing(orderId, async () => {
        for (const who of others) {
          await refused(cancelFor(orderId, {}, who), 403, 'missing_grant');
          await refused(preview(orderId, who), 403, 'missing_grant');
          await refused(list(who), 403, 'missing_grant');
        }
        expect((await call(null, 'POST', url(orderId), { expectedVersion: 1, reason: WORDS })).status).toBe(401);
      });
    });

    it('never the maker or the customer of the order, whatever role they also hold', async () => {
      const maker = await readyPickup();
      sb.clock.advance(31 * MIN);
      // A support person who bought the food themself.
      const own = await submitted(BOX, P.support);
      await releaseToMaker(sb);
      expect((await accept(sb, P.makerA, own)).status).toBe(202);
      await drain(sb);
      await grant(P.makerA, 'SUP', MARKET);
      try {
        for (const [orderId, who] of [[maker, P.makerA], [own, P.support]] as const) {
          await changesNothing(orderId, async () => {
            await refused(cancelFor(orderId, {}, who), 403, 'support_is_party');
            await refused(preview(orderId, who), 403, 'support_is_party');
          });
        }
      } finally { await revoke(P.makerA); }
    });

    it('not with a role that ends while the request waits', async () => {
      const staff = await person(['SUP', MARKET]);
      const orderId = await readyPickup();
      await changesNothing(orderId, async () => {
        expect(seen(await behind(orderId, [() => cancelFor(orderId, {}, staff)], () => revoke(staff)))).toEqual(['403 missing_grant']);
      });
    });

    it('gives the same answer to a repeated request, once, and none after the role has ended', async () => {
      const staff = await person(['SUP', MARKET]);
      const orderId = await readyPickup();
      const [body, key] = [{ expectedVersion: await versionOf(orderId) }, randomUUID()];
      const first = await canceled(cancelFor(orderId, body, staff, key));
      await changesNothing(orderId, async () => {
        expect(await expectStatus(cancelFor(orderId, body, staff, key), 200)).toEqual(first);
        expect((await cancelFor(orderId, { ...body, reason: 'Another reason' }, staff, key)).status).toBe(409);
        await refused(cancelFor(orderId, body, staff), 409, 'support_cancel_not_available');
        await refused(cancelFor(orderId, body), 409, 'support_cancel_not_available');
        await revoke(staff);
        await refused(cancelFor(orderId, body, staff, key), 403, 'missing_grant');
      });
    });
  });

  describe('at the same moment as', () => {
    const NOT_AVAILABLE = '409 support_cancel_not_available';
    const review = async () => { const id = await readyPickup(); await expectStatus(askReview(id, P.buyer1), 200); return id; };
    it.each<[string, () => Promise<string>, (id: string, version: number) => Promise<Reply>, string, first: string, ending: string]>([
      ['the maker\'s cancellation', readyPickup, (id, expectedVersion) => call(P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion, reason: 'Oven broken', disposition: 'waste' }), NOT_AVAILABLE, '409', 'canceled'],
      ['the customer\'s cancellation', readyDelivery, (id, expectedVersion) => call(P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion }), NOT_AVAILABLE, '200', 'canceled'],
      ['another support person', readyPickup, (id, expectedVersion) => cancelFor(id, { expectedVersion }, P.founderB), NOT_AVAILABLE, '409', 'canceled'],
      ['the customer\'s confirmation of the receipt', readyPickup, (id) => confirmHandoff(id, P.buyer1), NOT_AVAILABLE, '409', 'confirmed'],
      ['the completion of the review', review, (id) => completeReview(id), NOT_AVAILABLE, '409', 'completed'],
    ])('%s: the first one decides', async (_name, make, act, supportAfter, otherAfter, ending) => {
      for (const supportFirst of [true, false]) {
        const orderId = await make();
        const version = await versionOf(orderId);
        const [support, other] = [() => cancelFor(orderId, { expectedVersion: version }), () => act(orderId, version)];
        const answers = seen(await behind(orderId, supportFirst ? [support, other] : [other, support])).map(String);
        expect(answers[0]).toBe('200');
        if (supportFirst) expect(answers[1]).toMatch(new RegExp(`^${otherAfter}`));
        else expect(answers[1]).toBe(supportAfter);
        expect((await rows('SELECT status FROM seller_orders WHERE id = $1', orderId))[0].status).toBe(supportFirst ? 'canceled' : ending);
        expect(await decisions(orderId)).toHaveLength(supportFirst || ending === 'canceled' ? 1 : 0);
        if (supportFirst) expect(await decisions(orderId)).toMatchObject([{ trigger_kind: 'support_for_maker' }]);
        expect((await rows('SELECT count(*)::int AS n FROM refund_reservations WHERE seller_order_id = $1', orderId))[0].n).toBe(supportFirst || ending === 'canceled' ? 1 : 0);
      }
    });

    it('the handover with the code: never both', async () => {
      for (const supportFirst of [true, false]) {
        const orderId = await readyPickup();
        const { code } = await expectStatus(call(P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`), 200);
        const [support, other] = [() => cancelFor(orderId), () => call(P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code })];
        expect(seen(await behind(orderId, supportFirst ? [support, other] : [other, support]))).toEqual([200, supportFirst ? '409 handoff_not_available' : NOT_AVAILABLE]);
      }
    });

    it('an answer to an open time: support looks again', async () => {
      const orderId = await dated();
      const to = await newPlace();
      const { proposalId } = await expectStatus(call(P.makerA, 'POST', `/v1/orders/${orderId}/windows`, { expectedVersion: await versionOf(orderId), start: to.startsAt, end: to.endsAt }), 201);
      const version = await versionOf(orderId);
      expect(seen(await behind(orderId, [() => call(P.buyer1, 'POST', `/v1/orders/${orderId}/windows/${proposalId}/respond`, { expectedVersion: version, decision: 'accept' }), () => cancelFor(orderId, { expectedVersion: version })])))
        .toEqual([200, '409 stale_version']);
    });
  });

  describe('what each side is told', () => {
    it('both sides hear it once, and nobody but staff reads the reason', async () => {
      const orderId = await finalTime(DELIVERY);
      await canceled(cancelFor(orderId));
      expect(await rows(`SELECT recipient_id, kind, payload FROM notifications WHERE payload->>'orderId' = $1 AND kind LIKE 'order.canceled%' ORDER BY recipient_id`, orderId)).toEqual([
        { recipient_id: P.makerA, kind: 'order.canceled_for_maker', payload: { orderId } },
        { recipient_id: P.buyer1, kind: 'order.canceled_for_maker', payload: { orderId, refundMinor: 2570 } }]);
      for (const who of [P.buyer1, P.makerA]) {
        const shown = await view(orderId, who);
        expect(shown).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled', cancellation: { kind: 'support_for_maker', refundDueMinor: 2570 } });
        expect(JSON.stringify([shown, await call(who, 'GET', '/v1/notifications')])).not.toContain('marker-7Q');
      }
      for (const table of ['notifications', 'outbox', 'stock_movements', 'cancel_decisions', 'refund_reservations', 'jobs', 'fulfillment_decisions', 'handoff_attempts', 'seller_orders']) {
        expect(await rows(`SELECT 1 AS found FROM ${table} x WHERE to_jsonb(x)::text LIKE '%marker-7Q%'`), table).toEqual([]);
      }
      const { entries } = await expectStatus(call(P.support, 'GET', `/v1/ops/orders/${orderId}/timeline`), 200);
      expect(entries.filter((entry: Row) => entry.reason?.includes('marker-7Q'))).toMatchObject([{ source: 'audit', type: 'order.canceled_for_maker', actorId: P.support, reason: WORDS }]);
      await refused(call(P.makerA, 'GET', `/v1/ops/orders/${orderId}/timeline`), 403, 'missing_grant');
    });

    it('the audit row keeps what was known: who confirmed, who asked for help and when it left', async () => {
      const orderId = await readyDelivery();
      await depart(orderId);
      await expectStatus(askReview(orderId, P.buyer1), 200);
      await expectStatus(confirmHandoff(orderId, P.makerA), 200);
      const [{ dispatched_at: left }] = await rows('SELECT dispatched_at FROM seller_orders WHERE id = $1', orderId);
      await canceled(cancelFor(orderId));
      expect(await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action LIKE 'order.canceled%'`, orderId)).toEqual([
        { after: { role: 'SUP', disposition: 'waste', handoffConfirmedBy: ['maker'], reviewRequestedBy: 'customer', dispatchedAt: left.toISOString(), photos: 0 } }]);
    });
  });

  describe('the maker\'s score', () => {
    it('counts it as the maker\'s for an order for a time, and records nothing for a ready order', async () => {
      const [time, ready] = [await finalTime(), await readyPickup()];
      for (const orderId of [time, ready]) await canceled(cancelFor(orderId));
      const [refusal] = await rows(`SELECT id FROM window_responses WHERE seller_order_id = $1 AND decision = 'reject'`, time);
      const recorded = await rows('SELECT version, responsibility, outcome, point_units, eligible, evidence_refs, producer_event_id FROM fulfillment_decisions WHERE seller_order_id = $1', time);
      expect(recorded).toMatchObject([{ version: 1, responsibility: 'maker', outcome: 'maker_failure', point_units: 0, eligible: true }]);
      expect(recorded[0].evidence_refs).toEqual(expect.arrayContaining([`evidence:${(await decisions(time))[0].id}`, `missed:${refusal.id}`]));
      expect(recorded[0].producer_event_id).toContain((await decisions(time))[0].id); // the same event however often it is sent
      expect(await rows('SELECT 1 FROM fulfillment_decisions WHERE seller_order_id = $1', ready)).toEqual([]);
    });
  });

  describe('finding the orders', () => {
    it('lists an order whose time is final or whose handoff is under review, with the version to act on', async () => {
      const [free, final, review] = [await dated(), await finalTime(), await readyPickup()];
      await expectStatus(askReview(review, P.buyer1), 200);
      expect(await listed(free)).toBeUndefined();
      const found = await listed(final);
      expect(found).toEqual({ sellerOrderId: final, version: await versionOf(final), why: ['time_final'], agreedWindow: { startsAt: expect.any(String), endsAt: expect.any(String) }, reviewRequestedAt: null, photos: 0 });
      expect(await listed(review)).toEqual({ sellerOrderId: review, version: await versionOf(review), why: ['handoff_review'], agreedWindow: null, reviewRequestedAt: expect.any(String), photos: 0 });
      await canceled(cancelFor(final, { expectedVersion: found!.version }));
      expect(await listed(final)).toBeUndefined();
      // The customer has the food: support can complete the order, not cancel it. The review list still has it.
      await expectStatus(confirmHandoff(review, P.buyer1), 200);
      expect(await listed(review)).toBeUndefined();
      expect((await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${MARKET}`), 200)).handoffReviews).toContainEqual(expect.objectContaining({ sellerOrderId: review }));
    });

    it('shows only the market that was asked for', async () => {
      const orderId = await finalTime();
      const abroad = await person(['SUP', LONDON], ['SUP', MARKET]);
      expect((await expectStatus(list(abroad), 200)).orders.map((order: Row) => order.sellerOrderId)).toContain(orderId);
      expect(await expectStatus(list(abroad, LONDON), 200)).toEqual({ orders: [], more: false });
      expect((await call(P.support, 'GET', '/v1/ops/maker-cancellations')).status).toBe(422);
    });

    it('leaves out an order whose payment is not settled, as the command does', async () => {
      const orderId = await readyPickup();
      await expectStatus(askReview(orderId, P.buyer1), 200);
      expect(await listed(orderId)).toMatchObject({ why: ['handoff_review'] });
      // SYNTHETIC: a confirmed order is always paid today. The list must not depend on that.
      const paid = (status: string) => db.query('UPDATE seller_orders SET payment_status = $2 WHERE id = $1', [orderId, status]);
      for (const status of ['none', 'processing', 'definite_failure', 'unknown', 'action_required']) {
        await paid(status);
        expect(await listed(orderId), status).toBeUndefined();
        expect(await expectStatus(preview(orderId), 200), status).toMatchObject({ allowed: false, blockedBy: 'order_not_open' });
      }
      await paid('succeeded');
      expect(await listed(orderId)).toMatchObject({ why: ['handoff_review'] });
    });

    it('shows the 100 that wait longest, and says when there are more', async () => {
      const source = await readyPickup();
      const staff = await person(['SUP', LONDON]);
      const at = sb.clock.now().getTime();
      const ids = Array.from({ length: 101 }, () => randomUUID());
      const bulk = (work: (tx: Tx) => Promise<unknown>) => withTx(db, async (tx) => { await tx.query("SET LOCAL session_replication_role = 'replica'"); await work(tx); });
      /** SYNTHETIC: copies of one order in an empty market, each with an open review, one second apart. */
      const add = (from: number, to: number) => bulk(async (tx) => {
        for (let i = from; i < to; i += 1) {
          await tx.query(`INSERT INTO seller_orders SELECT (jsonb_populate_record(NULL::seller_orders, to_jsonb(o) || jsonb_build_object('id', $2::text, 'market_id', $3::text))).* FROM seller_orders o WHERE o.id = $1`, [source, ids[i], LONDON]);
          await tx.query(`INSERT INTO handoff_review_requests (seller_order_id, requested_by, reason, requested_at) VALUES ($1, $2, 'Synthetic', $3)`, [ids[i], P.buyer1, new Date(at + i * 1000)]);
        }
      });
      const shown = async () => {
        const { orders, more } = await expectStatus(list(staff, LONDON), 200);
        return { orders: orders.map((order: Row) => order.sellerOrderId), more };
      };
      try {
        await add(0, 100);
        expect(await shown()).toEqual({ orders: ids.slice(0, 100), more: false });
        await add(100, 101);
        expect(await shown()).toEqual({ orders: ids.slice(0, 100), more: true });
      } finally {
        await bulk(async (tx) => {
          await tx.query('DELETE FROM handoff_review_requests WHERE seller_order_id = ANY($1)', [ids]);
          await tx.query('DELETE FROM seller_orders WHERE id = ANY($1)', [ids]);
        });
      }
    });

    it('means the same by a final time as the rest of the server, for every row of up to four answers', async () => {
      const orderId = await dated();
      const sequences = [1, 2, 3, 4].flatMap((n) => Array.from({ length: 2 ** n }, (_, bits) => Array.from({ length: n }, (_, i) => ((bits >> i) & 1 ? 'accept' : 'reject'))));
      const wrong: string[] = [];
      let finals = 0;
      for (const answers of sequences) {
        const tx = await db.connect();
        try {
          await tx.query('BEGIN');
          await tx.query("SET LOCAL session_replication_role = 'replica'");
          for (const [i, decision] of answers.entries()) {
            const { rows: [proposal] } = await tx.query(`INSERT INTO window_proposals (seller_order_id, maker_id, market_id, sequence, old_starts_at, old_ends_at, starts_at, ends_at, expires_at, actor_id, created_at)
              SELECT id, maker_id, market_id, $2, now(), now() + interval '1 hour', now(), now() + interval '1 hour', now() + interval '1 hour', customer_id, now() FROM seller_orders WHERE id = $1 RETURNING id, market_id`, [orderId, i + 1]);
            await tx.query(`INSERT INTO window_responses (proposal_id, seller_order_id, market_id, customer_id, decision, decided_at, actor_id, created_at) VALUES ($1, $2, $3, $4, $5, now(), $4, now())`,
              [proposal.id, orderId, proposal.market_id, P.buyer1, decision]);
          }
          const { rows: [{ final }] } = await tx.query(`SELECT ${timeIsFinal('o.id')} AS final FROM seller_orders o WHERE o.id = $1`, [orderId]);
          const expected = await windowIsFinal(tx, { id: orderId } as Parameters<typeof windowIsFinal>[1]);
          if (final !== expected) wrong.push(answers.join(','));
          finals += Number(final);
        } finally {
          await tx.query('ROLLBACK');
          tx.release();
        }
      }
      expect(wrong).toEqual([]);
      expect([sequences.length, finals > 0 && finals < sequences.length]).toEqual([30, true]);
    });
  });
});
