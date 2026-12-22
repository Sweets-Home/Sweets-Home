import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAKER_RATE_SCHEDULE_VERSION } from '@sah/domain';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { getOrder, lockOrder, updateOrder, writeConfirmationSplit, type OrderRow } from '../../src/modules/orders/repo';
import { reviewAcquisition } from '../../src/modules/identity/acquisition';
import { allocateMissing } from '../../src/modules/operations/partial-refunds/allocation';
import { prepareAttempt } from '../../src/modules/payments/attempts';
import { accept, checkout, releaseToMaker, setupPayment, type Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS as catalog, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const makerId = catalog.makers.a;

describe('P05-06A locked confirmation writer', () => {
  let sb: Sandbox;
  let db: Pool;
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const snapshots = () => rows('SELECT * FROM commission_snapshots');
  beforeEach(async () => {
    ({ sb } = await freshWorld());
    db = sb.deps.pool;
  });
  afterEach(async () => { await sb?.app.close(); });

  async function accepted() {
    await setupPayment(sb, p.buyer1);
    const checkoutResult = await checkout(sb, p.buyer1, { sellers: [{ makerId, expectedTotalMinor: 5936, lines: [
      { listingVersionId: catalog.versions.brownies, quantity: 1 },
      { listingVersionId: catalog.versions.maamoul, quantity: 2 },
    ] }] });
    const id: string = checkoutResult.body.orders[0].sellerOrderId;
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    const order = await getOrder(db, id);
    const at = sb.clock.now();
    const attempt = await withTx(db, tx => prepareAttempt(tx, {
      orderId: id, operationId: order.paymentOperationId!, attemptNo: 1, predecessorId: null, now: at,
    }, sb.deps));
    if (!attempt) throw new Error('expected a prepared attempt');
    const [plan] = await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,
      plan,effective_from,recorded_at) VALUES('fixture','basic','plan',1,$1,'basic',$2,$2) RETURNING id`, [makerId, at]);
    const [policy] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,author_id,reason,created_at)
      VALUES('global','global',1,3,5,'2026-12-07T05:00:00Z','America/New_York',$1,'fixture','2026-12-01T00:00:00Z') RETURNING id`,
    [p.founderA]);
    const decision = { attemptId: attempt.id, at, plan: 'basic', entitlementId: plan.id as string,
      policyId: policy.id as string, source: 'marketplace', bps: 1600 } as const;
    return { order, decision };
  }

  // Stand in only for the already verified success branch of onChargeSucceeded. No provider dispatch.
  async function succeeded(tx: Tx, order: OrderRow, attemptId: string) {
    await lockOrder(tx, order.id);
    await tx.query(`UPDATE payment_attempts SET status='succeeded',provider_object_id=$2,dispatched_at=$3,
      resolved_at=$3,updated_at=$3 WHERE id=$1`, [attemptId, 'fake-' + attemptId, sb.clock.now()]);
  }

  it('refuses a second confirmation even with the latest version and keeps monetary fields out of updateOrder', async () => {
    const { order, decision } = await accepted();
    const result = await withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      return writeConfirmationSplit(tx, order, decision);
    });
    expect(result.order).toMatchObject({ version: order.version + 1, status: 'confirmed', paymentStatus: 'succeeded',
      confirmedAt: decision.at, commissionBps: 1600, commissionMinor: 896, makerPayableMinor: 4704 });
    await expect(withTx(db, tx => writeConfirmationSplit(tx, result.order, decision))).rejects.toThrow(/not_confirmable/);
    for (const key of ['commission_bps', 'commission_minor', 'maker_payable_minor']) {
      await expect(withTx(db, tx => updateOrder(tx, order.id, { [key]: 0 }))).rejects.toThrow(/not updatable/);
    }
    expect(await snapshots()).toHaveLength(1);
    expect(await getOrder(db, order.id)).toEqual(result.order);
  });

  it('refuses a stale accepted version before mutating the order or storing a split', async () => {
    const { order, decision } = await accepted();
    const current = await withTx(db, tx => updateOrder(tx, order.id, { payment_status: 'unknown' }));
    await expect(withTx(db, async tx => {
      await succeeded(tx, current, decision.attemptId);
      await writeConfirmationSplit(tx, order, decision);
    })).rejects.toThrow(/stale_version/);
    expect(await snapshots()).toEqual([]);
    expect(await getOrder(db, order.id)).toEqual(current);
  });

  async function acquisition(buyer: string = p.buyer1) {
    const at = new Date('2026-12-06T15:00:00Z');
    return withTx(db, async tx => {
      const { rows: [pair] } = await tx.query<{ id: string }>(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), context AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM context RETURNING id`, [makerId, p.makerA, at, buyer]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES ($1,1,'acquired',$2,$3,$4)`, [pair.id, makerId, buyer, at]);
      await tx.query('INSERT INTO acquisition_accounts VALUES ($1,$2,1)', [pair.id, buyer]);
      return { source: 'acquired', bps: 800, acquisitionId: pair.id, acquisitionVersion: 1, milestoneId: null } as const;
    });
  }

  it('freezes the acquired split, retains the signed offer and line estimates, and refunds at the confirmed rate', async () => {
    const pair = await acquisition();
    const { order, decision } = await accepted();
    const offer = () => rows('SELECT terms,digest FROM checkout_offers WHERE consumed_session_id=$1', [order.sessionId]);
    const originals = () => rows('SELECT * FROM item_snapshots WHERE seller_order_id=$1 ORDER BY listing_id', [order.id]);
    const before = await offer();
    expect(before).toHaveLength(1);
    const items = await originals();
    expect(items.map(i => i.commission_minor)).toEqual([320, 576]);
    const result = await withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      return writeConfirmationSplit(tx, order, { ...decision, ...pair });
    });
    expect(result.order).toEqual({ ...order, version: order.version + 1, status: 'confirmed', paymentStatus: 'succeeded',
      confirmedAt: decision.at, commissionBps: 800, commissionMinor: 448, makerPayableMinor: 5152 });
    expect(await snapshots()).toMatchObject([{ id: result.snapshotId, seller_order_id: order.id,
      maker_id: makerId, market_id: pilot, customer_id: p.buyer1, currency: 'USD', source: 'acquired',
      applied_bps: 800, basis_minor: 5600, commission_minor: 448, maker_payable_minor: 5152,
      estimate_bps: 1600, estimate_commission_minor: 896, rate_schedule_version: MAKER_RATE_SCHEDULE_VERSION,
      acquisition_id: pair.acquisitionId, acquisition_version: 1, milestone_id: null, policy_id: decision.policyId,
      plan: 'basic', entitlement_id: decision.entitlementId, decided_at: decision.at, recorded_at: decision.at }]);
    expect(await rows(`SELECT l.line_id,l.basis_minor,l.commission_minor FROM commission_snapshot_lines l
      JOIN item_snapshots i ON i.id=l.line_id WHERE l.snapshot_id=$1 ORDER BY i.listing_id`, [result.snapshotId])).toEqual([
      { line_id: items[0].id, basis_minor: 2000, commission_minor: 160 },
      { line_id: items[1].id, basis_minor: 3600, commission_minor: 288 },
    ]);
    expect(await offer()).toEqual(before);
    expect(await originals()).toEqual(items);
    const part = await withTx(db, async tx => allocateMissing(tx, sb.deps.config, await lockOrder(tx, order.id),
      { orderId: order.id, lineId: items[1].id, quantity: 1, eventId: randomUUID() }));
    expect(part).toMatchObject({ quantity: 1, productMinor: 1800, serviceFeeMinor: 108, commissionMinor: 144 });
    await expect(db.query('UPDATE seller_orders SET maker_payable_minor=maker_payable_minor+1 WHERE id=$1',
      [order.id])).rejects.toMatchObject({ code: '23514' });
    await expect(db.query('UPDATE commission_snapshot_lines SET commission_minor=0 WHERE snapshot_id=$1',
      [result.snapshotId])).rejects.toThrow(/append-only/);
    await expect(withTx(db, tx => writeConfirmationSplit(tx, result.order, decision))).rejects.toThrow(/not_confirmable/);
    expect(await rows('SELECT * FROM journals')).toHaveLength(0);
  });

  it('leaves a pre-018 whole-line remedy and remaining commission intact on a legacy order', async () => {
    const { order, decision } = await accepted();
    const items = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1 ORDER BY listing_id', [order.id]);
    const legacy = await withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      const old = await updateOrder(tx, order.id, { status: 'completed', payment_status: 'succeeded',
        confirmed_at: decision.at, completed_at: decision.at, terminal_at: decision.at });
      await tx.query(`WITH reservation AS (
        INSERT INTO refund_reservations(remedy_key,seller_order_id,payment_attempt_id,amount_minor,currency,reason,created_at)
        VALUES('legacy',$1,$2,2120,'USD','missing_item',$3) RETURNING id
      ), refund AS (
        INSERT INTO refunds(id,reservation_id,attempt_no,operation_key,provider,provider_account,environment,status,created_at,updated_at)
        SELECT gen_random_uuid(),id,1,'legacy','fake','fixture','test','due',$3,$3 FROM reservation RETURNING id,reservation_id
      ) INSERT INTO owed_remedies(remedy_key,seller_order_id,line_id,kind,amount_minor,confirmed_by,reservation_id,refund_id,created_at)
        SELECT 'legacy',$1,$4,'missing_item',2120,$5,reservation_id,id,$3 FROM refund`,
      [order.id, decision.attemptId, decision.at, items[0].id, p.makerA]);
      return old;
    });
    const part = await withTx(db, async tx => allocateMissing(tx, sb.deps.config, await lockOrder(tx, order.id),
      { orderId: order.id, lineId: items[1].id, quantity: 1, eventId: randomUUID() }));
    expect(part).toMatchObject({ quantity: 1, productMinor: 1800, commissionMinor: 288 });
    await expect(withTx(db, tx => writeConfirmationSplit(tx, legacy, decision))).rejects.toThrow(/not_confirmable/);
    expect(await snapshots()).toEqual([]);
  });

  it('serializes two connections and refuses the losing compare-and-set after waiting', async () => {
    const { order, decision } = await accepted();
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await succeeded(holder, order, decision.attemptId);
      const first = await writeConfirmationSplit(holder, order, decision);
      const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
      const other = expect(withTx(db, tx => writeConfirmationSplit(tx, order, decision))).rejects.toThrow(/stale_version/);
      let waited = false;
      for (let i = 0; i < 200; i++) {
        const waiting = await rows(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
          AND $1::int=ANY(pg_blocking_pids(pid))`, [pid]);
        if (waiting.length) { waited = true; break; }
        await delay(10);
      }
      await holder.query('COMMIT');
      await other;
      expect(waited).toBe(true);
      expect(await snapshots()).toMatchObject([{ id: first.snapshotId }]);
      expect(await getOrder(db, order.id)).toEqual(first.order);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('rolls back attempt, order, snapshot and lines together when a later posting fails', async () => {
    const { order, decision } = await accepted();
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, decision);
      expect((await tx.query('SELECT * FROM commission_snapshot_lines')).rowCount).toBe(2);
      throw new Error('fixture posting failed');
    })).rejects.toThrow('fixture posting failed');
    expect(await getOrder(db, order.id)).toEqual(order);
    expect(await snapshots()).toEqual([]);
    expect(await rows('SELECT * FROM commission_snapshot_lines')).toEqual([]);
    expect(await rows('SELECT status FROM payment_attempts')).toEqual([{ status: 'processing' }]);
  });

  it('refuses an unverified attempt, changed terms, pending cancellation, invalid rate or bare connection', async () => {
    const { order, decision } = await accepted();
    const bare = await db.connect();
    try {
      await expect(writeConfirmationSplit(bare, order, decision)).rejects.toMatchObject({ code: '25P01' });
    } finally { bare.release(); }
    await expect(withTx(db, tx => writeConfirmationSplit(tx, order, decision))).rejects.toThrow(/capture/);
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, { ...order, currency: 'GBP' }, decision);
    })).rejects.toThrow(/stale/);
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, { ...decision, bps: 1200 as 1600 });
    })).rejects.toThrow(/commission/);
    const canceled = await withTx(db, tx => updateOrder(tx, order.id, { cancel_requested_at: decision.at }));
    await expect(withTx(db, async tx => {
      await succeeded(tx, canceled, decision.attemptId);
      await writeConfirmationSplit(tx, canceled, decision);
    })).rejects.toThrow(/not_confirmable/);
    expect(await getOrder(db, order.id)).toEqual(canceled);
    expect(await snapshots()).toEqual([]);
  });

  it('rejects a marketplace decision after a buyer acquired the matching maker', async () => {
    await acquisition();
    const { order, decision } = await accepted();
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, decision);
    })).rejects.toThrow(/commission_acquisition/);
    expect(await getOrder(db, order.id)).toEqual(order);
    expect(await snapshots()).toEqual([]);
  });

  it('rejects an unrelated threshold policy instead of freezing an unusable week reference', async () => {
    const { order, decision } = await accepted();
    const [foreign] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,author_id,reason,created_at)
      VALUES('country','GB',1,3,5,'2026-12-07T00:00:00Z','Europe/London',$1,'fixture','2026-12-01T00:00:00Z') RETURNING id`,
    [p.founderA]);
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, { ...decision, policyId: foreign.id });
    })).rejects.toThrow(/commission_policy/);
    expect(await getOrder(db, order.id)).toEqual(order);
    expect(await snapshots()).toEqual([]);
  });

  it('assigns a tied cent by listing ID on discounted products, outside delivery, service and tax', async () => {
    const pair = await acquisition();
    const { decision, order: sample } = await accepted();
    // A separate synthetic accepted order with two equal 2005 nets, deliberately reversed line UUIDs.
    const id = randomUUID();
    const attemptId = randomUUID();
    const order = await withTx(db, async tx => {
      await tx.query(`WITH operation AS (
        INSERT INTO operations(kind,subject_id,status,created_at,updated_at)
        VALUES('order.payment',$1,'pending',$2,$2) RETURNING id
      ) INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,method,
          net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,service_fee_bps,commission_bps,
          commission_minor,maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,created_at,accepted_at,payment_operation_id)
        SELECT $1,$3,$4,$5,$6,'accepted','processing','USD','delivery',4010,241,800,43,5094,600,1600,642,4168,
          'fixture','{}',$2,$2,$2,id FROM operation`, [id, decision.at, sample.sessionId, pilot, makerId, p.buyer1]);
      await tx.query(`INSERT INTO item_snapshots(id,seller_order_id,listing_id,listing_version_id,stock_item_id,title,
        quantity,unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,
        ingredients,allergens_declared,cross_contact)
        SELECT CASE WHEN listing_id=$3 THEN '00000000-0000-4000-8000-000000000902'::uuid
          ELSE '00000000-0000-4000-8000-000000000901'::uuid END,
          $1,listing_id,listing_version_id,stock_item_id,title,2,1003,2006,1,2005,
          CASE WHEN listing_id=$3 THEN 121 ELSE 120 END,321,ingredients,allergens_declared,cross_contact
        FROM item_snapshots WHERE seller_order_id=$2`, [id, sample.id, catalog.listings.brownies]);
      await tx.query(`INSERT INTO payment_attempts(id,seller_order_id,attempt_no,operation_key,operation_id,provider,
          provider_account,environment,customer_ref,payment_method_ref,amount_minor,currency,status,created_at,updated_at)
        SELECT $1,id,1,'fixture',payment_operation_id,'fake','fixture','test','buyer','fixture',total_minor,currency,
          'processing',$2,$2 FROM seller_orders WHERE id=$3`, [attemptId, decision.at, id]);
      return getOrder(tx, id);
    });
    const result = await withTx(db, async tx => {
      await succeeded(tx, order, attemptId);
      return writeConfirmationSplit(tx, order, { ...decision, ...pair, attemptId });
    });
    expect(result.order).toMatchObject({ netProductMinor: 4010, totalMinor: 5094, commissionMinor: 321, makerPayableMinor: 4489 });
    expect(result.lines).toEqual([
      { lineId: '00000000-0000-4000-8000-000000000902', basisMinor: 2005, commissionMinor: 161 },
      { lineId: '00000000-0000-4000-8000-000000000901', basisMinor: 2005, commissionMinor: 160 },
    ]);
  });

  async function joinBuyer() {
    await reviewAcquisition(sb.deps, p.founderA, 'fixture-merge', {
      kind: 'merge', customerId: p.buyer2, otherId: p.buyer1, expectedVersion: 1, otherExpectedVersion: 0,
      reason: 'Synthetic account merge', evidenceRef: 'fixture-merge',
    });
  }

  it.each([false, true])('holds a correction committed after capture for a merged buyer (%s)', async merged => {
    const customerId = merged ? p.buyer2 : p.buyer1;
    await acquisition(customerId);
    if (merged) await joinBuyer();
    const { order, decision } = await accepted();
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await succeeded(holder, order, decision.attemptId);
      sb.clock.advance(1);
      await reviewAcquisition(sb.deps, p.founderA, 'fixture-correction', {
        kind: 'correct', customerId, makerId: catalog.makers.b, expectedVersion: merged ? 2 : 1,
        reason: 'Synthetic attribution correction', evidenceRef: 'fixture-evidence',
      });
      const [fact] = await rows(`SELECT maker_id FROM acquisition_events WHERE at<=$1 ORDER BY version DESC LIMIT 1`,
        [decision.at]);
      expect(fact.maker_id).toBe(order.makerId);
      await expect(writeConfirmationSplit(holder, order, decision)).rejects.toThrow(/commission_acquisition/);
      expect(await getOrder(holder, order.id)).toEqual(order);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await snapshots()).toEqual([]);
  });

  it('accepts the merged account from its actual joining version only', async () => {
    const pair = await acquisition(p.buyer2);
    await joinBuyer();
    const { order, decision } = await accepted();
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, { ...decision, ...pair });
    })).rejects.toThrow(/commission_acquisition/);
    const result = await withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      return writeConfirmationSplit(tx, order, { ...decision, ...pair, acquisitionVersion: 2 });
    });
    expect(result.order.commissionMinor).toBe(448);
    expect(await snapshots()).toMatchObject([{ customer_id: p.buyer1, acquisition_version: 2 }]);
  });

  it('holds a later-created backdated policy and honors precedence among policies known at capture', async () => {
    const { order, decision } = await accepted();
    const [retro] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,author_id,reason,created_at)
      VALUES('country','US',1,3,5,'2026-12-07T05:00:00Z','America/New_York',$1,'fixture',$2) RETURNING id`,
    [p.founderA, new Date(+decision.at + 1)]);
    const apply = (policyId: string) => withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      return writeConfirmationSplit(tx, order, { ...decision, policyId });
    });
    await expect(apply(retro.id)).rejects.toThrow(/commission_policy/);
    const [regional] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('region','US-MD',1,3,5,$2,'UTC',true,$1,'fixture',$2) RETURNING id`, [p.founderA, decision.at]);
    const [future] = await rows(`INSERT INTO tier_policies(scope_type,scope_id,version,first_threshold,second_threshold,
      effective_at,timezone,immediate_exception,author_id,reason,created_at)
      VALUES('local_area',$1,1,3,5,$2::timestamptz+interval '1 microsecond','UTC',true,$3,'fixture',$2) RETURNING id`,
    [pilot, decision.at, p.founderA]);
    await expect(apply(future.id)).rejects.toThrow(/commission_policy/);
    await expect(apply(decision.policyId)).rejects.toThrow(/commission_policy/);
    expect(await snapshots()).toEqual([]);
    await apply(regional.id);
    expect(await snapshots()).toMatchObject([{ policy_id: regional.id }]);
  });

  it('requires payment evidence to exist before dispatch and rejects an entitlement recorded later', async () => {
    const { order, decision } = await accepted();
    const [late] = await rows(`INSERT INTO entitlement_facts(source,source_event_id,entitlement_ref,revision,maker_id,
      plan,effective_from,recorded_at) VALUES('fixture','late','plan',2,$1,'premium',$2,$2::timestamptz+interval '1 millisecond')
      RETURNING id`, [makerId, decision.at]);
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await writeConfirmationSplit(tx, order, { ...decision, plan: 'premium', entitlementId: late.id });
    })).rejects.toThrow(/commission_evidence/);
    await expect(withTx(db, async tx => {
      await succeeded(tx, order, decision.attemptId);
      await tx.query("UPDATE operations SET created_at=$2::timestamptz+interval '1 millisecond' WHERE id=$1",
        [order.paymentOperationId, decision.at]);
      await writeConfirmationSplit(tx, order, decision);
    })).rejects.toThrow(/capture/);
    expect(await snapshots()).toEqual([]);
  });
});
