import { basketDigest } from '@sah/domain';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Pool } from '../../src/db/pool';
import { withTx } from '../../src/db/pool';
import { handoffCodeFor, submissionFingerprint } from '../../src/modules/handoff/code';
import { ensureFirstAttempt } from '../../src/modules/handoff/handoff';
import { MAX_PICTURE_BYTES, MEDIA_TIMEOUT_MS, REVIEW_PHOTO_LIMIT, type MediaFacts, type ProofDeps, type ProofMedia } from '../../src/modules/handoff/proof';
import { recordOutcome } from '../../src/modules/operations/trust/outcomes';
import { ensureAgreement } from '../../src/modules/orders/invoices';
import { lockOrder } from '../../src/modules/orders/repo';
import { digest } from '../../src/platform/idempotency';
import { accept, api, drain, releaseToMaker, setupPayment, tokenFor, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

// P03-13 · Door-drop permission and proof (R13.01).

const P = SANDBOX_IDS.people;
const M = SANDBOX_IDS.markets;
const MIN = 60_000;
type Row = Record<string, any>;
type Result = { status: number; body: any; headers: Record<string, unknown> };

const address = { line1: '10 Test Avenue', city: 'Nottingham', region: 'MD', postalCode: '21236' };
const moved = { ...address, line1: '99 Other Road' };
const SITE = { latitude: 39.302155, longitude: -76.441733, accuracyMeters: 12.5 };
const UNDER_REVIEW = { en: 'Under review', ar: 'قيد المراجعة' };
const DELIVERED = { en: 'Delivered', ar: 'تم التوصيل' };
const PNG = Buffer.from('89504e470d0a1a0a', 'hex'); // the synthetic "photo" is only a PNG signature

/** TEST FAKE for the private media store. Nothing like it exists in the product yet. */
class FakeMedia implements ProofMedia {
  items = new Map<string, MediaFacts>();
  asked: string[] = [];
  during: (() => Promise<unknown>) | null = null;
  duringRead: (() => Promise<unknown>) | null = null;
  outage = false;
  put(over: Partial<MediaFacts> & { orderId: string }): string {
    const id = randomUUID();
    this.items.set(id, { ref: `private/synthetic/${id}`, ownerId: P.makerA, state: 'ready', uploadedAt: null, byteLength: PNG.length, ...over });
    return id;
  }
  async inspect(mediaId: string, _options?: { signal: AbortSignal }) {
    this.asked.push(mediaId);
    await this.during?.();
    if (this.outage) throw new Error(`outage while reading private/synthetic/${mediaId}`);
    return this.items.get(mediaId) ?? null;
  }
  async read(ref: string, _options?: { signal: AbortSignal }): Promise<{ contentType: string; bytes: Uint8Array } | null> {
    if (this.outage) throw new Error(`outage while reading ${ref}`);
    await this.duringRead?.();
    return [...this.items.values()].some((item) => item.ref === ref) ? { contentType: 'image/png', bytes: PNG } : null;
  }
}

describe('P03-13 door-drop permission and proof', () => {
  let sb: Sandbox;
  let db: Pool;
  let media: FakeMedia;
  let cake: string;
  const call = (person: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, key?: string) =>
    api(sb, person, method, url, body, key ? { idempotencyKey: key } : {}) as Promise<Result>;
  async function expectStatus(result: Promise<Result>, status: number) {
    const response = await result;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }
  const refusal = async (result: Promise<Result>, status: number) => (await expectStatus(result, status)).error;
  const rows = async (sql: string, ...values: unknown[]) => (await db.query(sql, values)).rows as Row[];
  const version = async (id: string) => (await rows('SELECT version FROM seller_orders WHERE id = $1', id))[0].version as number;
  const attempts = (id: string) => rows('SELECT * FROM handoff_attempts WHERE seller_order_id = $1 ORDER BY sequence', id);
  const proofs = (id: string) => rows('SELECT * FROM handoff_proofs WHERE seller_order_id = $1 ORDER BY created_at, id', id);
  const permissions = (id: string) => rows('SELECT * FROM door_permissions WHERE seller_order_id = $1 ORDER BY granted_at, id', id);

  const seller = (delivery: boolean) => ({
    makerId: C.makers.a, ...(delivery ? { fulfillment: { method: 'delivery', address } } : {}), lines: [{ listingVersionId: C.versions.maamoul, quantity: 1 }],
  });
  /** A paid order. Each one starts after the duplicate-basket window of the one before. */
  async function confirmed(what: Row = seller(true)): Promise<string> {
    sb.clock.advance(31 * MIN);
    const quote = await expectStatus(call(P.buyer1, 'POST', '/v1/checkout/preview', { marketId: M.pilot, sellers: [what] }), 200);
    expect(quote.unavailable).toEqual([]);
    const id = (await expectStatus(call(P.buyer1, 'POST', '/v1/checkouts', {
      marketId: M.pilot, clientIntentId: randomUUID(), basketDigest: basketDigest(quote.offers),
      offers: quote.offers.map((o: Row) => ({ offerId: o.offerId, digest: o.digest })),
    }), 201)).orders[0].sellerOrderId as string;
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, id)).status).toBe(202);
    await drain(sb);
    expect((await rows('SELECT status FROM seller_orders WHERE id = $1', id))[0].status).toBe('confirmed');
    return id;
  }
  const depart = async (id: string) => expectStatus(call(P.makerA, 'POST', `/v1/orders/${id}/start-delivery`, { expectedVersion: await version(id) }), 200);
  async function onTheWay(what?: Row): Promise<string> {
    const id = await confirmed(what);
    await depart(id);
    sb.clock.advance(MIN);
    return id;
  }
  const allow = async (id: string, over: Row = {}, person: string | null = P.buyer1, key?: string) =>
    call(person, 'POST', `/v1/orders/${id}/door-permission`, { expectedVersion: await version(id), allow: true, destinationVersion: 1, ...over }, key);
  const granted = async (id: string, over: Row = {}): Promise<string> => (await expectStatus(allow(id, over), 200)).permissionId;
  const upload = (orderId: string, over: Partial<MediaFacts> = {}) => media.put({ orderId, uploadedAt: sb.clock.now(), ...over });
  const photo = async (id: string, body: Row, person: string | null = P.makerA, key?: string) =>
    call(person, 'POST', `/v1/orders/${id}/handoffs/photo`, { expectedVersion: await version(id), ...body }, key);
  const forReview = (id: string, over: Row = {}, person?: string | null, key?: string) => photo(id, { mediaId: upload(id), location: SITE, ...over }, person, key);
  const code = (id: string) => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id) });
  const confirm = (id: string, person: string) => call(person, 'POST', `/v1/orders/${id}/handoffs/confirm`, {});
  const review = (id: string, person: string = P.support) => call(person, 'POST', `/v1/ops/orders/${id}/handoffs/complete-review`, { evidenceNote: 'Photo and location match the address' });
  const cancel = async (id: string) => call(P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion: await version(id) });
  const makerCancel = async (id: string) => call(P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, { expectedVersion: await version(id), reason: 'Synthetic reason', disposition: 'waste' });
  const askReview = (id: string) => call(P.buyer1, 'POST', `/v1/orders/${id}/handoffs/review-request`, { reason: 'Nobody can confirm this one' });
  async function openCase(id: string, issue = 'missing_item'): Promise<string> {
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', id);
    return (await expectStatus(call(P.buyer1, 'POST', `/v1/orders/${id}/cases`, { issue, lineIds: [line.id], statement: 'Synthetic report' }), 201)).caseId;
  }
  const act = (caseId: string, person: string, expectedVersion: number, input: Row) => expectStatus(
    call(person, 'POST', `/v1/cases/${caseId}/actions`, { expectedVersion, reason: 'Synthetic reason', ...input }), 200);
  /** A person holding exactly these roles, until the work is done. */
  async function holding<T>(person: string, roles: string[], work: () => Promise<T>): Promise<T> {
    const ids: string[] = [];
    for (const role of roles) ids.push((await db.query(
      `INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4) RETURNING id`, [person, role, role === 'OWN' ? null : M.pilot, sb.clock.now()])).rows[0].id);
    try { return await work(); } finally {
      await db.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'fixture' WHERE id = ANY($1::uuid[])`, [ids, sb.clock.now(), P.founderA]);
    }
  }
  const view = (id: string, person: string | null = P.buyer1) => call(person, 'GET', `/v1/orders/${id}/handoffs`);
  const evidence = (id: string, person: string | null = P.support, query: string = '?purpose=checking%20the%20delivery') => call(person, 'GET', `/v1/ops/orders/${id}/handoffs/evidence${query}`);
  async function image(url: string, person: string | null) {
    const res = await sb.app.inject({ method: 'GET', url, headers: person ? { authorization: `Bearer ${await tokenFor(sb, person)}` } : {} });
    return { status: res.statusCode, headers: res.headers, bytes: res.rawPayload, text: res.body };
  }
  /** Replaces the agreed address the way a later agreement will: the next terms version, under the order lock. */
  const replaceAddress = (id: string) => withTx(db, async (tx) => {
    await tx.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
    await tx.query(`INSERT INTO delivery_terms (seller_order_id, maker_id, market_id, customer_id, version, address, address_digest, currency, fee_minor,
        eta_starts_at, eta_ends_at, policy_version, actor_id, created_at)
      SELECT o.id, o.maker_id, o.market_id, o.customer_id, coalesce((SELECT max(version) FROM delivery_terms WHERE seller_order_id = o.id), 0) + 1, $2,
        repeat('b', 64), o.currency, 0, $3::timestamptz, $3::timestamptz + interval '2 hours', 'fixture', o.customer_id, $3 FROM seller_orders o WHERE o.id = $1`,
    [id, JSON.stringify(moved), sb.clock.now()]);
  });

  /** Both requests run on their own connections while a third holds the order row. They queue, and so run, in the order given. */
  async function race<A, B>(id: string, first: () => Promise<A>, second: () => Promise<B>, waiting: () => void = () => {}): Promise<[A, B]> {
    const holder = await db.connect();
    let a: Promise<A>; let b: Promise<B>;
    const blocked = (n: number) => vi.waitFor(async () => {
      const [{ n: count }] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      expect(count).toBe(n);
    }, { timeout: 8000, interval: 20 });
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id = $1 FOR UPDATE', [id]);
      a = first(); void a.catch(() => undefined);
      await blocked(1);
      b = second(); void b.catch(() => undefined);
      await blocked(2);
      waiting();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    return Promise.all([a, b]);
  }

  async function expectOneCompletion(id: string, method: string) {
    const [order] = await rows('SELECT status, completed_at, terminal_at FROM seller_orders WHERE id = $1', id);
    expect(order.status).toBe('completed');
    expect(await rows('SELECT method, completed_at FROM handoffs WHERE seller_order_id = $1', id)).toEqual([{ method, completed_at: order.completed_at }]);
    expect(await rows('SELECT status, earned_at FROM payables WHERE seller_order_id = $1', id)).toEqual([{ status: 'earned', earned_at: order.completed_at }]);
    for (const [table, where] of [['audit_events', `subject_id = $1 AND action = 'handoff.completed'`], ['outbox', `aggregate_id = $1 AND event_type = 'order.completed'`]]) {
      expect(await rows(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`, id)).toEqual([{ n: 1 }]);
    }
    expect(await rows('SELECT count(*)::int AS n FROM notifications WHERE event_key = $1', `order.completed:${id}`)).toEqual([{ n: 2 }]);
    expect(await attempts(id)).toEqual([expect.objectContaining({ sequence: 1, result: 'completed', resolved_at: order.completed_at })]);
  }
  async function expectNotCompleted(id: string) {
    expect(await rows('SELECT status, completed_at FROM seller_orders WHERE id = $1', id)).toEqual([{ status: 'confirmed', completed_at: null }]);
    expect(await rows('SELECT 1 FROM handoffs WHERE seller_order_id = $1', id)).toEqual([]);
    expect(await rows('SELECT status, earned_at FROM payables WHERE seller_order_id = $1', id)).toEqual([{ status: 'pending', earned_at: null }]);
  }

  beforeAll(async () => {
    ({ sb } = await freshWorld({ clockIso: '2027-01-04T15:00:00.000Z' })); // Monday 10:00 in New York
    db = sb.deps.pool;
    await setupPayment(sb, P.buyer1);
    const hours = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri'].map((day) => [day, [{ start: '09:00', end: '13:00', limitUnits: 40 }, { start: '14:00', end: '18:00', limitUnits: 40 }]]));
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/calendar', { zone: 'America/New_York', expectedVersion: 0, weeklyHours: hours, leadMinutes: 120, cutoffRule: {} }), 200);
    const revised = await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}`, { title: 'Brownie cake (dated)' }), 200);
    await expectStatus(call(P.makerA, 'PUT', `/v1/listings/${C.listings.brownies}/options`, { expectedVersion: revised.version, options: [{
      optionKey: 'cake-8in', label: '8-inch cake (synthetic)', priceMinor: 2400, ingredients: ['flour', 'eggs'], allergensDeclared: ['wheat', 'egg'], crossContact: [],
      allergenInfoComplete: true, enabled: true, methods: ['pickup', 'delivery'], orderTypes: ['preorder'], workUnits: 1,
    }] }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/publish`, {}), 200);
    cake = (await rows('SELECT v.id FROM listing_versions v JOIN listings l ON l.id = v.listing_id AND v.version = l.published_version WHERE l.id = $1', C.listings.brownies))[0].id;
    // SANDBOX FIXTURE preorder policy, as in departure.test.ts; not founder policy.
    await db.query(
      `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, reply_close_margin_minutes, payment_cutoff,
         max_unpaid_total, max_unpaid_per_maker, author_id, reason, created_at)
       VALUES ($1, 1, $2, 120, 10, 'latest_preparation_start', 20, 20, $3, 'SANDBOX FIXTURE', $2)`, [M.pilot, sb.clock.now(), P.founderA]);
    await expectStatus(call(P.makerA, 'PUT', '/v1/maker/fulfillment', {
      enabled: true, listingIds: [C.listings.maamoul, C.listings.brownies], postalCodes: ['21236'], feeMinor: 450, etaMinutes: 45,
    }), 200);
    await expectStatus(call(P.makerA, 'POST', `/v1/listings/${C.listings.maamoul}/stock`, { quantity: 160, reason: 'Synthetic batch for this suite' }), 200);
  }, 240_000);
  beforeEach(() => {
    media = new FakeMedia();
    (sb.deps as ProofDeps).proofMedia = media;
  });
  afterAll(async () => { await sb?.app.close(); });

  async function dated(date: string, delivery: boolean): Promise<Row> {
    const { slots } = await expectStatus(call(P.buyer1, 'GET', `/v1/listings/${C.listings.brownies}/slots?date=${date}`), 200);
    return { ...seller(delivery), kind: 'preorder', slotId: slots[1].id, lines: [{ listingVersionId: cake, quantity: 1, optionKey: 'cake-8in' }] };
  }

  describe('the customer permission', () => {
    it('is granted for the current destination, once, before or after the maker leaves', async () => {
      const id = await confirmed();
      expect((await expectStatus(view(id), 200))).toMatchObject({ state: 'awaiting_handoff', label: null, destinationVersion: 1, doorPermission: null, proofs: [] });
      const at = sb.clock.now();
      const permissionId = await granted(id);
      expect(await permissions(id)).toEqual([expect.objectContaining({
        id: permissionId, customer_id: P.buyer1, actor_id: P.buyer1, maker_id: C.makers.a, destination_version: 1, granted_at: at, revoked_at: null,
      })]);
      await depart(id);
      expect(await granted(id)).toBe(permissionId);
      expect(await permissions(id)).toHaveLength(1);
      for (const person of [P.buyer1, P.makerA]) {
        expect((await expectStatus(view(id, person), 200)).doorPermission).toEqual({ permissionId, grantedAt: at.toISOString(), usable: true });
      }
      expect(await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'handoff.door_permission_granted'`, id))
        .toEqual([{ after: { permissionId, destinationVersion: 1 } }]);
    });

    it('can be given by nobody but that customer', async () => {
      const id = await confirmed();
      for (const person of [P.makerA, P.makerB, P.buyer2, P.support]) expect((await refusal(allow(id, {}, person), 404)).code).toBe('order_not_found');
      await expectStatus(allow(id, {}, null), 401);
      await expectStatus(allow(id, { customerId: P.buyer1 }), 422);
      expect(await permissions(id)).toEqual([]);
    });

    it('is refused for another destination, a stale order, a pickup, and an order that is not open', async () => {
      const id = await confirmed();
      expect(await refusal(allow(id, { destinationVersion: 2 }), 409)).toMatchObject({ code: 'destination_changed', destinationVersion: 1 });
      expect(await refusal(allow(id, { expectedVersion: await version(id) - 1 }), 409)).toMatchObject({ code: 'stale_version' });
      await expectStatus(cancel(id), 200);
      expect(await refusal(allow(id), 409)).toMatchObject({ code: 'handoff_not_available', status: 'canceled' });
      expect(await permissions(id)).toEqual([]);
      const pickup = await confirmed(seller(false));
      expect((await refusal(allow(pickup), 409)).code).toBe('door_drop_not_available');
      expect((await expectStatus(view(pickup), 200)).destinationVersion).toBeNull();
    });

    it('is withdrawn at once, even from an out-of-date screen, and an old receipt does not restore it', async () => {
      const id = await confirmed();
      const seen = await version(id);
      const key = randomUUID();
      const first = (await expectStatus(allow(id, {}, P.buyer1, key), 200)).permissionId;
      await depart(id);
      sb.clock.advance(MIN);
      const at = sb.clock.now();
      expect(await expectStatus(allow(id, { allow: false, expectedVersion: seen }), 200)).toEqual({ permissionId: first, allowed: false });
      expect(await expectStatus(allow(id, { allow: false }), 200)).toEqual({ permissionId: null, allowed: false });
      const replay = await allow(id, { expectedVersion: seen }, P.buyer1, key);
      expect(replay).toMatchObject({ status: 200, body: { permissionId: first }, headers: { 'idempotent-replayed': 'true' } });
      expect(await permissions(id)).toEqual([expect.objectContaining({ id: first, revoked_at: at })]);
      expect((await expectStatus(view(id), 200)).doorPermission).toBeNull();
      sb.clock.advance(MIN);
      expect(await granted(id)).not.toBe(first);
    });

    it('is timed by the clock read after it has the order', async () => {
      const id = await confirmed();
      const expectedVersion = await version(id);
      const give = () => call(P.buyer1, 'POST', `/v1/orders/${id}/door-permission`, { expectedVersion, allow: true, destinationVersion: 1 });
      const [first] = await race(id, give, give, () => sb.clock.advance(5 * MIN));
      expect(first.status).toBe(200);
      expect(await permissions(id)).toEqual([expect.objectContaining({ granted_at: sb.clock.now() })]);
      const withdraw = () => call(P.buyer1, 'POST', `/v1/orders/${id}/door-permission`, { expectedVersion, allow: false, destinationVersion: 1 });
      await race(id, withdraw, withdraw, () => sb.clock.advance(5 * MIN));
      expect((await permissions(id))[0].revoked_at).toEqual(sb.clock.now());
    });

    it('must be given again after the address is replaced, for the new one', async () => {
      const id = await onTheWay();
      const first = await granted(id);
      await replaceAddress(id);
      expect(await expectStatus(view(id), 200)).toMatchObject({ destinationVersion: 2, doorPermission: { permissionId: first, usable: false } });
      expect(await refusal(allow(id), 409)).toMatchObject({ code: 'destination_changed', destinationVersion: 2 });
      sb.clock.advance(MIN);
      const second = await granted(id, { destinationVersion: 2 });
      expect(second).not.toBe(first);
      expect((await permissions(id)).map((p) => [p.id, p.destination_version, p.revoked_at !== null])).toEqual([[first, 1, true], [second, 2, false]]);
      sb.clock.advance(MIN);
      expect(await expectStatus(photo(id, { mediaId: upload(id), permissionId: second }), 200)).toMatchObject({ state: 'completed' });
    });

    it('counts the first terms row of a dated order as its original destination', async () => {
      const id = await onTheWay(await dated('2027-01-12', true));
      expect((await expectStatus(view(id), 200)).destinationVersion).toBe(1);
      const first = await granted(id);
      await replaceAddress(id);
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId: first }), 409)).toMatchObject({ code: 'door_permission_not_usable', reason: 'destination_changed' });
      await expectNotCompleted(id);
    });
  });

  /** A dated delivery that has left long before its window, and the moment that window opens. */
  async function early(date = '2027-01-19') {
    const id = await onTheWay(await dated(date, true));
    const [{ eta_starts_at: opens }] = await rows('SELECT eta_starts_at FROM delivery_terms WHERE seller_order_id = $1', id);
    expect(opens.getTime() - sb.clock.now().getTime()).toBeGreaterThan(24 * 60 * MIN);
    return { id, opens: opens as Date };
  }
  /** Runs with the clock moved, and puts it back so that later orders are still placed before their dates. */
  async function away<T>(work: () => Promise<T>): Promise<T> {
    const back = sb.clock.now();
    try { return await work(); } finally { sb.clock.set(back.toISOString()); }
  }
  const at = (time: Date, delta = 0) => sb.clock.set(new Date(time.getTime() + delta).toISOString());
  /** The maker's proposal and the customer's answer as `respondToWindow` records them, also after a departure and for a ready order, where it refuses. */
  const reschedule = (id: string, startsAt: Date, decision: 'accept' | 'reject' = 'accept') => withTx(db, async (tx) => {
    await ensureAgreement(tx, await lockOrder(tx, id), sb.clock.now());
    const { rows: [{ proposal_id: accepted }] } = await tx.query(`WITH proposal AS (
        INSERT INTO window_proposals (seller_order_id, maker_id, market_id, sequence, old_starts_at, old_ends_at, starts_at, ends_at, expires_at, actor_id, created_at)
        SELECT o.id, o.maker_id, o.market_id, coalesce((SELECT max(sequence) FROM window_proposals WHERE seller_order_id = o.id), 0) + 1,
          $2::timestamptz, $2::timestamptz + interval '1 hour', $2::timestamptz, $2::timestamptz + interval '1 hour', $3::timestamptz + interval '1 hour', $4, $3::timestamptz
        FROM seller_orders o WHERE o.id = $1 RETURNING *)
      INSERT INTO window_responses (proposal_id, seller_order_id, market_id, customer_id, decision, decided_at, actor_id, created_at)
      SELECT id, seller_order_id, market_id, $5, $6, $3, $5, $3 FROM proposal RETURNING proposal_id`, [id, startsAt, sb.clock.now(), P.makerA, P.buyer1, decision]);
    if (decision === 'accept') await tx.query('UPDATE order_agreements SET current_window_id = $2 WHERE seller_order_id = $1', [id, accepted]);
  });
  async function expectUntouched(id: string) {
    await expectNotCompleted(id);
    expect(await proofs(id)).toEqual([]);
    expect(await attempts(id)).toEqual([]);
    expect(await rows('SELECT 1 FROM handoff_review_requests WHERE seller_order_id = $1', id)).toEqual([]);
    expect(await rows(`SELECT 1 FROM audit_events WHERE subject_id = $1 AND action IN ('handoff.proof_submitted', 'handoff.review_requested', 'handoff.completed')`, id)).toEqual([]);
  }

  describe('the agreed delivery window', () => {
    const notOpen = (opens: Date) => ({ code: 'delivery_window_not_open', messageKey: 'errors.delivery_window_not_open', windowStartsAt: opens.toISOString() });

    it('refuses a door photo until the window opens, to the millisecond, and keeps nothing of it', async () => {
      const { id, opens } = await early();
      const permissionId = await granted(id);
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toEqual(notOpen(opens));
      await away(async () => {
        at(opens, -1);
        expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toEqual(notOpen(opens));
        await expectUntouched(id);
        at(opens);
        expect(await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200)).toMatchObject({ state: 'completed', method: 'door_photo' });
        await expectOneCompletion(id, 'door_photo');
      });
    });

    it('refuses a photo for review the same way, so that a review is no way round the window', async () => {
      const { id, opens } = await early();
      await away(async () => {
        at(opens, -1);
        expect(await refusal(forReview(id), 409)).toEqual(notOpen(opens));
        await expectUntouched(id);
        expect((await refusal(review(id), 409)).code).toBe('no_open_review_request');
        at(opens);
        expect(await expectStatus(forReview(id), 200)).toMatchObject({ state: 'under_review' });
        await expectStatus(review(id), 200);
        await expectOneCompletion(id, 'support_review');
      });
    });

    it('refuses a photo uploaded before the window even when it is sent later', async () => {
      const { id, opens } = await early();
      const permissionId = await granted(id);
      const days = upload(id);
      await away(async () => {
        at(opens, 5 * MIN);
        const justBefore = upload(id, { uploadedAt: new Date(opens.getTime() - 1) });
        for (const mediaId of [days, justBefore]) {
          for (const body of [{ mediaId, permissionId }, { mediaId, location: SITE }]) {
            expect(await refusal(photo(id, body), 409)).toEqual({ code: 'photo_too_old', messageKey: 'errors.photo_too_old', windowStartsAt: opens.toISOString() });
          }
        }
        await expectUntouched(id);
        await expectStatus(photo(id, { mediaId: upload(id, { uploadedAt: opens }), permissionId }), 200);
        await expectOneCompletion(id, 'door_photo');
      });
    });

    it('accepts a late photo, of either kind', async () => {
      const [one, two] = [await early(), await early()];
      const permissionId = await granted(one.id);
      await away(async () => {
        at(one.opens, 3 * 24 * 60 * MIN);
        await expectStatus(photo(one.id, { mediaId: upload(one.id), permissionId }), 200);
        await expectOneCompletion(one.id, 'door_photo');
        await expectStatus(forReview(two.id), 200);
        await expectStatus(review(two.id), 200);
        await expectOneCompletion(two.id, 'support_review');
      });
    });

    it('does not hold back a handover in person', async () => {
      const [one, two] = [await early(), await early()];
      await expectStatus(code(one.id), 200);
      await expectOneCompletion(one.id, 'code');
      await expectStatus(confirm(two.id, P.buyer1), 200);
      await expectStatus(confirm(two.id, P.makerA), 200);
      await expectOneCompletion(two.id, 'dual_confirmation');
    });

    it('follows the last reschedule the customer accepted, later or earlier, and no other', async () => {
      const { id, opens } = await early();
      const permissionId = await granted(id);
      const later = new Date(opens.getTime() + 2 * 24 * 60 * MIN);
      await reschedule(id, new Date(opens.getTime() - 24 * 60 * MIN), 'reject');
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toEqual(notOpen(opens));
      await reschedule(id, later);
      await reschedule(id, opens, 'reject');
      await away(async () => {
        at(opens);
        expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toEqual(notOpen(later));
        at(later, -1);
        expect(await refusal(forReview(id), 409)).toEqual(notOpen(later));
        await expectUntouched(id);
        at(later);
        await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
        await expectOneCompletion(id, 'door_photo');
      });
      const sooner = await early();
      const now = sb.clock.now();
      await reschedule(sooner.id, now);
      await expectStatus(photo(sooner.id, { mediaId: upload(sooner.id), permissionId: await granted(sooner.id) }), 200);
      await expectOneCompletion(sooner.id, 'door_photo');
    });

    it('gives a ready order no window until both sides agree on one', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const opens = new Date(sb.clock.now().getTime() + 60 * MIN);
      await reschedule(id, opens);
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toEqual(notOpen(opens));
      sb.clock.advance(60 * MIN);
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
    });

    it('keeps a reviewer from approving a photo of an earlier window', async () => {
      const { id, opens } = await early();
      const later = new Date(opens.getTime() + 24 * 60 * MIN);
      await away(async () => {
        at(opens, MIN);
        const mediaId = upload(id);
        await expectStatus(photo(id, { mediaId, location: SITE }), 200);
        await reschedule(id, later);
        expect(await refusal(review(id), 409)).toEqual(notOpen(later));
        at(later, -1);
        expect(await refusal(review(id), 409)).toEqual(notOpen(later));
        at(later);
        expect(await refusal(review(id), 409)).toEqual({ code: 'photo_too_old', messageKey: 'errors.photo_too_old', windowStartsAt: later.toISOString() });
        expect((await refusal(photo(id, { mediaId, permissionId: await granted(id) }), 409)).code).toBe('photo_too_old');
        await expectNotCompleted(id);
        await expectStatus(forReview(id), 200);
        await expectStatus(review(id), 200);
        await expectOneCompletion(id, 'support_review');
      });
    });

    it('leaves the approval of a review without a photo as it was', async () => {
      const { id } = await early();
      await expectStatus(askReview(id), 200);
      await expectStatus(review(id), 200);
      await expectOneCompletion(id, 'support_review');
    });

    it('is judged after waiting for the order, against the window as it is then', async () => {
      const one = await early();
      const permissionId = await granted(one.id);
      const send = async (id: string, mediaId: string, permission: string) => {
        const expectedVersion = await version(id);
        return () => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, { expectedVersion, mediaId, permissionId: permission });
      };
      await away(async () => {
        // The window opens while the request waits.
        at(one.opens, -MIN);
        const go = await send(one.id, upload(one.id, { uploadedAt: one.opens }), permissionId);
        const [done, again] = await race(one.id, go, go, () => at(one.opens));
        expect([done.status, again.status], JSON.stringify(done.body)).toEqual([200, 200]);
        await expectOneCompletion(one.id, 'door_photo');
      });
      const two = await early();
      const second = await granted(two.id);
      const later = new Date(two.opens.getTime() + 24 * 60 * MIN);
      await away(async () => {
        // The customer agrees to a later window while the request waits.
        at(two.opens);
        const go = await send(two.id, upload(two.id), second);
        const [, refused] = await race(two.id, () => reschedule(two.id, later), go);
        expect(refused).toMatchObject({ status: 409, body: { error: notOpen(later) } });
        await expectUntouched(two.id);
      });
    });

    it('lets an early photo spoil no other way of finishing, whoever is first', async () => {
      for (const photoFirst of [true, false]) {
        const { id } = await early();
        const body = { expectedVersion: await version(id), mediaId: upload(id), permissionId: await granted(id) };
        const send = () => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, body);
        const [a, b] = photoFirst ? await race(id, send, () => code(id)) : (await race(id, () => code(id), send)).reverse();
        expect(b.status).toBe(200);
        if (photoFirst) expect(a).toMatchObject({ status: 409, body: { error: { code: 'delivery_window_not_open' } } });
        else expect(a.body).toMatchObject({ method: 'code', alreadyCompleted: true });
        await expectOneCompletion(id, 'code');
        expect(await proofs(id)).toEqual([]);
      }
    });

    it('uses the window of a later attempt, until the customer accepts another', async () => {
      const { id, opens } = await early();
      const again = new Date(opens.getTime() + 24 * 60 * MIN);
      await away(async () => {
        at(opens);
        await expectStatus(forReview(id), 200);
        await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2 WHERE seller_order_id = $1`, [id, sb.clock.now()]);
        await db.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, agreed_starts_at, agreed_ends_at, created_at, updated_at)
          SELECT id, maker_id, market_id, 2, $3::timestamptz, $3::timestamptz + interval '1 hour', $2, $2 FROM seller_orders WHERE id = $1`, [id, sb.clock.now(), again]);
        expect(await refusal(forReview(id), 409)).toEqual(notOpen(again));
        sb.clock.advance(MIN);
        const third = new Date(again.getTime() + 24 * 60 * MIN);
        await reschedule(id, third);
        at(again);
        expect(await refusal(forReview(id), 409)).toEqual(notOpen(third));
        at(third);
        await expectStatus(forReview(id), 200);
      });
    });
  });

  describe('an order with no agreed terms', () => {
    /** Only a ready order starts without a terms row, so this stands for a dated or custom one that is missing it. */
    async function withoutTerms(): Promise<string> {
      const id = await onTheWay();
      await db.query(`UPDATE seller_orders SET order_type = 'custom' WHERE id = $1`, [id]);
      return id;
    }

    it('has no destination to leave it at, so its first address cannot revive a permission', async () => {
      const id = await withoutTerms();
      expect(await expectStatus(view(id), 200)).toMatchObject({ destinationVersion: null, doorPermission: null });
      expect((await refusal(allow(id), 409)).code).toBe('door_drop_not_available');
      expect(await permissions(id)).toEqual([]);
      await replaceAddress(id);
      expect((await expectStatus(view(id), 200)).destinationVersion).toBe(1);
      await expectStatus(photo(id, { mediaId: upload(id), permissionId: await granted(id) }), 200);
    });

    it('makes a permission from before unusable, which the customer can still take back', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      await db.query(`UPDATE seller_orders SET order_type = 'custom' WHERE id = $1`, [id]);
      expect(await expectStatus(view(id), 200)).toMatchObject({ destinationVersion: null, doorPermission: { permissionId, usable: false } });
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 409);
      await expectUntouched(id);
      expect(await expectStatus(allow(id, { allow: false }), 200)).toEqual({ permissionId, allowed: false });
    });

    it('takes no photo at all, because nobody can say whether it is early', async () => {
      const id = await withoutTerms();
      expect((await refusal(forReview(id), 409)).code).toBe('delivery_window_unknown');
      await expectUntouched(id);
      await expectStatus(code(id), 200);
      await expectOneCompletion(id, 'code');
    });
  });

  describe('the number of review photos', () => {
    const fill = async (id: string, n: number) => { for (let i = 0; i < n; i++) await expectStatus(forReview(id), 200); };

    it('stops at ten for one attempt, and a door photo still completes the order', async () => {
      expect(REVIEW_PHOTO_LIMIT).toBe(10);
      const id = await onTheWay();
      await fill(id, 9);
      const tenth = upload(id);
      await expectStatus(photo(id, { mediaId: tenth, location: SITE }), 200);
      expect(await refusal(forReview(id), 409)).toEqual({ code: 'review_photo_limit', messageKey: 'errors.review_photo_limit', limit: 10 });
      await expectStatus(photo(id, { mediaId: tenth, location: SITE }), 200); // the same photo again is not another one
      expect(await proofs(id)).toHaveLength(10);
      await expectNotCompleted(id);
      const permissionId = await granted(id);
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
      await expectOneCompletion(id, 'door_photo');
      expect(await proofs(id)).toHaveLength(11);
    });

    it('lets one of two simultaneous photos take the last place', async () => {
      const id = await onTheWay();
      await fill(id, 9);
      const expectedVersion = await version(id);
      const send = (mediaId: string) => () => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, { expectedVersion, mediaId, location: SITE });
      const [first, second] = await race(id, send(upload(id)), send(upload(id)));
      expect([first.status, second.status]).toEqual([200, 409]);
      expect(second.body.error.code).toBe('review_photo_limit');
      expect(await proofs(id)).toHaveLength(10);
    });

    it('starts again with the next attempt', async () => {
      const id = await onTheWay();
      await fill(id, 10);
      await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2 WHERE seller_order_id = $1`, [id, sb.clock.now()]);
      await db.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, created_at, updated_at)
        SELECT id, maker_id, market_id, 2, $2, $2 FROM seller_orders WHERE id = $1`, [id, sb.clock.now()]);
      await fill(id, 1);
    });
  });

  describe('an authorised door photo', () => {
    it('completes the delivery once, with no location, code or tap', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      sb.clock.advance(MIN);
      const mediaId = upload(id);
      sb.clock.advance(MIN);
      const key = randomUUID();
      const body = { mediaId, permissionId, expectedVersion: await version(id) };
      const done = await photo(id, body, P.makerA, key);
      expect(done).toMatchObject({ status: 200, headers: { 'cache-control': 'no-store', 'idempotent-replayed': 'false' } });
      expect(done.body).toEqual({ state: 'completed', method: 'door_photo', label: DELIVERED, alreadyCompleted: false });
      expect(await photo(id, body, P.makerA, key)).toMatchObject({ status: 200, body: done.body, headers: { 'idempotent-replayed': 'true' } });
      expect(await expectStatus(photo(id, { mediaId, permissionId }), 200)).toEqual({ ...done.body, alreadyCompleted: true });
      expect(await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200)).toEqual({ ...done.body, alreadyCompleted: true });
      await expectOneCompletion(id, 'door_photo');
      const [departure] = await rows('SELECT id FROM delivery_departures WHERE seller_order_id = $1', id);
      const [attempt] = await attempts(id);
      expect(attempt).toMatchObject({ departure_id: departure.id, door_permission_id: permissionId });
      expect(await proofs(id)).toEqual([expect.objectContaining({
        attempt_id: attempt.id, media_id: mediaId, purpose: 'door_photo', actor_id: P.makerA, latitude: null, longitude: null, accuracy_meters: null, created_at: sb.clock.now(),
      })]);
      expect(await expectStatus(view(id), 200)).toMatchObject({ state: 'completed', method: 'door_photo', label: DELIVERED });
      expect((await refusal(allow(id, { allow: false }), 409))).toMatchObject({ code: 'handoff_not_available', status: 'completed' });
    });

    it('needs a departure first', async () => {
      const id = await confirmed();
      const permissionId = await granted(id);
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toMatchObject({ code: 'handoff_not_available' });
      expect(await refusal(forReview(id), 409)).toMatchObject({ code: 'handoff_not_available' });
      await expectNotCompleted(id);
      expect(await proofs(id)).toEqual([]);
    });

    it('belongs to the maker of the order alone', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      for (const person of [P.makerB, P.buyer1, P.buyer2, P.support]) {
        expect((await refusal(photo(id, { mediaId: upload(id, { ownerId: person }), permissionId }, person), 404)).code).toBe('order_not_found');
      }
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }, null), 401);
      expect(media.asked).toEqual([]); // the store is never asked for a stranger
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId, expectedVersion: 1 }), 409)).toMatchObject({ code: 'stale_version', version: await version(id) });
      await expectNotCompleted(id);
    });

    it.each([
      ['a revoked permission', async (id: string) => { const p = await granted(id); await expectStatus(allow(id, { allow: false }), 200); return p; }, 'revoked'],
      ['a permission for the replaced address', async (id: string) => { const p = await granted(id); await replaceAddress(id); return p; }, 'destination_changed'],
      ['the permission of another order', async () => { const other = await confirmed(); return granted(other); }, 'not_found'],
      ['a permission that does not exist', async () => randomUUID(), 'not_found'],
    ])('cannot complete with %s', async (_name, permission, reason) => {
      const id = await onTheWay();
      const permissionId = await permission(id);
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toMatchObject({ code: 'door_permission_not_usable', reason });
      await expectNotCompleted(id);
      expect(await proofs(id)).toEqual([]);
    });

    it.each([
      ['revoked', (id: string) => expectStatus(allow(id, { allow: false }), 200), 'revoked'],
      ['made void by a new address', replaceAddress, 'destination_changed'],
    ])('cannot complete when the permission is %s while the photo is being checked', async (_name, change, reason) => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id);
      media.during = async () => { media.during = null; await change(id); };
      expect(await refusal(photo(id, { mediaId, permissionId }), 409)).toMatchObject({ code: 'door_permission_not_usable', reason });
      await expectNotCompleted(id);
    });

    it.each([
      ['is unknown', () => ({}), 422, 'media_not_accessible'],
      ['belongs to someone else', () => ({ ownerId: P.makerB }), 422, 'media_not_accessible'],
      ['was uploaded for another order', () => ({ orderId: randomUUID() }), 422, 'media_not_accessible'],
      ['is still uploading', () => ({ state: 'pending' as const, uploadedAt: null }), 409, 'photo_not_ready'],
      ['cannot be read', () => ({ state: 'unreadable' as const }), 422, 'photo_unreadable'],
      ['backed a proof that was deleted', () => ({ state: 'retired' as const }), 409, 'photo_already_used'],
      ['has no upload time', () => ({ uploadedAt: null }), 503, 'proof_media_unavailable'],
      ['comes with a public link', () => ({ ref: 'https://cdn.example.test/photo.png' }), 503, 'proof_media_unavailable'],
      ['was taken before the permission', () => ({ uploadedAt: new Date(sb.clock.now().getTime() - 1) }), 409, 'photo_too_old'],
    ])('is refused when the media %s', async (name, over, status, expected) => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = name === 'is unknown' ? randomUUID() : upload(id, over());
      const error = await refusal(photo(id, { mediaId, permissionId }), status);
      expect(error.code).toBe(expected);
      expect(JSON.stringify(error)).not.toMatch(new RegExp(`${mediaId}|private/|https?:`));
      await expectNotCompleted(id);
      expect(await proofs(id)).toEqual([]);
    });

    it.each([
      ['an upload time that is text', { uploadedAt: '2027-01-04T15:00:00.000Z' }],
      ['an upload time that is no date', { uploadedAt: new Date('nonsense') }],
      ['no reference', { ref: undefined }],
      ['a reference that is not text', { ref: 42 }],
      ['a reference the database cannot keep', { ref: 'private/\u0000' }],
      ['a state nobody knows', { state: 'done' }],
    ])('refuses safely when the store answers with %s', async (_name, over) => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id, over as unknown as Partial<MediaFacts>);
      expect((await refusal(photo(id, { mediaId, permissionId }), 503)).code).toBe('proof_media_unavailable');
      expect((await refusal(photo(id, { mediaId, location: SITE }), 503)).code).toBe('proof_media_unavailable');
      await expectNotCompleted(id);
      expect(await proofs(id)).toEqual([]);
    });

    it('refuses an upload from the future', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id, { uploadedAt: new Date(sb.clock.now().getTime() + 1) });
      expect((await refusal(photo(id, { mediaId, permissionId }), 503)).code).toBe('proof_media_unavailable');
      await expectNotCompleted(id);
      sb.clock.advance(1);
      await expectStatus(photo(id, { mediaId, permissionId }), 200);
    });

    it('stops waiting for a store that never answers', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const never = () => new Promise<never>(() => {});
      vi.spyOn(media, 'inspect').mockImplementationOnce(never);
      const started = performance.now();
      expect((await refusal(photo(id, { mediaId: upload(id), permissionId }), 503)).code).toBe('proof_media_unavailable');
      expect(performance.now() - started).toBeGreaterThanOrEqual(MEDIA_TIMEOUT_MS - 50);
      await expectNotCompleted(id);
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
      vi.spyOn(media, 'read').mockImplementationOnce(never);
      expect((await image(`/v1/orders/${id}/handoffs/proofs/${(await proofs(id))[0].id}/photo`, P.buyer1)).status).toBe(503);
    }, 20_000);

    it('refuses safely when no media store is attached or it is down, and still answers a finished request', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id);
      media.outage = true;
      const down = await refusal(photo(id, { mediaId, permissionId }), 503);
      expect(down).toEqual({ code: 'proof_media_unavailable', messageKey: 'errors.proof_media_unavailable' });
      delete (sb.deps as ProofDeps).proofMedia;
      expect((await refusal(photo(id, { mediaId, permissionId }), 503)).code).toBe('proof_media_unavailable');
      expect((await refusal(photo(id, { mediaId, location: SITE }), 503)).code).toBe('proof_media_unavailable');
      await expectNotCompleted(id);
      (sb.deps as ProofDeps).proofMedia = media;
      media.outage = false;
      const key = randomUUID();
      const body = { mediaId, permissionId, expectedVersion: await version(id) };
      const done = await expectStatus(photo(id, body, P.makerA, key), 200);
      media.outage = true;
      expect(await expectStatus(photo(id, body, P.makerA, key), 200)).toEqual(done);
    });

    it('asks the media store while no transaction is open', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      let open = -1;
      media.during = async () => {
        [{ n: open }] = await rows(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`);
      };
      await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
      expect(open).toBe(0);
    });

    it('reads the clock after it has the order', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id);
      const [done, second] = await race(id, () => photo(id, { mediaId, permissionId }), () => photo(id, { mediaId, permissionId }), () => sb.clock.advance(5 * MIN));
      expect([done.body, second.body].map((b) => b.alreadyCompleted)).toEqual([false, true]);
      expect((await rows('SELECT completed_at FROM handoffs WHERE seller_order_id = $1', id))[0].completed_at).toEqual(sb.clock.now());
      await expectOneCompletion(id, 'door_photo');
      expect(await proofs(id)).toHaveLength(1);
    });
  });

  describe('races for the same order', () => {
    async function ready(claimed = true) {
      const id = await onTheWay();
      if (claimed) {
        await expectStatus(forReview(id), 200); // so that a reviewer can also finish it
        await expectStatus(confirm(id, P.buyer1), 200); // and the maker's own confirmation
      }
      const permissionId = await granted(id);
      const mediaId = upload(id);
      const expectedVersion = await version(id);
      return { id, send: () => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, { expectedVersion, mediaId, permissionId }) };
    }
    it.each([
      ['the code', code, 'code'],
      ['the second confirmation', (id: string) => confirm(id, P.makerA), 'dual_confirmation'],
      ['a support review', review, 'support_review'],
    ])('gives one completion and one payable against %s, whoever is first', async (_name, other, method) => {
      const one = await ready();
      const [photoFirst, late] = await race(one.id, one.send, () => other(one.id));
      expect(photoFirst.body).toMatchObject({ state: 'completed', method: 'door_photo', alreadyCompleted: false });
      expect(late.status).toBe(method === 'support_review' ? 409 : 200);
      await expectOneCompletion(one.id, 'door_photo');
      const two = await ready();
      const [otherFirst, photoLate] = await race(two.id, () => other(two.id), two.send);
      expect(otherFirst.status, JSON.stringify(otherFirst.body)).toBe(200);
      expect(photoLate.body).toMatchObject({ state: 'completed', method, alreadyCompleted: true });
      await expectOneCompletion(two.id, method);
    });

    it('gives either a cancellation or a completion, never both', async () => {
      // Nobody has claimed the handoff yet. After a claim the customer cannot cancel at all (P03-12, the next test).
      const one = await ready(false);
      const cancelNow = (id: string, expectedVersion: number) => call(P.buyer1, 'POST', `/v1/orders/${id}/cancel`, { expectedVersion });
      const seen = await version(one.id);
      const [done, refused] = await race(one.id, one.send, () => cancelNow(one.id, seen));
      expect([done.status, refused.status]).toEqual([200, 409]);
      await expectOneCompletion(one.id, 'door_photo');
      const two = await ready(false);
      const before = await version(two.id);
      const [canceled, late] = await race(two.id, () => cancelNow(two.id, before), two.send);
      expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
      expect(late).toMatchObject({ status: 409, body: { error: { code: 'handoff_not_available', status: 'canceled' } } });
      expect(await rows('SELECT 1 FROM handoffs WHERE seller_order_id = $1', two.id)).toEqual([]);
      expect(await rows('SELECT status FROM payables WHERE seller_order_id = $1', two.id)).toEqual([{ status: 'reversed' }]);
    });

    it('lets no customer cancel once a side has claimed the handoff, and the photo still completes it', async () => {
      const claimed = await ready();
      const refused = await cancel(claimed.id);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: 'cancel_needs_support', reason: 'handoff_started' } } });
      await expectStatus(claimed.send(), 200);
      await expectOneCompletion(claimed.id, 'door_photo');
    });

    it('obeys the order in which the revocation and the photo arrive', async () => {
      const one = await ready();
      const seen = await version(one.id);
      const revoke = (id: string) => call(P.buyer1, 'POST', `/v1/orders/${id}/door-permission`, { expectedVersion: seen, allow: false, destinationVersion: 1 });
      const [revoked, refused] = await race(one.id, () => revoke(one.id), one.send);
      expect(revoked.status).toBe(200);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: 'door_permission_not_usable', reason: 'revoked' } } });
      await expectNotCompleted(one.id);
      const two = await ready();
      const [done, late] = await race(two.id, two.send, () => revoke(two.id));
      expect([done.status, late.status]).toEqual([200, 409]);
      await expectOneCompletion(two.id, 'door_photo');
    });
  });

  describe('a photo without permission', () => {
    it('goes to support only, with the place and the time, and completes nothing', async () => {
      const id = await onTheWay();
      const mediaId = upload(id);
      sb.clock.advance(MIN);
      const sent = await photo(id, { mediaId, location: SITE });
      expect(sent.status).toBe(200);
      expect(sent.body).toEqual({ state: 'under_review', label: UNDER_REVIEW });
      await expectNotCompleted(id);
      expect(await proofs(id)).toEqual([expect.objectContaining({
        media_id: mediaId, purpose: 'delivery_review', actor_id: P.makerA, latitude: SITE.latitude, longitude: SITE.longitude, accuracy_meters: SITE.accuracyMeters, created_at: sb.clock.now(),
      })]);
      expect(await rows('SELECT requested_by, resolved_at FROM handoff_review_requests WHERE seller_order_id = $1', id)).toEqual([{ requested_by: P.makerA, resolved_at: null }]);
      for (const person of [P.buyer1, P.makerA]) expect(await expectStatus(view(id, person), 200)).toMatchObject({ state: 'under_review', label: UNDER_REVIEW, method: null });
      // The same photo again adds nothing; another photo adds evidence to the same review.
      await expectStatus(photo(id, { mediaId, location: SITE }), 200);
      expect(await proofs(id)).toHaveLength(1);
      await expectStatus(forReview(id), 200);
      expect(await proofs(id)).toHaveLength(2);
      expect(await attempts(id)).toEqual([expect.objectContaining({ sequence: 1, result: null })]);
      expect(await rows('SELECT count(*)::int AS n FROM handoff_review_requests WHERE seller_order_id = $1', id)).toEqual([{ n: 1 }]);
      await expectNotCompleted(id);
    });

    it('stays for review even when a permission exists that the maker did not name', async () => {
      const id = await onTheWay();
      await granted(id);
      expect(await expectStatus(forReview(id), 200)).toMatchObject({ state: 'under_review' });
      await expectNotCompleted(id);
    });

    it('can become the door photo once the customer allows it, and the record says that it completed the order', async () => {
      const id = await onTheWay();
      const early = upload(id);
      await expectStatus(photo(id, { mediaId: early, location: SITE }), 200);
      const permissionId = await granted(id); // at the same moment as the upload, so the photo is not older
      expect(await expectStatus(photo(id, { mediaId: early, permissionId }), 200)).toMatchObject({ state: 'completed', method: 'door_photo' });
      await expectOneCompletion(id, 'door_photo');
      const [proof, ...more] = await proofs(id);
      expect(more).toEqual([]);
      const trail = await rows(`SELECT after FROM audit_events WHERE subject_id = $1 AND action = 'handoff.proof_submitted'`, id);
      expect(trail.map((row) => row.after)).toEqual(expect.arrayContaining(
        ['delivery_review', 'door_photo'].map((purpose) => ({ purpose, attempt: 1, proofId: proof.id }))));
      expect(trail).toHaveLength(2);
    });

    it('is finished by a reviewer, or by the code', async () => {
      const reviewed = await onTheWay();
      await expectStatus(forReview(reviewed), 200);
      expect(await expectStatus(review(reviewed), 200)).toEqual({ status: 'completed', method: 'support_review' });
      await expectOneCompletion(reviewed, 'support_review');
      expect(await expectStatus(view(reviewed), 200)).toMatchObject({ state: 'completed', label: DELIVERED });
      const coded = await onTheWay();
      await expectStatus(forReview(coded), 200);
      expect(await expectStatus(code(coded), 200)).toMatchObject({ method: 'code', alreadyCompleted: false });
      await expectOneCompletion(coded, 'code');
    });

    it('can be approved only by someone who can see it', async () => {
      const id = await onTheWay();
      await expectStatus(forReview(id), 200);
      const audits = () => rows('SELECT count(*)::int AS n FROM audit_events WHERE subject_id = $1', id);
      const seen = await audits();
      await holding(P.buyer2, ['OPS'], async () => {
        const refused = await refusal(review(id, P.buyer2), 403);
        expect(refused).toEqual({ code: 'missing_grant', messageKey: 'errors.missing_grant', required: ['SUP', 'LEAD'] });
      });
      expect((await refusal(review(id, P.founderA), 403)).code).toBe('missing_grant'); // OWN, FIN and OPS, and no case on the order
      await expectNotCompleted(id);
      expect(await audits()).toEqual(seen);
      expect((await expectStatus(view(id), 200)).state).toBe('under_review');
      await expectStatus(review(id, P.support), 200);
      await expectOneCompletion(id, 'support_review');
      const second = await onTheWay();
      await expectStatus(forReview(second), 200);
      await holding(P.buyer2, ['LEAD'], () => expectStatus(review(second, P.buyer2), 200));
      await expectOneCompletion(second, 'support_review');
    });

    it('can be approved by an owner who sees it through an open safety case', async () => {
      const id = await onTheWay();
      await expectStatus(forReview(id), 200);
      await openCase(id, 'safety');
      await expectStatus(review(id, P.founderA), 200);
      await expectOneCompletion(id, 'support_review');
    });

    it('leaves a review without a photo to operations as before', async () => {
      const id = await onTheWay();
      await expectStatus(askReview(id), 200);
      await holding(P.buyer2, ['OPS'], () => expectStatus(review(id, P.buyer2), 200));
      await expectOneCompletion(id, 'support_review');
    });

    it('counts when it arrives while a review is being completed', async () => {
      const sent = async (id: string) => {
        const body = { expectedVersion: await version(id), mediaId: upload(id), location: SITE };
        return () => call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, body);
      };
      await holding(P.buyer2, ['OPS'], async () => {
        const one = await onTheWay();
        await expectStatus(askReview(one), 200);
        const [photoFirst, refused] = await race(one, await sent(one), () => review(one, P.buyer2));
        expect([photoFirst.status, refused.status]).toEqual([200, 403]);
        await expectNotCompleted(one);
        const two = await onTheWay();
        await expectStatus(askReview(two), 200);
        const [done, late] = await race(two, () => review(two, P.buyer2), await sent(two));
        expect(done.status).toBe(200);
        expect(late.body).toMatchObject({ state: 'completed', method: 'support_review', alreadyCompleted: true });
        await expectOneCompletion(two, 'support_review');
        expect(await proofs(two)).toEqual([]);
      });
    });

    it('needs the arrival location, keeps none that is not needed, and is for deliveries', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      expect((await refusal(photo(id, { mediaId: upload(id) }), 422)).code).toBe('arrival_location_required');
      expect((await refusal(photo(id, { mediaId: upload(id), permissionId, location: SITE }), 422)).code).toBe('location_not_needed');
      const bad = await refusal(photo(id, { mediaId: upload(id), location: { ...SITE, latitude: 139.302155 } }), 422);
      expect(JSON.stringify(bad)).not.toContain('139.302155');
      expect((await refusal(photo(id, { mediaId: upload(id, { uploadedAt: new Date(sb.clock.now().getTime() - 2 * MIN) }), location: SITE }), 409)).code).toBe('photo_too_old');
      const pickup = await confirmed(seller(false));
      expect((await refusal(forReview(pickup), 409)).code).toBe('photo_not_available');
      expect([...await proofs(id), ...await proofs(pickup)]).toEqual([]);
      expect(await expectStatus(code(pickup), 200)).toMatchObject({ method: 'code' }); // pickup keeps its code
      expect(await expectStatus(view(pickup), 200)).toMatchObject({ state: 'completed', label: null });
    });
  });

  describe('handoff attempts', () => {
    const first = (id: string) => withTx(db, async (tx) => ensureFirstAttempt(tx, await lockOrder(tx, id), { actorId: null, now: sb.clock.now() }));

    it('creates the first attempt once, whoever asks, and only for a confirmed order', async () => {
      const pickup = await confirmed(seller(false));
      const [a, b] = await race(pickup, () => first(pickup), () => first(pickup));
      expect(a.id).toBe(b.id);
      expect(await attempts(pickup)).toEqual([expect.objectContaining({ id: a.id, sequence: 1, departure_id: null, actor_id: null, result: null })]);
      await expectStatus(code(pickup), 200);
      await expectOneCompletion(pickup, 'code');
      expect((await first(pickup)).id).toBe(a.id);
      const canceled = await confirmed();
      await expectStatus(cancel(canceled), 200);
      await expect(first(canceled)).rejects.toMatchObject({ code: 'handoff_not_available' });
      expect(await attempts(canceled)).toEqual([]);
    });

    it('links the departure when there is one, also when the attempt is older, and accepts an order that left without a row', async () => {
      const early = await confirmed();
      await first(early);
      await depart(early);
      await expectStatus(code(early), 200);
      const [departure] = await rows('SELECT id FROM delivery_departures WHERE seller_order_id = $1', early);
      expect(await attempts(early)).toEqual([expect.objectContaining({ departure_id: departure.id, result: 'completed' })]);
      const legacy = await confirmed();
      await db.query('UPDATE seller_orders SET dispatched_at = $2, version = version + 1 WHERE id = $1', [legacy, sb.clock.now()]);
      const permissionId = await granted(legacy);
      await expectStatus(photo(legacy, { mediaId: upload(legacy), permissionId }), 200);
      expect(await attempts(legacy)).toEqual([expect.objectContaining({ departure_id: null, result: 'completed' })]);
    });

    it('keeps the photo and the permission of one attempt out of the next', async () => {
      const id = await onTheWay();
      const permissionId = await granted(id);
      const mediaId = upload(id);
      await expectStatus(photo(id, { mediaId, location: SITE }), 200);
      // Ticket 14 will resolve and open attempts; this stands in for it.
      await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2 WHERE seller_order_id = $1`, [id, sb.clock.now()]);
      expect((await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).code).toBe('no_open_attempt');
      sb.clock.advance(MIN);
      await db.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, created_at, updated_at)
        SELECT id, maker_id, market_id, 2, $2, $2 FROM seller_orders WHERE id = $1`, [id, sb.clock.now()]);
      expect((await refusal(photo(id, { mediaId, location: SITE }), 409)).code).toBe('photo_already_used');
      expect(await refusal(photo(id, { mediaId: upload(id), permissionId }), 409)).toMatchObject({ code: 'door_permission_not_usable', reason: 'earlier_attempt' });
      await expectNotCompleted(id);
    });

    /** A first delivery that failed, and a second one whose driver has just left. Part B of ticket 14 will do this. */
    async function secondAttempt(id: string) {
      await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2 WHERE seller_order_id = $1`, [id, sb.clock.now()]);
      sb.clock.advance(MIN);
      const created = sb.clock.now();
      sb.clock.advance(5 * MIN);
      const [departure] = await rows(`INSERT INTO delivery_departures (seller_order_id, maker_id, market_id, attempt, departed_at, actor_id, created_at)
        SELECT id, maker_id, market_id, 2, $2, $3, $2 FROM seller_orders WHERE id = $1 RETURNING id`, id, sb.clock.now(), P.makerA);
      await db.query(`INSERT INTO handoff_attempts (seller_order_id, maker_id, market_id, sequence, departure_id, created_at, updated_at)
        SELECT id, maker_id, market_id, 2, $3, $2, $2 FROM seller_orders WHERE id = $1`, [id, created, departure.id]);
    }

    it('approves a second delivery only with a photo of the second delivery', async () => {
      const id = await onTheWay();
      await expectStatus(forReview(id), 200);
      await secondAttempt(id);
      expect((await refusal(review(id), 409)).code).toBe('photo_too_old');
      await expectNotCompleted(id);
      sb.clock.advance(MIN);
      await expectStatus(forReview(id), 200);
      await expectStatus(review(id), 200);
      expect(await attempts(id)).toEqual([expect.objectContaining({ sequence: 1, result: 'failed' }), expect.objectContaining({ sequence: 2, result: 'completed' })]);
    });

    it('refuses a photo taken before the second departure, although the first was long ago', async () => {
      const id = await onTheWay();
      await expectStatus(forReview(id), 200);
      await secondAttempt(id);
      const before = upload(id, { uploadedAt: new Date(sb.clock.now().getTime() - MIN) });
      expect((await refusal(photo(id, { mediaId: before, location: SITE }), 409)).code).toBe('photo_too_old');
      await expectStatus(forReview(id), 200);
    });

    it('hands nothing over between two deliveries, and records no claim', async () => {
      const id = await onTheWay();
      await expectStatus(forReview(id), 200);
      await db.query(`UPDATE handoff_attempts SET result = 'failed', resolved_at = $2 WHERE seller_order_id = $1`, [id, sb.clock.now()]);
      const wrong = call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: '0000000' });
      for (const attempt of [code(id), wrong, confirm(id, P.buyer1), confirm(id, P.makerA), review(id)]) {
        expect((await refusal(attempt, 409)).code).toBe('no_open_attempt');
      }
      expect(await rows('SELECT 1 FROM handoff_confirmations WHERE seller_order_id = $1', id)).toEqual([]);
      expect(await rows('SELECT 1 FROM handoff_code_attempts WHERE seller_order_id = $1', id)).toEqual([]);
      await expectNotCompleted(id);
    });

    it.each([
      ['a dated delivery left at the door', true],
      ['a dated pickup finished with the code', false],
    ])('records the agreed window, so that %s still counts as complete for the maker', async (_name, delivery) => {
      const date = delivery ? '2027-01-13' : '2027-01-14';
      const id = await confirmed(await dated(date, delivery));
      const back = sb.clock.now();
      try {
        sb.clock.set(`${date}T20:00:00.000Z`); // inside the 14:00 to 18:00 window in New York
        if (delivery) {
          await depart(id);
          const permissionId = await granted(id);
          await expectStatus(photo(id, { mediaId: upload(id), permissionId }), 200);
        } else await expectStatus(code(id), 200);
        const decided = await withTx(db, (tx) => recordOutcome(tx, sb.clock, {
          schemaVersion: 1, sellerOrderId: id, eventId: randomUUID(), version: 1, decidedAt: sb.clock.now().toISOString(), evidenceRefs: ['synthetic'],
          responsibility: 'none', finding: { kind: 'delivered', provenMissing: 0, meaningful: true, materialDelay: false, replacement: 'none' },
        }));
        expect(decided.outcome).toBe('complete');
      } finally {
        sb.clock.set(back.toISOString());
      }
    });
  });

  describe('who can see the evidence', () => {
    let id: string;
    let mediaId: string;
    let proofId: string;
    const photoUrl = () => `/v1/orders/${id}/handoffs/proofs/${proofId}/photo`;
    const opsPhotoUrl = (query = '?purpose=checking%20the%20delivery') => `/v1/ops/orders/${id}/handoffs/proofs/${proofId}/photo${query}`;
    const views = (action: string) => rows('SELECT actor_id, reason, after FROM audit_events WHERE subject_id = $1 AND action = $2 ORDER BY at, id', id, action);
    beforeEach(async () => {
      id = await onTheWay();
      mediaId = upload(id);
      await expectStatus(photo(id, { mediaId, location: SITE }), 200);
      proofId = (await proofs(id))[0].id;
    });

    it('shows the photo to the customer and the maker, and never the location', async () => {
      for (const person of [P.buyer1, P.makerA]) {
        const seen = await view(id, person);
        expect(seen.headers['cache-control']).toBe('no-store');
        expect(seen.body.proofs).toEqual([{ proofId, purpose: 'delivery_review', submittedAt: sb.clock.now().toISOString() }]);
        expect(JSON.stringify(seen.body)).not.toMatch(new RegExp(`39\\.3|76\\.4|private/|${mediaId}`));
        const picture = await image(photoUrl(), person);
        expect(picture).toMatchObject({ status: 200, headers: { 'content-type': 'image/png', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
        expect(picture.bytes.equals(PNG)).toBe(true);
      }
    });

    it('answers everyone else as if nothing were there', async () => {
      const missing = await image(`/v1/orders/${randomUUID()}/handoffs/proofs/${proofId}/photo`, P.buyer2);
      for (const person of [P.makerB, P.buyer2, P.support, P.founderA]) {
        expect((await expectStatus(view(id, person), 404)).error.code).toBe('order_not_found');
        const refused = await image(photoUrl(), person);
        expect([refused.status, refused.text]).toEqual([404, missing.text]);
      }
      await expectStatus(view(id, null), 401);
      expect((await image(photoUrl(), null)).status).toBe(401);
      const other = await onTheWay();
      expect((await image(`/v1/orders/${other}/handoffs/proofs/${proofId}/photo`, P.buyer1)).status).toBe(404);
      for (const person of [P.makerA, P.makerB, P.buyer1, P.buyer2]) {
        expect((await expectStatus(evidence(id, person), 404)).error.code).toBe('order_not_found');
        expect((await image(opsPhotoUrl(), person)).status).toBe(404);
      }
      await expectStatus(evidence(id, null), 401);
      expect(await views('handoff.evidence_viewed')).toEqual([]);
    });

    it('shows support the location while the review is open, for a stated purpose, and logs every view', async () => {
      expect((await refusal(evidence(id, P.support, ''), 422)).code).toBe('purpose_required');
      expect((await image(opsPhotoUrl(''), P.support)).status).toBe(422);
      expect(await views('handoff.evidence_viewed')).toEqual([]);
      const seen = await expectStatus(evidence(id), 200);
      expect(seen).toMatchObject({ state: 'under_review', proofs: [{ proofId, purpose: 'delivery_review', location: SITE }] });
      expect(JSON.stringify(seen)).not.toMatch(new RegExp(`private/|${mediaId}`));
      await expectStatus(evidence(id), 200);
      expect((await image(opsPhotoUrl(), P.support)).bytes.equals(PNG)).toBe(true);
      const entry = { actor_id: P.support, reason: 'checking the delivery' };
      expect(await views('handoff.evidence_viewed')).toEqual([1, 2].map(() => ({ ...entry, after: { role: 'SUP', supportCaseId: null, proofs: 1, reports: 0, note: false } })));
      expect(await views('handoff.photo_viewed')).toEqual([{ ...entry, after: { role: 'SUP', supportCaseId: null, proofId } }]);
    });

    it('closes the review door with the review; afterwards support needs a case on that order', async () => {
      await expectStatus(review(id), 200);
      await expectStatus(evidence(id), 404);
      const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', id);
      const { caseId } = (await call(P.buyer1, 'POST', `/v1/orders/${id}/cases`, { issue: 'missing_item', lineIds: [line.id], statement: 'Synthetic report' })).body;
      expect(caseId).toBeTruthy();
      const query = (order: string) => `?purpose=missing%20item&supportCaseId=${order}`;
      expect((await expectStatus(evidence(id, P.support, query(caseId)), 200)).proofs).toHaveLength(1);
      await expectStatus(evidence(id, P.support, query(randomUUID())), 404);
      const other = await onTheWay();
      await expectStatus(evidence(other, P.support, query(caseId)), 404);
    });

    it('stays open when the customer tries to cancel, and closes when the maker cancels the order', async () => {
      const listed = async () => (await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${M.pilot}`), 200)).handoffReviews.some((row: Row) => row.sellerOrderId === id);
      expect((await expectStatus(cancel(id), 409)).error.code).toBe('cancel_needs_support'); // the maker says it was handed over (P03-12)
      await expectStatus(evidence(id), 200);
      expect(await listed()).toBe(true);
      await expectStatus(makerCancel(id), 200);
      expect(await listed()).toBe(false);
      expect((await rows('SELECT status FROM seller_orders WHERE id = $1', id))[0].status).toBe('canceled');
      expect((await expectStatus(evidence(id), 404)).error.code).toBe('order_not_found');
      expect((await image(opsPhotoUrl(), P.support)).status).toBe(404);
    });

    it('follows the case: open, closed and opened again', async () => {
      await expectStatus(review(id), 200);
      const caseId = await openCase(id);
      const query = `?purpose=missing%20item&supportCaseId=${caseId}`;
      const statuses = async () => [(await evidence(id, P.support, query)).status, (await image(opsPhotoUrl(query), P.support)).status, (await evidence(id, P.founderA, query)).status];
      expect(await statuses()).toEqual([200, 200, 200]);
      await act(caseId, P.founderB, 1, { type: 'decide', outcome: 'no_remedy' });
      expect(await statuses()).toEqual([200, 200, 200]);
      await act(caseId, P.support, 2, { type: 'close' });
      expect(await statuses()).toEqual([404, 404, 404]);
      expect((await evidence(id, P.support, query)).body.error.code).toBe('order_not_found');
      await act(caseId, P.founderB, 3, { type: 'reopen', evidence: [{ kind: 'record', reference: 'new-record' }] });
      expect(await statuses()).toEqual([200, 200, 200]);
    });

    it('sends no photo when the case closes, or the review ends, while the store is fetching it', async () => {
      const read = media.read.bind(media);
      const meanwhile = (work: () => Promise<unknown>) => vi.spyOn(media, 'read').mockImplementationOnce(async (ref) => { await work(); return read(ref); });
      meanwhile(() => expectStatus(review(id), 200));
      const ended = await image(opsPhotoUrl(), P.support);
      expect([ended.status, JSON.parse(ended.text).error.code]).toEqual([404, 'order_not_found']);
      const caseId = await openCase(id);
      await act(caseId, P.founderB, 1, { type: 'decide', outcome: 'no_remedy' });
      const url = opsPhotoUrl(`?purpose=missing%20item&supportCaseId=${caseId}`);
      meanwhile(() => act(caseId, P.support, 2, { type: 'close' }));
      expect((await image(url, P.support)).status).toBe(404);
      expect(await views('handoff.photo_viewed')).toHaveLength(2); // each request had passed the check and is on record
    });

    describe('through a case that a staff member opened or reopened', () => {
      const through = (caseId: string) => `?purpose=checking%20the%20delivery&supportCaseId=${caseId}`;
      const seen = async (person: string, caseId: string) => [(await evidence(id, person, through(caseId))).status, (await image(opsPhotoUrl(through(caseId)), person)).status];
      async function staffCase(person: string): Promise<string> {
        const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', id);
        return (await expectStatus(call(person, 'POST', `/v1/orders/${id}/cases`, { issue: 'safety', lineIds: [line.id], statement: 'Synthetic report' }), 201)).caseId;
      }
      const again = (n: string) => ({ type: 'reopen', evidence: [{ kind: 'record', reference: n }] });

      it.each([['OWN'], ['COMP']])('shows nothing to the %s who opened it, however many they open, and works for another', async (role) => {
        await holding(P.buyer2, [role], async () => {
          const mine = await staffCase(P.buyer2);
          expect(await seen(P.buyer2, mine)).toEqual([404, 404]);
          const second = await staffCase(P.buyer2);
          expect(await seen(P.buyer2, second)).toEqual([404, 404]);
          expect((await evidence(id, P.buyer2, through(mine))).body.error.code).toBe('order_not_found');
          expect(await seen(P.founderA, mine)).toEqual([200, 200]);
          expect(await seen(P.buyer2, await staffCase(P.founderA))).toEqual([200, 200]);
        });
        expect((await views('handoff.evidence_viewed')).map((v) => v.actor_id).sort()).toEqual([P.founderA, P.buyer2].sort()); // nobody else
      });

      it.each([
        ['the customer', P.buyer1],
        ['the maker', P.makerA],
      ])('works for staff when %s opened it', async (_name, party) => {
        expect(await seen(P.founderA, await staffCase(party))).toEqual([200, 200]);
      });

      it('does not let the person who opened it approve the photo', async () => {
        await staffCase(P.founderA);
        await staffCase(P.founderA);
        expect((await refusal(review(id, P.founderA), 403)).code).toBe('missing_grant');
        await expectNotCompleted(id);
        await staffCase(P.founderB);
        await expectStatus(review(id, P.founderA), 200);
        await expectOneCompletion(id, 'support_review');
      });

      it('leaves support its access without a case while the review is open', async () => {
        await staffCase(P.support);
        await expectStatus(evidence(id), 200);
        expect((await image(opsPhotoUrl(), P.support)).status).toBe(200);
        await expectStatus(review(id), 200);
      });

      it.each([['SUP'], ['LEAD'], ['OWN']])('shows nothing to the %s who reopened it, while others keep their access', async (role) => {
        await expectStatus(review(id), 200);
        const caseId = await openCase(id);
        await holding(P.buyer2, [role], async () => {
          expect(await seen(P.buyer2, caseId)).toEqual([200, 200]);
          await act(caseId, P.founderB, 1, { type: 'decide', outcome: 'no_remedy' });
          await act(caseId, P.support, 2, { type: 'close' });
          await act(caseId, P.buyer2, 3, again('first'));
          expect(await seen(P.buyer2, caseId)).toEqual([404, 404]);
          expect(await seen(P.support, caseId)).toEqual([200, 200]);
        });
      });

      it('remembers a reopening after the case was closed and opened again by someone else', async () => {
        await expectStatus(review(id), 200);
        const caseId = await openCase(id);
        await act(caseId, P.founderB, 1, { type: 'decide', outcome: 'no_remedy' });
        await act(caseId, P.support, 2, { type: 'close' });
        await act(caseId, P.support, 3, again('first'));
        await act(caseId, P.founderA, 4, { type: 'review', outcome: 'uphold' });
        await act(caseId, P.founderA, 5, { type: 'close' });
        await act(caseId, P.founderB, 6, again('second'));
        expect(await seen(P.support, caseId)).toEqual([404, 404]);
        expect(await seen(P.founderB, caseId)).toEqual([404, 404]);
        expect(await seen(P.founderA, caseId)).toEqual([200, 200]);
        // Another person's case still serves the person who reopened this one.
        expect(await seen(P.support, await openCase(id, 'visible_defect'))).toEqual([200, 200]);
      });
    });

    describe('while the access ends during the read', () => {
      /** Holds the evidence read just before it reads the proofs, makes the change, and lets it go on. */
      async function during(read: () => Promise<Result>, change: () => Promise<unknown>): Promise<Result> {
        const holder = await db.connect();
        let reading: Promise<Result>;
        try {
          await holder.query('BEGIN');
          await holder.query('LOCK TABLE handoff_proofs IN ACCESS EXCLUSIVE MODE');
          reading = read();
          void reading.catch(() => undefined);
          await vi.waitFor(async () => expect(await rows(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).toEqual([{ n: 1 }]), { timeout: 8000, interval: 20 });
          await change();
        } finally {
          await holder.query('ROLLBACK');
          holder.release();
        }
        return reading;
      }
      const revoke = (person: string) => db.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'fixture'
        WHERE person_id = $1 AND revoked_at IS NULL`, [person, sb.clock.now(), P.founderA]);
      const expectHidden = (seen: Result) => {
        expect([seen.status, seen.body.error?.code]).toEqual([404, 'order_not_found']);
        expect(JSON.stringify(seen.body)).not.toMatch(/39\.3|76\.4/);
      };

      it.each([
        ['the role is revoked', () => revoke(P.buyer2)],
        ['the maker cancels', () => expectStatus(makerCancel(id), 200)],
        ['the order is handed over', () => expectStatus(code(id), 200)],
      ])('gives no location when %s', async (_name, change) => {
        await holding(P.buyer2, ['SUP'], async () => {
          await expectStatus(evidence(id, P.buyer2), 200);
          expectHidden(await during(() => evidence(id, P.buyer2), change));
          expect(await views('handoff.evidence_viewed')).toHaveLength(2); // it had passed the check and is on record
        });
      });

      it('gives no location when the case closes', async () => {
        await expectStatus(review(id), 200);
        const caseId = await openCase(id);
        await act(caseId, P.founderB, 1, { type: 'decide', outcome: 'no_remedy' });
        const query = `?purpose=missing%20item&supportCaseId=${caseId}`;
        expectHidden(await during(() => evidence(id, P.support, query), () => act(caseId, P.founderB, 2, { type: 'close' })));
      });

      it('gives no picture when the role is revoked', async () => {
        await holding(P.buyer2, ['SUP'], async () => {
          media.duringRead = () => revoke(P.buyer2);
          expect((await image(opsPhotoUrl(), P.buyer2)).status).toBe(404);
        });
      });

      it('still answers when nothing changed', async () => {
        expect((await during(() => evidence(id), async () => undefined)).body.proofs).toEqual([expect.objectContaining({ location: SITE })]);
      });
    });

    it('lists the waiting reviews to support, with nothing private', async () => {
      await expectStatus(forReview(id), 200);
      const plain = await onTheWay();
      await expectStatus(askReview(plain), 200);
      const listed = await expectStatus(call(P.support, 'GET', `/v1/ops/handoff-reviews?marketId=${M.pilot}`), 200);
      expect(Object.keys(listed)).toEqual(['handoffReviews']);
      const mine = listed.handoffReviews.filter((row: Row) => [id, plain].includes(row.sellerOrderId));
      expect(mine).toEqual([
        { sellerOrderId: id, requestedAt: expect.any(String), photos: 2, attempt: { id: expect.any(String), sequence: 1, state: 'needs_decision', eligibleAt: null, result: null, fault: null, decision: 0, holdUntil: null, objectUntil: null,
          reports: { customer: 0, maker: 0 }, missing: ['notice', 'contact'] } }, { sellerOrderId: plain, requestedAt: expect.any(String), photos: 0 },
      ]);
      expect(JSON.stringify(listed)).not.toMatch(new RegExp(`39\\.3|76\\.4|private/|${mediaId}|${proofId}|${handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id)}`));
    });

    it('opens through a safety case to compliance and owners, not to support', async () => {
      await expectStatus(review(id), 200);
      const caseId = await openCase(id, 'safety');
      const query = `?purpose=safety%20check&supportCaseId=${caseId}`;
      await expectStatus(evidence(id, P.support, query), 404);
      await expectStatus(evidence(id, P.founderA, query), 200);
      await holding(P.buyer2, ['COMP'], () => expectStatus(evidence(id, P.buyer2, query), 200));
    });

    it('does not open for finance through a case that finance may read', async () => {
      await expectStatus(review(id), 200);
      const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id = $1', id);
      const { caseId } = (await call(P.buyer1, 'POST', `/v1/orders/${id}/cases`, { issue: 'missing_item', lineIds: [line.id], statement: 'Synthetic report' })).body;
      const query = `?purpose=missing%20item&supportCaseId=${caseId}`;
      const { rows: [grant] } = await db.query(
        `INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, 'FIN', $2, $3) RETURNING id`, [P.buyer2, M.pilot, sb.clock.now()]);
      try {
        await expectStatus(evidence(id, P.buyer2, query), 404);
        expect((await image(opsPhotoUrl(query), P.buyer2)).status).toBe(404);
        await expectStatus(evidence(id, P.support, query), 200);
      } finally {
        await db.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'fixture' WHERE id = $1`, [grant.id, sb.clock.now(), P.founderA]);
      }
    });

    it('does not open for finance, another market, or a party who also works in support', async () => {
      const grant = (person: string, role: string, market: string) => db.query(
        `INSERT INTO role_grants (person_id, role, market_id, granted_at) VALUES ($1, $2, $3, $4) RETURNING id`, [person, role, market, sb.clock.now()]).then((r) => r.rows[0].id);
      const ids = [await grant(P.makerB, 'SUP', M.london), await grant(P.buyer2, 'FIN', M.pilot), await grant(P.buyer1, 'SUP', M.pilot), await grant(P.makerA, 'SUP', M.pilot)];
      for (const person of [P.makerB, P.buyer2, P.buyer1, P.makerA]) await expectStatus(evidence(id, person), 404);
      await db.query(`UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = 'fixture' WHERE id = ANY($1::uuid[])`, [ids, sb.clock.now(), P.founderA]);
    });

    it.each([
      ['a JPEG', 'image/jpeg', 'ffd8ffe000104a464946'],
      ['a PNG', 'image/png', '89504e470d0a1a0a0000'],
      ['a WebP', 'image/webp', '524946460400000057454250'],
    ])('shows %s only as what it is', async (_name, contentType, hex) => {
      const bytes = Buffer.from(hex, 'hex');
      const answer = (type: string, value: Uint8Array) => { vi.spyOn(media, 'read').mockResolvedValueOnce({ contentType: type, bytes: value }); return image(photoUrl(), P.buyer1); };
      const shown = await answer(contentType, new Uint8Array(bytes));
      expect([shown.status, shown.headers['content-type'], shown.bytes.equals(bytes)]).toEqual([200, contentType, true]);
      for (const other of ['image/jpeg', 'image/png', 'image/webp', 'constructor'].filter((type) => type !== contentType)) expect((await answer(other, bytes)).status).toBe(503);
      expect((await answer(contentType, bytes.subarray(0, 2))).status).toBe(503);
      expect((await answer(contentType, Buffer.concat([Buffer.from('<'), bytes]))).status).toBe(503);
    });

    it('shows no picture over the size limit, and takes none as proof', async () => {
      expect(MAX_PICTURE_BYTES).toBe(10 * 1024 * 1024);
      for (const [size, status] of [[MAX_PICTURE_BYTES, 200], [MAX_PICTURE_BYTES + 1, 503]]) {
        const bytes = new Uint8Array(size);
        bytes.set(PNG);
        vi.spyOn(media, 'read').mockResolvedValueOnce({ contentType: 'image/png', bytes });
        expect((await image(photoUrl(), P.buyer1)).status).toBe(status);
      }
      const before = await proofs(id);
      for (const byteLength of [MAX_PICTURE_BYTES + 1, 0, 1.5, Number.NaN, undefined, '10']) {
        expect((await refusal(forReview(id, { mediaId: upload(id, { byteLength } as never) }), 503)).code).toBe('proof_media_unavailable');
      }
      expect(await proofs(id)).toEqual(before);
      await expectStatus(forReview(id, { mediaId: upload(id, { byteLength: MAX_PICTURE_BYTES }) }), 200);
    });

    it('cancels a call that takes too long, and only that', async () => {
      const signals: (AbortSignal | undefined)[] = [];
      const stuck = (_id: string, options?: { signal: AbortSignal }) => {
        signals.push(options?.signal);
        return new Promise<never>((_, reject) => { options?.signal.addEventListener('abort', () => reject(new Error('aborted private/synthetic'))); });
      };
      vi.spyOn(media, 'inspect').mockImplementationOnce(stuck);
      vi.spyOn(media, 'read').mockImplementationOnce(stuck);
      // Both at once, so the suite waits for the limit only one time.
      const [sent, picture] = await Promise.all([forReview(id), image(photoUrl(), P.buyer1)]);
      expect([sent.status, picture.status]).toEqual([503, 503]);
      expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
      const read = vi.spyOn(media, 'read');
      expect((await image(photoUrl(), P.buyer1)).status).toBe(200);
      expect(read.mock.lastCall?.[1]?.signal.aborted).toBe(false);
    }, 20_000);

    it('shows no picture that is not one, and none when the store is down', async () => {
      vi.spyOn(media, 'read').mockResolvedValueOnce({ contentType: 'text/html', bytes: Buffer.from('<script>') });
      expect((await image(photoUrl(), P.buyer1)).status).toBe(503);
      for (const answer of [{ contentType: 'image/png' }, { contentType: 'image/png', bytes: 'text' }, { contentType: 'image/png', bytes: Buffer.alloc(0) }, { bytes: PNG }]) {
        vi.spyOn(media, 'read').mockResolvedValueOnce(answer as never);
        expect((await image(photoUrl(), P.buyer1)).status).toBe(503);
      }
      media.outage = true;
      const down = await image(photoUrl(), P.buyer1);
      expect(down.status).toBe(503);
      expect(down.text).not.toContain('private/');
      delete (sb.deps as ProofDeps).proofMedia;
      expect((await image(photoUrl(), P.buyer1)).status).toBe(503);
    });

    it('keeps a receipt that nobody can test a guessed location against', async () => {
      const key = randomUUID();
      const body = { expectedVersion: await version(id), mediaId: upload(id), location: SITE };
      await expectStatus(call(P.makerA, 'POST', `/v1/orders/${id}/handoffs/photo`, body, key), 200);
      const [{ body_digest: kept }] = await rows('SELECT body_digest FROM commands WHERE idempotency_key = $1', key);
      const receipt = (value: unknown) => digest({ orderId: id, body: value });
      expect([receipt(body), receipt(digest(body))]).not.toContain(kept);
      expect(kept).toBe(receipt(submissionFingerprint(sb.deps.config.HANDOFF_CODE_SECRET, id, digest(body))));
    });

    it('leaves no media reference or location in receipts, audit, events or notifications', async () => {
      await expectStatus(evidence(id), 200);
      const permissionId = await granted(id);
      const second = upload(id);
      await expectStatus(photo(id, { mediaId: second, permissionId }), 200);
      const records = await rows(`SELECT 'command' AS kind, response::text AS text FROM commands
        UNION ALL SELECT 'audit', concat(before, after, reason) FROM audit_events
        UNION ALL SELECT 'outbox', payload::text FROM outbox
        UNION ALL SELECT 'notification', payload::text FROM notifications`);
      const leaked = records.filter((r) => new RegExp(`${mediaId}|${second}|private/synthetic|39\\.302155|76\\.441733`).test(r.text ?? ''));
      expect(leaked).toEqual([]);
    });
  });
});
