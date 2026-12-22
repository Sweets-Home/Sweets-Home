import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { api, createSandbox, placeConfirmedOrder, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as C, PRIVATE_PICKUP_MARKER, SANDBOX_IDS } from '../../src/sandbox/seed';
import { buildServer } from '../../src/server';
import { freshWorld } from '../helpers/sandbox';

const { people: P, markets: M } = SANDBOX_IDS;
const order = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const hour = 3_600_000;
const negative = { stars: 1, taste: 'Too sweet for me', packaging: 'Box intact', experience: 'دافئ' };
const hide = { expectedVersion: 1, action: 'hide', reasonCode: 'privacy', note: 'Restricted evidence' };

describe('P05-13 verified buyer reviews', () => {
  let sb: Sandbox;
  let pilot: Sandbox;
  let orderId: string;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const path = () => `/v1/orders/${orderId}/review`;
  const submit = (body: unknown = negative, actor: string | null = P.buyer1, key?: string) =>
    api(sb, actor, 'POST', path(), body, { idempotencyKey: key });
  const edit = (expectedVersion: number, key?: string) =>
    api(sb, P.buyer1, 'PUT', path(), { expectedVersion, stars: 3, experience: 'Revised opinion' }, { idempotencyKey: key });
  const receipt = (actor: string = P.buyer1) => api(sb, actor, 'GET', path());
  const list = (maker: string = C.makers.a, query = '') => api(sb, null, 'GET', `/v1/makers/${maker}/reviews${query}`);
  const history = (id: string, actor: string = P.founderA) => api(pilot, actor, 'GET', `/v1/ops/reviews/${id}/history`);
  const moderate = (id: string, body: object, actor: string = P.founderA, key?: string) =>
    api(pilot, actor, 'POST', `/v1/ops/reviews/${id}/moderate`, body, { idempotencyKey: key });
  const report = (id: string, key?: string) =>
    api(sb, P.makerA, 'POST', `/v1/reviews/${id}/report`, { expectedVersion: 1, reasonCode: 'privacy' }, { idempotencyKey: key });

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    pilot = await createSandbox({ pool: sb.deps.pool, clock: sb.clock, fake: sb.fake,
      config: { ...sb.deps.config, APP_ENV: 'sandbox' } });
    await setupPayment(sb, P.buyer1);
    orderId = await placeConfirmedOrder(sb, P.buyer1, order);
  });
  afterEach(async () => { await pilot?.app.close(); await sb?.app.close(); });

  async function complete() {
    const result = await api(sb, P.buyer1, 'GET', `/v1/orders/${orderId}/handoff-code`);
    expect(await api(sb, P.makerA, 'POST', `/v1/orders/${orderId}/handoffs/code`, { code: result.body.code }))
      .toMatchObject({ status: 200 });
  }

  async function publish(key?: string) {
    const res = await submit(negative, P.buyer1, key);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toEqual({ reviewId: expect.any(String), verified: true, version: 1 });
    return res.body.reviewId as string;
  }

  // Prove distinct transactions reached a real lock wait before releasing either device.
  async function blocked<T>(lock: string, id: string | null, fragment: string, run: () => Promise<T>, duringWait: () => void, count = 1) {
    const holder = await sb.deps.pool.connect();
    let pending: Promise<T> | undefined;
    try {
      await holder.query('BEGIN');
      await holder.query(lock, id === null ? [] : [id]);
      const { rows: [{ pid }] } = await holder.query('SELECT pg_backend_pid() AS pid');
      pending = run();
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const [wait] = await rows(`SELECT count(*) AS n, bool_or($1 = ANY(pg_blocking_pids(pid))) AS blocked
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE $2`,
        [pid, `%${fragment}%`]);
        if (wait.n >= count && wait.blocked) {
          duringWait();
          await holder.query('COMMIT');
          return await pending;
        }
        await delay(10);
      }
      throw new Error(`Expected ${count} session(s) waiting at ${fragment}`);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await pending?.catch(() => undefined);
    }
  }
  const orderLock = 'SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE';

  it('rejects uncompleted orders, anonymous callers, other buyers and maker impersonation', async () => {
    expect((await submit()).status).toBe(409);
    await complete();
    expect((await submit(negative, null)).status).toBe(401);
    for (const actor of [P.buyer2, P.makerA]) expect((await submit(negative, actor)).status).toBe(404);
    for (const identity of [{ verified: true }, { makerId: C.makers.b }, { customerId: P.buyer2 }, { state: 'hidden' }]) {
      expect((await submit({ ...negative, ...identity })).status).toBe(422);
    }
    expect(await rows('SELECT id FROM verified_reviews')).toEqual([]);
    await publish();
    expect((await receipt(P.buyer2)).status).toBe(404);
    expect((await receipt(P.makerA)).status).toBe(404);
    expect((await api(sb, P.buyer2, 'PUT', path(), { expectedVersion: 1, stars: 4 })).status).toBe(404);
  });

  it('accepts bounded plain text and integer stars, rejecting markup, private contacts and controls on create and edit', async () => {
    await complete();
    for (const stars of [0, 6, 2.5, '4', null]) expect((await submit({ stars })).status).toBe(422);
    for (const taste of ['   ', 'x'.repeat(2001), '<img src=x>', 'A\0B', 'A\u202eB', 'buyer@example.test',
      '＋１ (２０２) ５５５-０１００', '٢٠٢٥٥٥٠١٠٠', 'https://example.test/', 'www.example.test']) {
      expect((await submit({ stars: 4, taste })).status, taste).toBe(422);
    }
    expect((await submit({ stars: 5, packaging: 'x'.repeat(2000) })).status).toBe(201);
    expect((await api(sb, P.buyer1, 'PUT', path(), { expectedVersion: 1, stars: 4, experience: '<script>' })).status).toBe(422);
    expect((await receipt()).body).toMatchObject({ stars: 5, version: 1, packaging: 'x'.repeat(2000) });
  });

  it('rejects copied pickup details and street addresses without retaining or echoing them, including on edit', async () => {
    await complete();
    const [privateDetails] = await rows('SELECT kitchen_address FROM maker_private_details WHERE maker_id=$1', [C.makers.a]);
    const address = privateDetails.kitchen_address.line1;
    for (const input of [
      { experience: 'Picked up at ' + address },
      { packaging: PRIVATE_PICKUP_MARKER },
      { taste: 'Great but １７ Test Avenue was hard to find' },
      { experience: 'شارع المثال ١٢' },
      { packaging: 'sandbox private', experience: 'pickup' },
    ]) {
      const res = await submit({ stars: 1, ...input });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).not.toContain(Object.values(input)[0]);
    }
    expect(await rows('SELECT id FROM verified_reviews')).toEqual([]);
    await publish();
    await rows(`UPDATE maker_private_details SET pickup_instructions='Use the indigo gate',
      kitchen_address=jsonb_build_object('line1','Cedar Cottage') WHERE maker_id=$1`, [C.makers.a]);
    for (const experience of ['Use the INDIGO-gate!', 'We waited by Cedar Cottage']) {
      const res = await api(sb, P.buyer1, 'PUT', path(), { expectedVersion: 1, stars: 2, experience });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).not.toContain(experience);
    }
    // A maker cannot silence criticism by copying it into newer pickup instructions.
    sb.clock.advance(1);
    await rows('UPDATE maker_private_details SET pickup_instructions=$1, updated_at=$2 WHERE maker_id=$3',
      [negative.taste, sb.clock.now(), C.makers.a]);
    expect((await list()).body).toMatchObject({ reviews: [{ ...negative, version: 1 }] });
    expect(await rows('SELECT version FROM review_versions')).toEqual([{ version: 1 }]);
  });

  it('keeps stars but withholds unsafe imported text even when moderation is unavailable', async () => {
    await complete();
    await rows(`WITH stored AS (
      INSERT INTO verified_reviews (seller_order_id, customer_id, maker_id, market_id, stars, version, state,
        taste, packaging, experience, submitted_at, updated_at)
      SELECT id, customer_id, maker_id, market_id, 1, 1, 'published', '<img src=x>', $2, '1 Synthetic Way', completed_at, completed_at
      FROM seller_orders WHERE id=$1 RETURNING *
    ) INSERT INTO review_versions (review_id, version, actor_id, stars, state, taste, packaging, experience, at)
      SELECT id, version, customer_id, stars, state, taste, packaging, experience, submitted_at FROM stored`,
    [orderId, PRIVATE_PICKUP_MARKER]);
    const page = await list();
    expect(page.body).toMatchObject({ average: 1, reviews: [
      { verified: true, version: 1, stars: 1, taste: null, packaging: null, experience: null },
    ] });
    expect(JSON.stringify(page.body)).not.toMatch(/img|PRIVATE|Synthetic|kitchen|pickup/i);
  });

  it('preserves screened criticism when the maker copies it at the same instant, including after reinstatement', async () => {
    await complete();
    const id = await publish();
    await rows('UPDATE maker_private_details SET pickup_instructions=$1, updated_at=$2 WHERE maker_id=$3',
      [negative.taste, sb.clock.now(), C.makers.a]);
    expect((await list()).body).toMatchObject({ average: 1, reviews: [{ ...negative, version: 1 }] });
    expect((await moderate(id, hide)).status).toBe(200);
    expect((await list()).body.reviews).toEqual([]);
    expect((await moderate(id, { expectedVersion: 2, action: 'reinstate', reasonCode: 'cleared' })).status).toBe(200);
    expect((await list()).body).toMatchObject({ average: 1, reviews: [{ ...negative, version: 3 }] });
  });

  it('withholds imported kitchen text after an unrelated pickup change, even after reinstatement', async () => {
    await complete();
    await rows(`UPDATE maker_private_details SET kitchen_address=jsonb_build_object('line1','Cedar Cottage')
      WHERE maker_id=$1`, [C.makers.a]);
    const id = await publish();
    // An imported edit has no evidence of screening. A prior screened version cannot vouch for it.
    await rows(`WITH imported AS (
      UPDATE verified_reviews SET version=2, experience='I waited by Cedar Cottage' WHERE id=$1 RETURNING *
    ) INSERT INTO review_versions (review_id, version, actor_id, stars, state, taste, packaging, experience, at)
      SELECT id, version, customer_id, stars, state, taste, packaging, experience, updated_at FROM imported`, [id]);
    const withheld = async (version: number) => {
      const page = await list();
      expect(page.body).toMatchObject({ average: 1, reviews: [{ stars: 1, version, taste: null, packaging: null, experience: null }] });
      expect(JSON.stringify(page.body)).not.toContain('Cedar Cottage');
    };
    await withheld(2);
    sb.clock.advance(1);
    await rows("UPDATE maker_private_details SET pickup_instructions='Use the side gate', updated_at=$1 WHERE maker_id=$2",
      [sb.clock.now(), C.makers.a]);
    await withheld(2);
    expect((await moderate(id, { ...hide, expectedVersion: 2 })).status).toBe(200);
    expect((await moderate(id, { expectedVersion: 3, action: 'reinstate', reasonCode: 'cleared' })).status).toBe(200);
    await withheld(4);
    expect((await edit(4)).status).toBe(200);
    expect((await list()).body).toMatchObject({ reviews: [{ version: 5, experience: 'Revised opinion' }] });
  });

  it('serializes two devices with different payloads and refuses later duplicates', async () => {
    await complete();
    const results = await blocked(orderLock, orderId, 'seller_orders%FOR UPDATE',
      () => Promise.all([submit(), submit({ stars: 4 })]), () => {}, 2);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await submit({ stars: 5 })).status).toBe(409);
    expect(await rows('SELECT seller_order_id, customer_id, maker_id, version FROM verified_reviews'))
      .toEqual([{ seller_order_id: orderId, customer_id: P.buyer1, maker_id: C.makers.a, version: 1 }]);
    expect(await rows('SELECT version FROM review_versions')).toEqual([{ version: 1 }]);
  });

  it('measures 14 days from completion and 48 hours from the first submission, never from an edit', async () => {
    await complete();
    sb.clock.advance(14 * 24 * hour - 1);
    const reviewId = await publish();
    sb.clock.advance(47 * hour);
    expect((await edit(1)).body).toEqual({ reviewId, verified: true, version: 2 });
    expect((await edit(1)).status).toBe(409);
    sb.clock.advance(hour - 1);
    expect((await edit(2)).body).toEqual({ reviewId, verified: true, version: 3 });
    sb.clock.advance(1);
    expect((await edit(3)).status).toBe(409);
    sb.clock.advance(hour);
    expect((await edit(3)).status).toBe(409);
    expect((await receipt()).body).toMatchObject({ reviewId, version: 3, stars: 3, experience: 'Revised opinion' });
    expect(await rows('SELECT version, stars FROM review_versions ORDER BY version'))
      .toEqual([{ version: 1, stars: 1 }, { version: 2, stars: 3 }, { version: 3, stars: 3 }]);
  });

  it('checks the clock after waiting on the seller order, even exactly at the submission cutoff', async () => {
    await complete();
    sb.clock.advance(14 * 24 * hour - 1);
    const result = await blocked(orderLock, orderId, 'seller_orders%FOR UPDATE', () => submit(), () => sb.clock.advance(1));
    expect(result.status).toBe(409);
    sb.clock.advance(24 * hour);
    expect((await submit()).status).toBe(409);
    expect(await rows('SELECT id FROM verified_reviews')).toEqual([]);
  });

  it('counts current published opinions once and leaves fulfillment, tier and money records untouched', async () => {
    await complete();
    await rows(`INSERT INTO fulfillment_decisions (seller_order_id, maker_id, market_id, currency, version, producer,
      producer_event_id, clock_basis, responsibility, outcome, eligible, point_units, rule_version, measured_at, decided_at, recorded_at)
      SELECT id, maker_id, market_id, currency, 1, 'fixture', 'complete', 'agreed', 'none', 'complete', true, 10000,
        'D5', completed_at, completed_at, completed_at FROM seller_orders WHERE id=$1`, [orderId]);
    await rows(`INSERT INTO qualification_events (producer, producer_event_id, payload_digest, source_revision, seller_order_id,
      maker_id, market_id, currency, counts, retained_product_minor, reason, completed_at, occurred_at, recorded_at)
      SELECT 'fixture', 'retained', repeat('a',64), 1, id, maker_id, market_id, currency, true, net_product_minor,
        'retained', completed_at, completed_at, completed_at FROM seller_orders WHERE id=$1`, [orderId]);
    await rows(`INSERT INTO qualification_current SELECT seller_order_id, id, counts, recorded_at FROM qualification_events`);
    const baseline = () => rows(`SELECT (SELECT jsonb_agg(o ORDER BY id) FROM seller_orders o) AS orders,
      (SELECT jsonb_agg(j ORDER BY id) FROM journals j) AS ledger,
      (SELECT jsonb_agg(p ORDER BY id) FROM postings p) AS postings,
      (SELECT jsonb_agg(f ORDER BY id) FROM fulfillment_decisions f) AS performance,
      (SELECT jsonb_agg(q ORDER BY seller_order_id) FROM qualification_current q) AS tier,
      (SELECT count(*) FROM refunds) AS refunds, (SELECT count(*) FROM refund_reservations) AS reservations,
      (SELECT count(*) FROM support_cases) AS cases`);
    const before = await baseline();
    const id = await publish();
    const page = await list();
    expect(page.headers['cache-control']).toBe('no-store');
    expect(page.body).toEqual({ count: 1, starSum: 1, average: 1, reviews: [
      { ...negative, reviewId: id, version: 1, verified: true, submittedAt: sb.clock.now().toISOString() },
    ] });
    expect((await list(C.makers.b)).body).toEqual({ count: 0, starSum: 0, average: null, reviews: [] });
    expect(await baseline()).toEqual(before);
    expect((await edit(1)).status).toBe(200);
    expect((await list()).body).toMatchObject({ count: 1, starSum: 3, average: 3, reviews: [{ version: 2, stars: 3 }] });
    expect((await moderate(id, { ...hide, expectedVersion: 2 })).body).toEqual({ version: 3 });
    expect((await list()).body).toEqual({ count: 0, starSum: 0, average: null, reviews: [] });
    expect((await moderate(id, { expectedVersion: 3, action: 'reinstate', reasonCode: 'cleared' })).body).toEqual({ version: 4 });
    expect((await list()).body).toMatchObject({ count: 1, average: 3, reviews: [{ version: 4, experience: 'Revised opinion' }] });
    expect(await baseline()).toEqual(before);
    expect(await rows('SELECT aggregate_version, payload FROM outbox WHERE aggregate_id=$1 ORDER BY 1', [id]))
      .toEqual([1, 2, 3, 4].map(aggregate_version => ({ aggregate_version, payload: { makerId: C.makers.a } })));
  });

  it('keeps hidden text and private notes out of receipts, public pages, replays, audit and delivery channels', async () => {
    await complete();
    const id = await publish('device-one');
    expect((await edit(1, 'edit-on-device')).status).toBe(200);
    expect((await moderate(id, { ...hide, expectedVersion: 2 })).status).toBe(200);
    expect((await edit(3)).status).toBe(409);
    const owner = await receipt();
    expect(owner.body).toMatchObject({ reviewId: id, verified: true, version: 3, state: 'hidden' });
    const replays = [await submit(negative, P.buyer1, 'device-one'), await edit(1, 'edit-on-device')];
    for (const replay of replays) expect(replay.headers['idempotent-replayed']).toBe('true');
    for (const res of [owner, await list(), ...replays]) {
      expect(res.headers['cache-control']).toBe('no-store');
      expect(JSON.stringify(res.body)).not.toMatch(/Too sweet|Revised opinion|Restricted evidence|privacy/);
    }
    expect((await submit({ stars: 3 }, P.buyer1, 'device-one')).status).toBe(409);
    for (const table of ['commands', 'jobs', 'notifications', 'outbox', 'audit_events']) {
      expect(JSON.stringify(await rows(`SELECT * FROM ${table}`))).not.toMatch(/Too sweet|Revised opinion|Restricted evidence/);
    }
    const detail = await history(id);
    expect(detail.headers['cache-control']).toBe('no-store');
    expect(detail.body.versions).toMatchObject([
      { version: 1, actorId: P.buyer1, taste: negative.taste }, { version: 2, experience: 'Revised opinion' },
      { version: 3, actorId: P.founderA, state: 'hidden' },
    ]);
    expect(detail.body.events).toMatchObject([{ action: 'hide', priorVersion: 2, reasonCode: 'privacy', note: hide.note }]);
  });

  it('leaves criticism live on reports, tracks turnaround from each report and requires documented violations for removal', async () => {
    await complete();
    const id = await publish();
    sb.clock.advance(13 * hour);
    const first = await report(id, 'report-device');
    const dueAt = new Date(sb.clock.now().getTime() + 48 * hour).toISOString();
    expect(first.body).toMatchObject({ dueAt });
    expect((await report(id, 'report-device')).headers['idempotent-replayed']).toBe('true');
    sb.clock.advance(2 * hour);
    expect((await report(id)).status).toBe(201);
    expect((await list()).body).toMatchObject({ count: 1, average: 1, reviews: [{ ...negative }] });
    const removal = { expectedVersion: 1, action: 'remove', reasonCode: 'privacy' };
    for (const body of [removal, { ...removal, note: '   ' }, { ...removal, note: '...' },
      { ...removal, reasonCode: 'low_rating', note: 'Poor taste' },
      { ...hide, reasonCode: 'negative' }]) expect((await moderate(id, body)).status).toBe(422);
    sb.clock.advance(47 * hour);
    expect((await history(id)).body.events).toMatchObject([
      { action: 'report', dueAt, overdue: true }, { action: 'report', overdue: false },
    ]);
    expect((await moderate(id, { ...removal, note: 'Private contact in comment' })).body).toEqual({ version: 2 });
    expect((await history(id)).body.events).toMatchObject([
      { turnaroundMs: 49 * hour, overdue: true }, { turnaroundMs: 47 * hour, overdue: false },
      { action: 'remove', actorId: P.founderA, reasonCode: 'privacy', note: 'Private contact in comment' },
    ]);
    expect((await list()).body.reviews).toEqual([]);
    expect((await receipt()).body).toMatchObject({ state: 'removed', version: 2 });
    expect((await report(id)).status).toBe(404);
    expect(await rows(`SELECT actor_id, market_id, reason, before, after FROM audit_events
      WHERE action='review.remove' AND subject_id=$1`, [id])).toMatchObject([{
      actor_id: P.founderA, market_id: M.pilot, reason: 'privacy', before: { version: 1, state: 'published' },
      after: { version: 2, state: 'removed', grantId: expect.any(String) },
    }]);
  });
  it('registers moderation and history only on the unfenced fake sandbox', async () => {
    await complete();
    const id = await publish();
    const unavailable = async (server: Sandbox) => {
      expect((await api(server, P.founderA, 'GET', `/v1/ops/reviews/${id}/history`)).status).toBe(404);
      expect((await api(server, P.founderA, 'POST', `/v1/ops/reviews/${id}/moderate`, hide)).status).toBe(404);
    };
    await unavailable(sb);
    for (const overrides of [{ RESTORE_FENCE: '1' }, { PAYMENT_PROVIDER: 'stripe' }] as const) {
      const deps = { ...pilot.deps, config: { ...pilot.deps.config, ...overrides } };
      const app = await buildServer(deps);
      try { await unavailable({ ...pilot, deps, app }); } finally { await app.close(); }
    }
    expect((await history(id)).status).toBe(200);
    expect((await moderate(id, hide)).status).toBe(200);
    expect((await list()).body.reviews).toEqual([]);
  });

  it('enforces market and conflict-of-interest checks for history, moderation and command replay', async () => {
    await complete();
    const id = await publish();
    await rows(`INSERT INTO role_grants(person_id, role, market_id, granted_at) VALUES
      ($1,'OPS',$5,$6), ($2,'FIN',$4,$6), ($3,'OPS',$4,$6), ($7,'OPS',$4,$6)`,
    [P.buyer2, P.support, P.buyer1, M.pilot, M.london, sb.clock.now(), P.makerA]);
    const missing = randomUUID();
    for (const target of [missing, id]) {
      expect((await api(pilot, null, 'GET', `/v1/ops/reviews/${target}/history`)).status).toBe(401);
      expect((await api(pilot, null, 'POST', `/v1/ops/reviews/${target}/moderate`, hide)).status).toBe(401);
    }
    const undisclosed = async (actor: string, key?: string) => {
      const lookup = await history(missing, actor);
      const write = await moderate(missing, hide, actor, key);
      for (const response of [lookup, write, await history(id, actor), await moderate(id, hide, actor, key)]) {
        expect(response.status).toBe(404);
        expect(response.body).toEqual({ error: { code: 'review_not_found', messageKey: 'errors.review_not_found' } });
        expect(response.headers['idempotent-replayed']).toBeUndefined();
      }
    };
    for (const actor of [P.buyer2, P.support]) await undisclosed(actor);
    for (const actor of [P.buyer1, P.makerA]) {
      for (const response of [await history(id, actor), await moderate(id, hide, actor)]) {
        expect(response).toMatchObject({ status: 403, body: { error: { code: 'review_party' } } });
      }
    }
    const run = () => moderate(id, hide, P.founderA, 'moderator-device');
    expect((await run()).body).toEqual({ version: 2 });
    expect((await run()).headers['idempotent-replayed']).toBe('true');
    expect((await moderate(id, hide)).status).toBe(409);
    await rows(`UPDATE role_grants SET revoked_at=$1, revoked_by=$2, revoke_reason='fixture'
      WHERE person_id=$3 AND role='OPS'`, [sb.clock.now(), P.founderB, P.founderA]);
    await undisclosed(P.founderA, 'moderator-device');
    await rows("INSERT INTO role_grants(person_id, role, market_id, granted_at) VALUES ($1,'OPS',$2,$3)",
      [P.founderA, M.london, sb.clock.now()]);
    await undisclosed(P.founderA, 'moderator-device');
    await rows("INSERT INTO role_grants(person_id, role, market_id, granted_at) VALUES ($1,'OPS',$2,$3)",
      [P.founderA, M.pilot, sb.clock.now()]);
    expect((await history(id)).status).toBe(200);
    expect(await run()).toMatchObject({ status: 403, body: { error: { code: 'review_authority_changed' } } });
    expect(await rows('SELECT action FROM moderation_events')).toEqual([{ action: 'hide' }]);
  });

  it('rechecks expiry after the final replay evidence read', async () => {
    await complete();
    const id = await publish();
    const run = () => moderate(id, hide, P.founderA, 'moderator-device');
    expect((await run()).status).toBe(200);
    await rows("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OPS'",
      [new Date(sb.clock.now().getTime() + 1), P.founderA]);
    const result = await blocked('LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE', null, 'FROM audit_events',
      run, () => sb.clock.advance(1));
    expect(result).toMatchObject({ status: 404, body: { error: { code: 'review_not_found' } } });
    expect(result.body).not.toHaveProperty('version');
    expect(await rows('SELECT action FROM moderation_events')).toEqual([{ action: 'hide' }]);
  });

  it('rechecks the grant after a lock wait and rolls back moderation if it expires', async () => {
    await complete();
    const id = await publish();
    await rows("UPDATE role_grants SET expires_at=$1 WHERE person_id=$2 AND role='OPS'",
      [new Date(sb.clock.now().getTime() + 1), P.founderA]);
    const result = await blocked('SELECT id FROM verified_reviews WHERE id=$1 FOR UPDATE', id,
      'verified_reviews%FOR UPDATE', () => moderate(id, hide), () => sb.clock.advance(1));
    expect(result).toMatchObject({ status: 404, body: { error: { code: 'review_not_found' } } });
    expect((await list()).body).toMatchObject({ count: 1 });
    expect(await rows('SELECT action FROM moderation_events')).toEqual([]);
    expect(await rows("SELECT * FROM commands WHERE verb='review.moderate'")).toEqual([]);
  });
});
