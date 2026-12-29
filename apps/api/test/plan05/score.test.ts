import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool } from '../../src/db/pool';
import { recordOutcome, type OutcomeEvent } from '../../src/modules/operations/trust/outcomes';
import { score } from '../../src/modules/operations/trust/score';
import type { Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people, markets } = SANDBOX_IDS;
const scope = { makerId: CATALOG_IDS.makers.a, marketId: markets.pilot };
const day = 86_400_000;
const minute = 60_000;
const baseline = Date.parse('2026-12-07T15:00:00Z');
const at = (delta: number) => new Date(baseline + delta);
const delivered = { kind: 'delivered', provenMissing: 0, meaningful: true, materialDelay: false, replacement: 'none' } as const;
function event(sellerOrderId: string, patch: Partial<OutcomeEvent> = {}): OutcomeEvent {
  return { schemaVersion: 1, eventId: randomUUID(), sellerOrderId, version: 1, decidedAt: at(0).toISOString(),
    responsibility: 'none', evidenceRefs: [randomUUID()], finding: delivered, ...patch };
}

describe('P05-14 D5 outcomes and appeals', () => {
  let sb: Sandbox;
  let db: Pool;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: at(0).toISOString() }));
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });
  const apply = (input: OutcomeEvent) => withTx(db, tx => recordOutcome(tx, sb.clock, input));
  const read = (asOf = sb.clock.now()) => score(db, scope, asOf);

  // Synthetic Plan 03 schedules and proofs exercise the actual 027/029 tables.
  // The adjudication facts below stand in for a future authorized event producer.
  async function order(options: {
    canceled?: boolean; start?: number; end?: number; completed?: number; noProof?: boolean; noWindow?: boolean;
  } = {}) {
    const id = randomUUID();
    const completed = at(options.completed ?? 0);
    await db.query(`WITH session AS (
      INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,body_digest,payment_method_ref,
        basket_digest,basket_contents_digest,status,created_at)
      VALUES($1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$5) RETURNING *
    ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
      net_product_minor,service_fee_minor,total_minor,service_fee_bps,commission_bps,commission_minor,maker_payable_minor,
      pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at)
      SELECT $3,id,market_id,$4,customer_id,CASE WHEN $7 THEN 'canceled' ELSE 'completed' END,'succeeded','USD',
        100,6,106,600,1600,16,84,'fixture','{}',$5,$5,$5,CASE WHEN $7 THEN NULL ELSE $6::timestamptz END,$6 FROM session`,
    [people.buyer1, scope.marketId, id, scope.makerId, at(-3 * 60 * minute), completed, !!options.canceled]);
    if (!options.noWindow) await db.query(`INSERT INTO order_schedule_terms(seller_order_id,maker_id,market_id,policy_version,
      receiving_starts_at,receiving_ends_at,snapshot,created_at) VALUES($1,$2,$3,'fixture',$4,$5,'{}',$6)`,
    [id, scope.makerId, scope.marketId, at(options.start ?? -10_000), at(options.end ?? 1_000), at(-170 * minute)]);
    if (!options.canceled && !options.noProof) await db.query(`INSERT INTO handoffs(seller_order_id,method,actor_id,completed_at)
      VALUES($1,'code',$2,$3)`, [id, people.makerA, completed]);
    return id;
  }

  async function delivery(id: string, start: number, end: number) {
    await db.query("UPDATE seller_orders SET method='delivery',dispatched_at=$2 WHERE id=$1", [id, at(-150 * minute)]);
    await db.query(`INSERT INTO delivery_terms(seller_order_id,maker_id,market_id,customer_id,version,address_digest,
      currency,fee_minor,eta_starts_at,eta_ends_at,policy_version,erased_at,actor_id,created_at)
      SELECT id,maker_id,market_id,customer_id,1,repeat('a',64),currency,0,$2,$3,'fixture',$3,customer_id,confirmed_at
      FROM seller_orders WHERE id=$1`, [id, at(start), at(end)]);
  }

  // Pickup ends at 14:00. Delivery starts at 14:00 and ends at 14:30.
  async function noShow(options: {
    arrival?: number; ready?: number | null; notice?: number | null; contact?: boolean; site?: boolean;
    eligible?: number; resolved?: number; changed?: 'stale' | 'wrong-id' | 'current'; noBounds?: boolean; noArrival?: boolean;
  } = {}) {
    const isDelivery = options.arrival !== undefined;
    const start = (isDelivery ? -60 : -120) * minute;
    const end = (isDelivery ? -30 : -60) * minute;
    const id = await order({ canceled: true, start, end, noWindow: isDelivery });
    if (isDelivery) await delivery(id, start, end);
    const changedEnd = end + 5 * minute;
    let proposal: string | null = null;
    if (options.changed) {
      await response(id, 1, 'accept', end, changedEnd, -125 * minute, start);
      proposal = (await db.query('SELECT id FROM window_proposals WHERE seller_order_id=$1', [id])).rows[0].id;
    }
    const ready = options.ready === null ? null : at(options.ready ?? start);
    const notice = options.notice === null ? null : at(options.notice ?? options.arrival ?? start);
    const eligible = at(options.eligible ?? -30 * minute);
    const resolved = at(options.resolved ?? -30 * minute);
    const { rows: [attempt] } = await db.query(`INSERT INTO handoff_attempts(seller_order_id,maker_id,market_id,sequence,
      agreed_starts_at,agreed_ends_at,window_proposal_id,arrived_at,notified_at,contacted_at,site_verified,eligible_at,
      result,resolved_at,created_at,updated_at) VALUES($1,$2,$3,1,$4,$5,$6,$7,$8,$9,$10,$11,'no_show',$12,$13,$12)
      RETURNING id`, [id, scope.makerId, scope.marketId, options.noBounds ? null : at(start),
      options.noBounds ? null : at(options.changed && options.changed !== 'stale' ? changedEnd : end),
      options.changed === 'current' ? proposal : null, options.noArrival ? null : at(options.arrival ?? start),
      notice, options.contact === false ? null : eligible, options.site ?? true, eligible, resolved, at(-160 * minute)]);
    if (!isDelivery && ready) await db.query(`INSERT INTO attempt_events(attempt_id,seller_order_id,market_id,
      kind,evidence_id,occurred_at,actor_id,created_at) VALUES($1,$2,$3,'ready',gen_random_uuid(),$4,$5,$4)`,
    [attempt.id, id, scope.marketId, ready, people.makerA]);
    return event(id, { responsibility: 'customer', finding: { kind: 'no_show' } });
  }

  async function response(id: string, sequence: number, decision: 'accept' | 'reject', oldEnd: number, end: number,
    when: number, start = -10_000, offered = when - 10, newStart = start) {
    const { rows: [row] } = await db.query(`WITH proposal AS (
      INSERT INTO window_proposals(seller_order_id,maker_id,market_id,sequence,old_starts_at,old_ends_at,
        starts_at,ends_at,expires_at,actor_id,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$14,$7,$8,$9,$10) RETURNING *
    ) INSERT INTO window_responses(proposal_id,seller_order_id,market_id,customer_id,decision,decided_at,actor_id,created_at)
      SELECT id,seller_order_id,market_id,$11,$12,$13,$11,$13 FROM proposal RETURNING id`,
    [id, scope.makerId, scope.marketId, sequence, at(start), at(oldEnd), at(end), at(when + 50),
      people.makerA, at(offered), people.buyer1, decision, at(when), at(newStart)]);
    return row.id;
  }

  it('counts 19 full and one proven partial once, excludes unresolved fault, cancellations and verified no-shows, ignores taste', async () => {
    expect(await read()).toMatchObject({ eligible: 0, pointUnits: 0, successBps: null, reason: 'insufficient_history' });
    for (let i = 0; i < 19; i++) await apply(event(await order()));
    const id = await order();
    const partial = event(id, { responsibility: 'maker', finding: { ...delivered, provenMissing: 1 } });
    expect(await apply(partial)).toMatchObject({ outcome: 'one_missing_item', pointUnits: 7500 });
    expect(await apply(partial)).toMatchObject({ version: 1, replayed: true });
    await apply(event(await order(), { responsibility: 'unresolved' }));
    await apply(event(await order(), { responsibility: 'mixed' }));
    await apply(event(await order({ canceled: true }), { responsibility: 'customer', finding: { kind: 'customer_canceled' } }));
    await apply(await noShow());
    const result = await read();
    expect(result).toMatchObject({ eligible: 20, pointUnits: 197500, successBps: 9875,
      excluded: { unresolved: 1, mixed: 1, customer_canceled: 1, verified_no_show: 1 } });
    expect(result.effective).toHaveLength(24);
    expect((await score(db, { ...scope, makerId: CATALOG_IDS.makers.b }, at(0))).eligible).toBe(0);
    expect((await score(db, { ...scope, marketId: markets.london }, at(0))).eligible).toBe(0);
    await db.query(`WITH review AS (
      INSERT INTO verified_reviews(seller_order_id,customer_id,maker_id,market_id,version,stars,taste,state,submitted_at,updated_at)
      SELECT id,customer_id,maker_id,market_id,1,1,'Too sweet','published',completed_at,completed_at FROM seller_orders
      WHERE id=$1 RETURNING *
    ) INSERT INTO review_versions(review_id,version,stars,taste,state,actor_id,at)
      SELECT id,version,stars,taste,state,customer_id,submitted_at FROM review`, [id]);
    expect(await read()).toEqual(result);
    sb.clock.advance(1000);
    await apply(event(id, { version: 2, appealRef: 'reversal', decidedAt: sb.clock.now().toISOString() }));
    expect(await read()).toMatchObject({ eligible: 20, pointUnits: 200000, successBps: 10000 });
    expect(await read(at(0))).toEqual(result);
    expect((await db.query('SELECT count(*) FROM journals')).rows[0].count).toBe(0);
  }, 90_000);

  it('uses the latest mutual window at handoff, preserves refusals and does not penalize a refusal alone', async () => {
    const id = await order({ end: -1000 });
    const refusal = await response(id, 1, 'reject', -1000, -500, -5000);
    await response(id, 2, 'accept', -1000, -100, -4000);
    const last = await response(id, 3, 'accept', -100, 500, -3000);
    await response(id, 4, 'accept', 500, -50, 100);
    sb.clock.advance(500);
    const input = event(id, { finding: { ...delivered, replacement: 'agreed' }, decidedAt: at(500).toISOString() });
    expect(await apply(input)).toMatchObject({ outcome: 'agreed_replacement', pointUnits: 10000 });
    const { rows: [record] } = await db.query('SELECT * FROM fulfillment_decisions WHERE seller_order_id=$1', [id]);
    expect(record).toMatchObject({ window_ends_at: at(500), clock_basis: 'agreed', measured_at: at(0) });
    expect(record.evidence_refs).toEqual(expect.arrayContaining(['reject:' + refusal, 'accept:' + last]));
    expect((await db.query('SELECT receiving_ends_at FROM order_schedule_terms WHERE seller_order_id=$1', [id]))
      .rows[0].receiving_ends_at).toEqual(at(-1000));

    const failed = await order({ canceled: true, end: -10 });
    await response(failed, 1, 'reject', -10, 250, -1500);
    const claim = event(failed, { responsibility: 'maker', finding: { kind: 'failure' } });
    expect(await apply(claim)).toMatchObject({ outcome: 'pending_review', pointUnits: null });
    expect(await apply(event(failed, { version: 2, appealRef: 'adjudicated', responsibility: 'maker',
      finding: { kind: 'failure', missedAgreementRef: 'independent-proof' } })))
      .toMatchObject({ outcome: 'maker_failure', pointUnits: 0, eligible: true });
    expect(await read()).toMatchObject({ eligible: 2, pointUnits: 10000, successBps: 5000 });
  });

  // The order's window ended at 13:00. It was moved to 14:00 to 18:00 and handed over at 15:00.
  const ended = -120 * minute;
  async function moved(method: 'pickup' | 'delivery', offered: number) {
    const start = -170 * minute;
    const id = await order({ start, end: ended, noWindow: method === 'delivery' });
    if (method === 'delivery') await delivery(id, start, ended);
    await response(id, 1, 'accept', ended, 180 * minute, offered + 10, start, offered, -60 * minute);
    return id;
  }
  const late = { responsibility: 'maker', finding: { ...delivered, materialDelay: true } } as const;

  it.each(['pickup', 'delivery'] as const)('counts a %s as late when its new time was offered after the agreed one had ended', async method => {
    const id = await moved(method, ended + 30 * minute);
    const input = event(id, late);
    expect(await apply(input)).toMatchObject({ outcome: 'late_usable', pointUnits: 5000 });
    expect(await apply(input)).toMatchObject({ outcome: 'late_usable', version: 1, replayed: true });
    // An appeal reads the same history again.
    expect(await apply(event(id, { ...late, version: 2, appealRef: 'reviewed' }))).toMatchObject({ outcome: 'late_usable' });
    expect(await read()).toMatchObject({ eligible: 1, pointUnits: 5000 });
    // Without a proven material delay by the maker it waits for review. It is never complete.
    for (const patch of [{}, { finding: { ...delivered, replacement: 'agreed' } }, { ...late, responsibility: 'none' },
      { responsibility: 'maker', finding: { ...delivered, provenMissing: 1 } }] as Partial<OutcomeEvent>[]) {
      expect(await apply(event(await moved(method, ended + 1), patch)), JSON.stringify(patch))
        .toMatchObject({ outcome: 'pending_review', pointUnits: null });
    }
  });

  it.each(['pickup', 'delivery'] as const)('counts a %s as on time when its new time was offered up to the very end of the agreed one', async method => {
    for (const offered of [ended - 1, ended]) {
      expect(await apply(event(await moved(method, offered))), String(offered - ended)).toMatchObject({ outcome: 'complete', pointUnits: 10000 });
    }
    expect(await apply(event(await moved(method, ended + 1), late))).toMatchObject({ outcome: 'late_usable' });
  });

  it('keeps an order late when a later move was offered in time, and when only the last one was late', async () => {
    const first = await moved('pickup', ended + 1);
    await response(first, 2, 'accept', 180 * minute, 200 * minute, -100 * minute, -60 * minute);
    expect(await apply(event(first))).toMatchObject({ outcome: 'pending_review' });
    expect(await apply(event(first, { ...late, version: 2, appealRef: 'reviewed' }))).toMatchObject({ outcome: 'late_usable' });

    const last = await order({ start: -170 * minute, end: -160 * minute });
    await response(last, 1, 'accept', -160 * minute, ended, -165 * minute, -170 * minute);
    await response(last, 2, 'accept', ended, 180 * minute, ended + 11, -170 * minute, ended + 1, -60 * minute);
    expect(await apply(event(last, late))).toMatchObject({ outcome: 'late_usable' });
  });

  it.each(['pickup', 'delivery'] as const)('measures a second move of a %s against the window it replaced, not the first one', async method => {
    // Morning to afternoon in time, then another time after the morning had ended and before the afternoon did.
    const [morning, afternoon] = [[-170 * minute, -160 * minute], [-150 * minute, -100 * minute]];
    const id = await order({ start: morning[0], end: morning[1], noWindow: method === 'delivery' });
    if (method === 'delivery') await delivery(id, morning[0], morning[1]);
    await response(id, 1, 'accept', morning[1], afternoon[1], -164 * minute, morning[0], -165 * minute, afternoon[0]);
    await response(id, 2, 'accept', afternoon[1], 180 * minute, -129 * minute, afternoon[0], -130 * minute, -60 * minute);
    expect(await apply(event(id))).toMatchObject({ outcome: 'complete', pointUnits: 10000 });
  });

  it('never stacks deductions and holds missing evidence or contradictory responsibility for review', async () => {
    for (const [missing, late, outcome] of [[2, false, 'multiple_missing_items'], [0, true, 'late_usable'],
      [1, true, 'late_usable']] as const) {
      const id = await order({ end: late ? -1 : 100 });
      const finding = { ...delivered, provenMissing: missing, materialDelay: late };
      expect(await apply(event(id, { responsibility: 'maker', finding }))).toMatchObject({ outcome, pointUnits: 5000 });
    }
    const pending = [
      event(await order({ noProof: true })), event(await order({ noWindow: true })),
      event(await order({ end: -1 })), event(await order(), { responsibility: 'customer' }),
      event(await order(), { finding: { ...delivered, replacement: 'unverified' } }),
      event(await order(), { responsibility: 'maker', finding: { ...delivered, provenMissing: 1, meaningful: false } }),
      event(await order({ canceled: true }), { responsibility: 'customer', finding: { kind: 'no_show' } }),
      event(await order({ canceled: true }), { finding: delivered }),
    ];
    for (const input of pending) expect(await apply(input)).toMatchObject({ outcome: 'pending_review', eligible: false });
    expect(await read()).toMatchObject({ pointUnits: 15000, eligible: 3, excluded: { unresolved: pending.length } });
  });

  it('reads the accepted delivery window without needing a pickup schedule or address', async () => {
    const id = await order({ noWindow: true });
    await db.query("UPDATE seller_orders SET method='delivery',dispatched_at=$2 WHERE id=$1", [id, at(-1500)]);
    await db.query(`INSERT INTO delivery_terms(seller_order_id,maker_id,market_id,customer_id,version,address_digest,
      currency,fee_minor,eta_starts_at,eta_ends_at,policy_version,erased_at,actor_id,created_at)
      SELECT id,maker_id,market_id,customer_id,1,repeat('a',64),currency,0,$2,$3,'fixture',$3,customer_id,confirmed_at
      FROM seller_orders WHERE id=$1`, [id, at(-1000), at(0)]);
    expect(await apply(event(id))).toMatchObject({ outcome: 'complete', pointUnits: 10000 });
    expect((await read()).effective).toMatchObject([{ clockBasis: 'original' }]);
  });

  it('records a pre-confirmation buyer cancellation as excluded without requiring a handoff', async () => {
    const id = await order({ canceled: true, noWindow: true });
    await db.query(`UPDATE seller_orders SET confirmed_at=NULL, payment_status='none', cancel_reason='customer_free_cancel'
      WHERE id=$1`, [id]);
    await apply(event(id, { responsibility: 'customer', finding: { kind: 'customer_canceled' } }));
    expect(await read()).toMatchObject({ eligible: 0, excluded: { customer_canceled: 1 } });
  });

  it('does not trust a no-show resolved after the decision or an unknown event schema', async () => {
    const absent = await noShow({ resolved: 1 });
    await expect(apply({ ...absent, schemaVersion: 2 } as unknown as OutcomeEvent)).rejects.toThrow();
    expect(await apply(absent)).toMatchObject({ outcome: 'pending_review', pointUnits: null });
  });

  it('rechecks pickup no-show readiness, evidence, active proposal and the exact end plus 30 minutes', async () => {
    const eligible = -30 * minute;
    const revised = eligible + 5 * minute;
    for (const bad of [
      { eligible: eligible - 1000, resolved: eligible - 1000 }, { resolved: eligible - 1000 },
      { eligible: eligible - 1000 }, { eligible: -61 * minute, resolved: -61 * minute },
      { noBounds: true }, { ready: null }, { ready: -59 * minute, notice: -59 * minute },
      { notice: null }, { contact: false }, { site: false }, { changed: 'stale' },
      { changed: 'wrong-id', eligible: revised, resolved: revised }, { changed: 'current' },
    ] as const) {
      expect(await apply(await noShow(bad)), JSON.stringify(bad)).toMatchObject({ outcome: 'pending_review', eligible: false });
    }
    expect(await apply(await noShow({ noArrival: true }))).toMatchObject({ outcome: 'verified_no_show' });
    expect(await apply(await noShow({ changed: 'current', eligible: revised, resolved: revised })))
      .toMatchObject({ outcome: 'verified_no_show' });
  });

  it('rechecks delivery no-show at the later of verified arrival and agreed start plus 10 minutes', async () => {
    for (const [arrival, eligible] of [[-70 * minute, -50 * minute], [-53 * minute, -43 * minute]]) {
      for (const bad of [{ eligible: eligible - 1000, resolved: eligible - 1000 }, { resolved: eligible - 1000 },
        { site: false }, { contact: false }, { notice: null }, { noArrival: true }]) {
        expect(await apply(await noShow({ arrival, eligible, resolved: eligible, ...bad })), JSON.stringify(bad))
          .toMatchObject({ outcome: 'pending_review' });
      }
      expect(await apply(await noShow({ arrival, eligible, resolved: eligible }))).toMatchObject({ outcome: 'verified_no_show' });
    }
    expect(await apply(await noShow({ arrival: -29 * minute, eligible: -19 * minute, resolved: -19 * minute })))
      .toMatchObject({ outcome: 'pending_review' });
  });

  async function retry(problem?: 'split' | 'missing' | 'rejected' | 'expired' | 'late' | 'fee' | 'bounds'
    | 'open' | 'missing-attempt' | 'wrong-time' | 'gap' | 'stale', offer?: 'accept' | 'reject') {
    const id = await order({ noWindow: true, completed: -5 * minute });
    // With an offer: the agreed window ended at 13:00, and another time was offered one minute later.
    const agreed = offer ? [-150, -120] : [-120, -60];
    await delivery(id, agreed[0] * minute, agreed[1] * minute);
    if (offer) await response(id, 1, offer, -120 * minute, -60 * minute, -118 * minute, -150 * minute, -119 * minute, -117 * minute);
    const proposal = offer === 'accept' ? (await db.query('SELECT id FROM window_proposals WHERE seller_order_id=$1', [id])).rows[0].id : null;
    if (proposal) agreed.splice(0, 2, -117, -60);
    const { rows: [first] } = await db.query(`INSERT INTO handoff_attempts(seller_order_id,maker_id,market_id,sequence,
      agreed_starts_at,agreed_ends_at,result,resolved_at,created_at,updated_at,window_proposal_id)
      VALUES($1,$2,$3,1,$4,$5,'failed',$7,$6,$7,$8) RETURNING id`,
    [id, scope.makerId, scope.marketId, at(agreed[0] * minute), at(agreed[1] * minute), at((offer ? -116 : -165) * minute),
      at(-60 * minute), proposal]);
    const { rows: [terms] } = await db.query(`INSERT INTO redelivery_terms(attempt_id,seller_order_id,maker_id,market_id,
      version,currency,fee_minor,starts_at,ends_at,terms_digest,policy_version,expires_at,actor_id,created_at)
      VALUES($1,$2,$3,$4,1,'USD',$5,$6,$7,repeat('a',64),'fixture',$8,$9,$10) RETURNING id`,
    [first.id, id, scope.makerId, scope.marketId, problem === 'fee' ? 10 : 0, at(-30 * minute), at(0),
      at((problem === 'expired' ? -50 : -41) * minute), people.makerA, at(-55 * minute)]);
    if (problem === 'split' || problem === 'stale') await db.query(`INSERT INTO redelivery_terms(attempt_id,seller_order_id,
      maker_id,market_id,version,currency,fee_minor,starts_at,ends_at,terms_digest,policy_version,actor_id,created_at)
      SELECT attempt_id,seller_order_id,maker_id,market_id,2,currency,0,starts_at,$2,repeat('b',64),policy_version,actor_id,$3
      FROM redelivery_terms WHERE id=$1`, [terms.id, at(5 * minute), at(-54 * minute)]);
    const votes: string[] = [];
    for (const party of ['maker', 'customer'] as const) {
      const buyer = party === 'customer';
      if (buyer && problem === 'missing') continue;
      const { rows: [vote] } = await db.query(`INSERT INTO redelivery_votes(attempt_id,seller_order_id,market_id,
        terms_version,party,decision,decided_at,actor_id,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [first.id, id, scope.marketId, buyer && problem === 'split' ? 2 : 1, party,
        buyer && problem === 'rejected' ? 'reject' : 'approve', at(-50 * minute), buyer ? people.buyer1 : people.makerA,
        at((buyer && problem === 'late' ? -39 : -50) * minute)]);
      votes.push(vote.id);
    }
    if (problem !== 'missing-attempt') await db.query(`INSERT INTO handoff_attempts(seller_order_id,maker_id,market_id,
      sequence,agreed_starts_at,agreed_ends_at,result,resolved_at,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, scope.makerId, scope.marketId, problem === 'gap' ? 3 : 2, at(-30 * minute), at(problem === 'bounds' ? 1000 : 0),
      problem === 'open' ? null : 'completed', problem === 'open' ? null : at((problem === 'wrong-time' ? -6 : -5) * minute),
      at(-40 * minute), at(-5 * minute)]);
    return { id, terms: terms.id, votes };
  }

  it('uses the jointly approved retry window for the active attempt and keeps its evidence through appeal', async () => {
    const { id, terms, votes } = await retry();
    expect(await apply(event(id))).toMatchObject({ outcome: 'complete', pointUnits: 10000 });
    const { rows: [record] } = await db.query('SELECT * FROM fulfillment_decisions WHERE seller_order_id=$1', [id]);
    expect(record).toMatchObject({ window_starts_at: at(-30 * minute), window_ends_at: at(0),
      clock_basis: 'agreed', measured_at: at(-5 * minute) });
    expect(record.evidence_refs).toEqual(expect.arrayContaining(['redelivery:' + terms, ...votes.map(id => 'vote:' + id)]));
    await apply(event(id, { version: 2, appealRef: 'confirmed' }));
    expect(await read()).toMatchObject({ eligible: 1, pointUnits: 10000 });
  });

  it('keeps an order late through a second attempt, and does not make a refused late offer count', async () => {
    const { id } = await retry(undefined, 'accept');
    expect(await apply(event(id, late))).toMatchObject({ outcome: 'late_usable', pointUnits: 5000 });
    expect(await apply(event((await retry(undefined, 'reject')).id))).toMatchObject({ outcome: 'complete', pointUnits: 10000 });
  });

  it('holds contradictory retry histories for review even when the original deadline would imply maker lateness', async () => {
    for (const problem of ['split', 'missing', 'rejected', 'expired', 'late', 'fee', 'bounds', 'open',
      'missing-attempt', 'wrong-time', 'gap', 'stale'] as const) {
      const { id } = await retry(problem);
      expect(await apply(event(id, { responsibility: 'maker', finding: { ...delivered, materialDelay: true } })), problem)
        .toMatchObject({ outcome: 'pending_review', pointUnits: null });
    }
  });

  it('keeps original measurement across delayed appeals, strict replay and exact 90-day expiry', async () => {
    const id = await order();
    const original = event(id, { responsibility: 'maker', finding: { ...delivered, provenMissing: 1 } });
    const appeal = event(id, { version: 2, appealRef: 'reviewed', decidedAt: at(day).toISOString() });
    const next = event(id, { version: 3, appealRef: 'open', responsibility: 'mixed', decidedAt: at(3 * day).toISOString() });
    await apply(original);
    await expect(apply(appeal)).rejects.toMatchObject({ code: 'outcome_time_invalid' });
    sb.clock.advance(3 * day);
    await expect(apply(next)).rejects.toMatchObject({ code: 'outcome_version_conflict' });
    await apply(appeal);
    expect(await read(at(2 * day))).toMatchObject({ pointUnits: 7500, eligible: 1 });
    expect(await read()).toMatchObject({ pointUnits: 10000, nextExpiryAt: at(90 * day) });
    await expect(apply({ ...next, decidedAt: at(0).toISOString() })).rejects.toMatchObject({ code: 'outcome_time_invalid' });
    await apply(next);
    expect(await read()).toMatchObject({ eligible: 0, successBps: null, excluded: { mixed: 1 },
      effective: [{ version: 3, outcome: 'pending_review', measuredAt: at(0) }] });
    expect(await apply(appeal)).toMatchObject({ replayed: true, version: 2 });
    await expect(apply({ ...appeal, evidenceRefs: ['changed'] })).rejects.toMatchObject({ code: 'outcome_event_conflict' });
    await expect(apply({ ...appeal, eventId: randomUUID() })).rejects.toMatchObject({ code: 'outcome_version_conflict' });
    await expect(apply({ ...original, sellerOrderId: await order() })).rejects.toMatchObject({ code: 'outcome_event_conflict' });
    sb.clock.advance(88 * day);
    await apply(event(id, { version: 4, appealRef: 'resolved', decidedAt: sb.clock.now().toISOString() }));
    expect((await read(at(90 * day - 1))).effective).toHaveLength(1);
    for (const asOf of [at(90 * day), sb.clock.now()]) {
      expect(await read(asOf)).toMatchObject({ eligible: 0, effective: [], nextExpiryAt: null });
    }
    const history = await db.query('SELECT version,measured_at FROM fulfillment_decisions WHERE seller_order_id=$1 ORDER BY version', [id]);
    expect(history.rows).toEqual([1, 2, 3, 4].map(version => ({ version, measured_at: at(0) })));
  });

  it('returns exact numerator and denominator even when display basis points truncate', async () => {
    for (let i = 0; i < 2; i++) await apply(event(await order()));
    await apply(event(await order({ canceled: true }), { responsibility: 'maker', finding: { kind: 'failure' } }));
    expect(await read()).toMatchObject({ pointUnits: 20000, eligible: 3, successBps: 6666 });
    expect(await read(at(-1))).toMatchObject({ eligible: 0, successBps: null });
  });

  it('serializes two writers behind the seller order lock and publishes one decision, audit and refresh per version', async () => {
    const id = await order();
    const input = event(id);
    const holder = await db.connect();
    const first = await db.connect();
    const second = await db.connect();
    const observer = await db.connect();
    const write = async (tx: typeof first, value: OutcomeEvent) => {
      await tx.query('BEGIN');
      try {
        const receipt = await recordOutcome(tx, sb.clock, value);
        await tx.query('COMMIT');
        return receipt;
      } catch (error) {
        await tx.query('ROLLBACK');
        throw error;
      }
    };
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [id]);
      const pids = await Promise.all([first, second].map(async tx => (await tx.query('SELECT pg_backend_pid() pid')).rows[0].pid));
      const pending = Promise.all([write(first, input), write(second, input)]);
      const until = Date.now() + 5000;
      let waiting = 0;
      while (Date.now() < until) {
        const { rows: [row] } = await observer.query(`SELECT count(*) AS n FROM pg_stat_activity
          WHERE pid=ANY($1) AND wait_event_type='Lock' AND query ILIKE '%seller_orders%FOR UPDATE%'`, [pids]);
        waiting = row.n;
        if (waiting === 2) break;
        await delay(10);
      }
      await holder.query('COMMIT');
      const receipts = await pending;
      expect(waiting).toBe(2);
      expect(receipts.map(r => r.replayed).sort()).toEqual([false, true]);
      const appeal = event(id, { version: 2, appealRef: 'confirmed' });
      const race = await Promise.allSettled([write(first, appeal), write(second, { ...appeal, eventId: randomUUID() })]);
      expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(race.find(r => r.status === 'rejected')).toMatchObject({ reason: { code: 'outcome_version_conflict' } });
      expect((await observer.query('SELECT count(*) AS n FROM fulfillment_decisions')).rows[0].n).toBe(2);
      expect((await observer.query("SELECT count(*) AS n FROM audit_events WHERE action='fulfillment.decided'")).rows[0].n).toBe(2);
      expect((await observer.query("SELECT aggregate_version,payload FROM outbox WHERE event_type='fulfillment.score_changed' ORDER BY 1"))
        .rows).toEqual([1, 2].map(aggregate_version => ({ aggregate_version, payload: { makerId: scope.makerId } })));
    } finally {
      await holder.query('ROLLBACK');
      for (const tx of [holder, first, second, observer]) tx.release();
    }
  });
});
