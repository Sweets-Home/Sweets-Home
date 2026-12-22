import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { recordAudit } from '../../src/platform/audit';
import { runDueJobs } from '../../src/platform/jobs';
import { enqueueQualifications, handleQualification, projectQualification } from '../../src/modules/ledger/tiers/events';
import { acquisitionYearAt } from '../../src/modules/orders/plan-facts';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { accept, api, checkoutOne, drain, releaseToMaker, type Sandbox } from '../../src/sandbox/driver';
import { prepare } from '../payments/partial-refunds/fixture';
import { freshWorld } from '../helpers/sandbox';

const { people: p, markets: { pilot } } = SANDBOX_IDS;
const { makers } = CATALOG_IDS;
const at = (hours: number) => new Date(Date.parse('2028-02-29T16:00:00Z') + hours * 3600000);

describe('P05-07 qualification projection', () => {
  let sb: Sandbox;
  let db: Pool;
  let acquisitionId: string;
  beforeEach(async () => {
    ({ sb } = await freshWorld({ clockIso: at(500).toISOString() }));
    db = sb.deps.pool;
    acquisitionId = await withTx(db, async tx => {
      const { rows: [pair] } = await tx.query(`WITH link AS (
        INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
        VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
      ), context AS (
        INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
        SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
        RETURNING id,link_id
      ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
        SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM context RETURNING id`,
      [makers.a, p.makerA, at(-500), p.buyer1]);
      await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
        VALUES ($1,1,'acquired',$2,$3,$4)`, [pair.id, makers.a, p.buyer1, at(-500)]);
      await tx.query('INSERT INTO acquisition_accounts VALUES ($1,$2,1)', [pair.id, p.buyer1]);
      return pair.id;
    });
  });
  afterEach(async () => { await sb?.app.close(); });

  const apply = (key: string) => withTx(db, tx => projectQualification(tx, sb.clock, key));
  const rows = async (sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows;
  const milestones = () => rows('SELECT * FROM acquisition_milestones ORDER BY version');
  const current = async (id: string) => (await rows(`SELECT q.* FROM qualification_current c
    JOIN qualification_events q ON q.id=c.event_id WHERE c.seller_order_id=$1`, [id]))[0];
  const changes = (id: string) => rows(`SELECT payload FROM outbox WHERE event_type='qualification.changed'
    AND aggregate_id=$1 ORDER BY aggregate_version`, [id]);

  async function event(type: string, entity: string, id: string, version: number, payload: object, time: Date) {
    const [row] = await rows(`INSERT INTO outbox(event_type,aggregate_type,aggregate_id,aggregate_version,market_id,payload,occurred_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [type, entity, id, version, pilot, payload, time]);
    return row.id as string;
  }

  // P05-06 fixture, with no milestone on the first acquired sale.
  async function snapshot(id: string) {
    await db.query(`WITH snapshot AS (
      INSERT INTO commission_snapshots(seller_order_id,maker_id,market_id,customer_id,currency,source,acquisition_id,
        acquisition_version,rate_schedule_version,applied_bps,basis_minor,commission_minor,delivery_minor,
        maker_payable_minor,estimate_bps,estimate_commission_minor,decided_at,recorded_at)
      SELECT id,maker_id,market_id,customer_id,currency,CASE WHEN maker_id=$2 THEN 'acquired' ELSE 'marketplace' END,
        CASE WHEN maker_id=$2 THEN $3::uuid END, CASE WHEN maker_id=$2 THEN 1 END,'fixture',commission_bps,
        net_product_minor,commission_minor,delivery_minor,maker_payable_minor,1600,640,confirmed_at,confirmed_at
      FROM seller_orders WHERE id=$1 RETURNING id
    ) INSERT INTO commission_snapshot_lines SELECT s.id,i.id,i.net_minor,i.commission_minor
      FROM snapshot s,item_snapshots i WHERE i.seller_order_id=$1`, [id, makers.a, acquisitionId]);
  }

  async function order(hours = 0, options: { other?: boolean; session?: string; status?: 'canceled' | 'confirmed';
    noCapture?: boolean; noProof?: boolean; noSnapshot?: boolean } = {}) {
    const id = randomUUID();
    const maker = options.other ? makers.b : makers.a;
    const status = options.status ?? 'completed';
    const session = options.session ?? (await rows(`INSERT INTO checkout_sessions(customer_id,market_id,client_intent_id,
      body_digest,payment_method_ref,basket_digest,basket_contents_digest,status,created_at)
      VALUES($1,$2,gen_random_uuid(),'fixture','fake',repeat('a',64),repeat('b',64),'complete',$3) RETURNING id`,
    [p.buyer1, pilot, at(-400)]))[0].id;
    await db.query(`INSERT INTO seller_orders(id,session_id,market_id,maker_id,customer_id,status,payment_status,currency,
      net_product_minor,service_fee_minor,delivery_minor,total_minor,service_fee_bps,commission_bps,commission_minor,
      maker_payable_minor,pricing_policy_version,terms,buffer_ends_at,created_at,confirmed_at,completed_at,terminal_at,version)
      VALUES($1,$2,$3,$4,$5,$6,'succeeded','USD',4000,240,500,4740,600,$7,$8,4500-$8,'fixture',
        '{"relationship":"family"}',$9,$9,$9,CASE WHEN $6='completed' THEN $10::timestamptz END,$10,3)`,
    [id, session, pilot, maker, p.buyer1, status, options.other ? 1600 : 800, options.other ? 640 : 320, at(-300), at(hours)]);
    const [line] = await rows(`INSERT INTO item_snapshots(id,seller_order_id,listing_id,listing_version_id,stock_item_id,
      title,quantity,unit_price_minor,gross_minor,discount_minor,net_minor,service_fee_minor,commission_minor,
      ingredients,allergens_declared,cross_contact)
      SELECT gen_random_uuid(),$1,s.listing_id,l.id,s.id,'fixture',4,1000,4000,0,4000,240,$3,'{}','{}','{}'
      FROM stock_items s JOIN listing_versions l ON l.listing_id=s.listing_id WHERE s.maker_id=$2 LIMIT 1 RETURNING id`,
    [id, maker, options.other ? 640 : 320]);
    if (!options.noSnapshot) await snapshot(id);
    const payment = randomUUID();
    if (!options.noCapture) await db.query(`INSERT INTO payment_attempts(id,seller_order_id,attempt_no,operation_key,
      provider,provider_account,environment,provider_object_id,customer_ref,payment_method_ref,amount_minor,currency,
      status,dispatched_at,created_at,updated_at,resolved_at)
      VALUES($1,$2,1,$3,'fake','fixture','test',$3,'buyer','fake',4740,'USD','succeeded',$4,$4,$4,$4)`,
    [payment, id, 'capture-' + payment, at(-300)]);
    if (status === 'completed' && !options.noProof) await db.query(`INSERT INTO handoffs(seller_order_id,method,actor_id,completed_at)
      VALUES($1,'code',$2,$3)`, [id, options.other ? p.makerB : p.makerA, at(hours)]);
    const key = await event('order.' + status, 'seller_order', id, 3, {}, at(hours));
    return { id, key, hours, payment, session, line: line.id as string };
  }

  type Sale = Awaited<ReturnType<typeof order>>;
  async function refund(sale: Sale, quantity: number, hours: number, settled = true) {
    const amount = quantity === 0 ? 500 : quantity * 1060;
    const [claim] = await rows(`INSERT INTO refund_reservations(remedy_key,seller_order_id,payment_attempt_id,amount_minor,
      currency,reason,created_at,settled_at) VALUES(gen_random_uuid(),$1,$2,$3,'USD','fixture',$4,$5) RETURNING id`,
    [sale.id, sale.payment, amount, at(hours), settled ? at(hours) : null]);
    const id = randomUUID();
    await db.query(`INSERT INTO refunds(id,reservation_id,attempt_no,operation_key,provider,provider_account,environment,
      status,created_at,updated_at,settled_at) VALUES($1,$2,1,gen_random_uuid(),'fake','fixture','test',$3,$4,$4,$5)`,
    [id, claim.id, settled ? 'settled' : 'due', at(hours), settled ? at(hours) : null]);
    if (quantity) {
      await db.query(`INSERT INTO owed_remedies(remedy_key,seller_order_id,line_id,kind,amount_minor,confirmed_by,
        reservation_id,refund_id,created_at,event_id,quantity,product_minor,discount_minor,service_fee_minor,
        product_tax_minor,fee_tax_minor,commission_minor)
        VALUES(gen_random_uuid(),$1,$2,'missing_item',$3,$4,$5,$6,$7,gen_random_uuid(),$8,$8*1000,0,$8*60,0,0,$8*80)`,
      [sale.id, sale.line, amount, p.makerA, claim.id, id, at(hours), quantity]);
    } else {
      await db.query(`WITH decision AS (
        INSERT INTO cancel_decisions(seller_order_id,maker_id,market_id,customer_id,trigger_event_id,trigger_kind,decided_at,
          policy_version,currency,product_minor,service_fee_minor,delivery_minor,tax_minor,refund_total_minor,created_at)
        VALUES($1,$2,$3,$4,gen_random_uuid(),'delivery',$5,'fixture','USD',0,0,500,0,500,$5) RETURNING id
      ) INSERT INTO cancel_decision_refunds(decision_id,seller_order_id,market_id,currency,refund_reservation_id,created_at)
        SELECT id,$1,$3,'USD',$6,$5 FROM decision`, [sale.id, makers.a, pilot, p.buyer1, at(hours), claim.id]);
    }
    return event(settled ? 'refund.settled' : 'refund.failed', 'refund', id, 1, { orderId: sale.id }, at(hours));
  }

  async function ruling(sale: Sale, finding: string, version = 1, proven = true) {
    const payload = { schemaVersion: 1, makerId: makers.a, actorId: p.founderA, finding, evidenceRef: randomUUID(), version };
    const when = at(300 + version);
    if (proven) await recordAudit(db, { action: 'qualification.adjudicated', actorId: p.founderA,
      subjectType: 'seller_order', subjectId: sale.id, marketId: pilot, after: payload, reason: finding, at: when });
    return event('qualification.adjudicated', 'qualification_case', sale.id, version, payload, when);
  }

  it('counts genuine family and both sources independently, including the first acquired order without a milestone', async () => {
    const a = await order();
    const b = await order(1, { other: true, session: a.session });
    for (const sale of [b, a]) {
      await apply(sale.key);
      expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 4000, completed_at: at(sale.hours) });
    }
    const pair = { acquisitionId, makerId: makers.a, customerId: p.buyer1 };
    expect(await acquisitionYearAt(db, pair, sb.clock.now())).toMatchObject({
      firstOrderId: a.id, anchorAt: at(0), timezone: 'America/New_York', anniversaryAt: new Date('2029-02-28T16:00:00Z') });
    expect(await milestones()).toHaveLength(1);
  });

  it('requires payment and an authoritative handoff, excluding cancellation, missing proof and verified no-show', async () => {
    for (const sale of [await order(1, { status: 'canceled' }), await order(2, { status: 'confirmed' }),
      await order(3, { noCapture: true }), await order(4, { noProof: true })]) {
      await apply(sale.key);
      expect((await current(sale.id)).counts).toBe(false);
    }
    const noShow = await order(5, { status: 'canceled' });
    await db.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,producer,producer_event_id,
      evidence_refs,clock_basis,responsibility,outcome,eligible,rule_version,measured_at,decided_at,recorded_at)
      VALUES($1,1,$2,$3,'USD','fixture','proof','{verified}','original','customer','verified_no_show',false,'fixture',$4,$4,$4)`,
    [noShow.id, makers.a, pilot, at(5)]);
    await apply(await event('fulfillment.score_changed', 'fulfillment', noShow.id, 1, { makerId: makers.a }, at(5)));
    expect(await current(noShow.id)).toMatchObject({ counts: false, reason: 'verified_no_show' });
    expect(await milestones()).toHaveLength(0);
  });

  it('retries facts before their snapshot, keeps legacy history untouched, and rejects a conflicting replay', async () => {
    const sale = await order(0, { noSnapshot: true });
    await expect(apply(sale.key)).rejects.toThrow(/snapshot/);
    expect(await current(sale.id)).toBeUndefined();
    await snapshot(sale.id);
    await apply(sale.key);
    await apply(sale.key);
    await db.query("UPDATE outbox SET payload='{\"changed\":true}' WHERE id=$1", [sale.key]);
    await expect(apply(sale.key)).rejects.toThrow(/conflict/);
    expect(await changes(sale.id)).toHaveLength(1);
  });

  it('uses only settled product components and preserves the original completion week and anchor after a full refund', async () => {
    const sale = await order();
    await apply(sale.key);
    await apply(await refund(sale, 0, 169));
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 4000 });
    await apply(await refund(sale, 1, 170));
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 3000, reason: 'partial_product_retained' });
    const key = await refund(sale, 3, 171);
    await Promise.all([apply(key), apply(key)]);
    expect(await current(sale.id)).toMatchObject({ counts: false, retained_product_minor: 0, completed_at: at(0) });
    expect((await changes(sale.id)).map(row => row.payload.delta)).toEqual([1, 0, -1]);
    expect(await milestones()).toMatchObject([{ seller_order_id: sale.id, anchor_at: at(0), state: 'effective' }]);
  });

  it('reconstructs first paid completion even when a later settled full refund arrives first', async () => {
    const sale = await order();
    const key = await refund(sale, 4, 200);
    await apply(key);
    await apply(sale.key);
    await apply(key);
    expect(await current(sale.id)).toMatchObject({ counts: false, retained_product_minor: 0, completed_at: at(0) });
    expect(await milestones()).toMatchObject([{ seller_order_id: sale.id, anchor_at: at(0), state: 'effective' }]);
    const before = await order(-10);
    await refund(before, 4, -15);
    await apply(before.key);
    expect((await milestones()).at(-1).seller_order_id).toBe(sale.id);
  });

  it('ignores open complaints, unexecuted remedies and pending disputes and rejects an unproven ruling', async () => {
    const sale = await order();
    await refund(sale, 4, 11, false);
    const [opened] = await rows(`INSERT INTO support_cases(seller_order_id,issue,line_ids,policy_version,opened_at,
      handoff_at,support_due_at) VALUES($1,'taste',ARRAY[$2::uuid],'fixture',$3,$4,$5) RETURNING id`,
    [sale.id, sale.line, at(1), at(0), at(2)]);
    await db.query(`INSERT INTO support_case_events(case_id,version,actor_id,role,action,at,details,state)
      VALUES($1,1,$2,'customer','open',$3,'{"suspicion":"fake"}','{"status":"open"}')`, [opened.id, p.buyer1, at(1)]);
    await db.query(`INSERT INTO payout_recovery_events(event_id,payment_attempt_id,seller_order_id,currency,actor_id,
      recorded_at,event,proof) VALUES('dispute',$1,$2,'USD',$3,$4,$5,'{}')`, [sale.payment, sale.id, p.founderA,
    at(2), { kind: 'dispute', id: 'dispute', actor: p.founderA, amountMinor: 4740, disputeRef: 'pending' }]);
    await apply(await event('case.changed', 'support_case', opened.id, 1, { orderId: sale.id }, at(1)));
    await expect(apply(await ruling(sale, 'proven_fake', 1, false))).rejects.toThrow(/evidence/);
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 4000 });
  });

  it('requires a contiguous decision chain and uses the latest audited finding even on late delivery', async () => {
    const sale = await order();
    const restored = await ruling(sale, 'cleared', 2);
    await expect(apply(restored)).rejects.toThrow(/gap/);
    const older = await ruling(sale, 'record_only', 1);
    await apply(restored);
    await apply(older);
    expect((await current(sale.id)).counts).toBe(true);
    for (const [i, reason] of ['record_only', 'artificial_split', 'proven_fake', 'erroneous_completion'].entries()) {
      await apply(await ruling(sale, reason, i + 3));
      expect(await current(sale.id)).toMatchObject({ counts: false, reason });
    }
    expect((await milestones()).at(-1)).toMatchObject({ state: 'voided' });
    await apply(await ruling(sale, 'cleared', 7));
    expect((await milestones()).at(-1)).toMatchObject({ state: 'effective', anchor_at: at(0) });
  });

  it('removes volume on a qualifying reversal but changes the original clock only on evidence of fraud or error', async () => {
    const late = await order(20);
    const first = await order();
    await apply(late.key);
    await apply(first.key);
    await apply(await ruling(first, 'qualifying_reversal'));
    expect((await current(first.id)).counts).toBe(false);
    expect((await milestones()).at(-1).seller_order_id).toBe(first.id);
    await apply(await ruling(first, 'proven_fake', 2));
    await apply(await ruling(first, 'cleared', 3));
    expect((await milestones()).map(m => [m.version, m.seller_order_id])).toEqual([
      [1, late.id], [2, first.id], [3, late.id], [4, first.id],
    ]);
  });

  it('serializes simultaneous completions on one acquisition and breaks timestamp ties by order ID', async () => {
    const sales = [await order(), await order()].sort((a, b) => a.id.localeCompare(b.id));
    const [holder, left, right, observer] = await Promise.all([db.connect(), db.connect(), db.connect(), db.connect()]);
    const project = async (tx: Tx, key: string) => {
      await tx.query('BEGIN');
      try { await projectQualification(tx, sb.clock, key); await tx.query('COMMIT'); }
      catch (e) { await tx.query('ROLLBACK'); throw e; }
    };
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM customer_acquisitions WHERE id=$1 FOR UPDATE', [acquisitionId]);
      const pids = await Promise.all([left, right].map(async tx => (await tx.query('SELECT pg_backend_pid() AS id')).rows[0].id));
      const pending = Promise.all([project(left, sales[1].key), project(right, sales[0].key)]);
      let waiting = 0;
      for (let i = 0; i < 200; i++) {
        waiting = (await observer.query(`SELECT count(*) AS n FROM pg_stat_activity
          WHERE pid=ANY($1) AND wait_event_type='Lock'`, [pids])).rows[0].n;
        if (waiting === 2) break;
        await delay(10);
      }
      await holder.query('COMMIT');
      await pending;
      expect(waiting).toBe(2);
      const history = (await observer.query('SELECT * FROM acquisition_milestones ORDER BY version')).rows;
      expect(history.at(-1).seller_order_id).toBe(sales[0].id);
      expect((await observer.query('SELECT * FROM qualification_current WHERE counts')).rows).toHaveLength(2);
    } finally {
      await holder.query('ROLLBACK');
      for (const tx of [holder, left, right, observer]) tx.release();
    }
  });

  it('dispatches a real leased worker once per outbox event with an injected registry and no shared outbox acknowledgement', async () => {
    const sale = await order();
    expect(await enqueueQualifications(db, sb.clock.now())).toBe(1);
    expect(await enqueueQualifications(db, sb.clock.now())).toBe(0);
    const handlers = { 'tier.qualify': handleQualification };
    expect(await runDueJobs(sb.deps, handlers)).toBe(1);
    expect((await current(sale.id)).counts).toBe(true);
    expect(await rows("SELECT status FROM jobs WHERE kind='tier.qualify'")).toEqual([{ status: 'done' }]);
    expect(await rows('SELECT published_at FROM outbox WHERE id=$1', [sale.key])).toEqual([{ published_at: null }]);
    expect(await enqueueQualifications(db, sb.clock.now())).toBe(0);
  });

  it('leaves legacy events undispatched without losing a late confirmation snapshot or a linked refund', async () => {
    const sale = await order(2, { noSnapshot: true });
    await event('order.confirmed', 'seller_order', sale.id, 2, { orderId: sale.id }, at(-300));
    await refund(sale, 1, 20);
    await order(1, { noSnapshot: true, status: 'canceled' });
    expect(await enqueueQualifications(db, sb.clock.now())).toBe(0);
    await snapshot(sale.id);
    expect(await enqueueQualifications(db, sb.clock.now())).toBe(3);
    await runDueJobs(sb.deps, { 'tier.qualify': handleQualification });
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 3000 });
    expect(await changes(sale.id)).toHaveLength(1);
    expect(await rows("SELECT * FROM jobs WHERE status!='done' AND kind='tier.qualify'")).toHaveLength(0);
  });

  // Read pg_stat_activity from a separate autocommit observer. The lock holder's
  // transaction could cache a backend list from before the worker connected.
  async function waitUntilBlocked(holder: Tx) {
    const pid = (await holder.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    for (let i = 0; i < 200; i++) {
      const [row] = await rows(`SELECT EXISTS(SELECT 1 FROM pg_stat_activity
        WHERE $1::int=ANY(pg_blocking_pids(pid))) AS blocked`, [pid]);
      if (row.blocked) return true;
      await delay(10);
    }
    return false;
  }

  it('rolls back a lease expiring behind an order lock, then allows the replacement owner to project once', async () => {
    const sale = await order();
    const handlers = { 'tier.qualify': handleQualification };
    await enqueueQualifications(db, sb.clock.now());
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM seller_orders WHERE id=$1 FOR UPDATE', [sale.id]);
      const pending = runDueJobs(sb.deps, handlers);
      const blocked = await waitUntilBlocked(holder);
      sb.clock.advance(61_000);
      await holder.query('COMMIT');
      await pending;
      expect(blocked).toBe(true);
      expect(await current(sale.id)).toBeUndefined();
      expect(await milestones()).toHaveLength(0);
      expect(await runDueJobs(sb.deps, handlers)).toBe(1);
      expect(await changes(sale.id)).toHaveLength(1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('uses an activated replacement invoice on the original order identity with no extra volume', async () => {
    const sale = await order();
    const [first] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at)
      VALUES($1,$2,$3,$4,1,'[]','USD',4000,240,500,0,4740,0,$5,$5) RETURNING id`,
    [sale.id, makers.a, pilot, p.buyer1, at(-300)]);
    const [revision] = await rows(`INSERT INTO order_revisions(seller_order_id,maker_id,market_id,customer_id,version,
      base_version,base_agreement,proposed_snapshot,currency,delta_minor,terms_digest,policy_version,deadline_at,
      state,actor_id,created_at,resolved_at)
      VALUES($1,$2,$3,$4,2,1,'{}','{}','USD',0,repeat('d',64),'fixture',$5,'activated',$6,$7,$8) RETURNING id`,
    [sale.id, makers.a, pilot, p.buyer1, at(-5), p.makerA, at(-20), at(-10)]);
    await db.query(`INSERT INTO revision_settlements(revision_id,seller_order_id,market_id,currency,amount_minor,
      operation_key,state,created_at,updated_at,settled_at)
      VALUES($1,$2,$3,'USD',0,gen_random_uuid(),'succeeded',$4,$4,$4)`, [revision.id, sale.id, pilot, at(-10)]);
    const [second] = await rows(`INSERT INTO order_invoices(seller_order_id,maker_id,market_id,customer_id,version,lines,
      currency,net_product_minor,service_fee_minor,delivery_minor,tax_minor,total_minor,delta_minor,issued_at,created_at,
      revision_id,previous_invoice_id,original_invoice_id,old_total_minor,customer_approved_by,maker_approved_by)
      VALUES($1,$2,$3,$4,2,'[]','USD',3000,180,1560,0,4740,0,$5,$5,$6,$7,$7,4740,$4,$8) RETURNING id`,
    [sale.id, makers.a, pilot, p.buyer1, at(-10), revision.id, first.id, p.makerA]);
    await db.query(`INSERT INTO order_agreements(seller_order_id,maker_id,market_id,customer_id,active_invoice_version,created_at,updated_at)
      VALUES($1,$2,$3,$4,2,$5,$5)`, [sale.id, makers.a, pilot, p.buyer1, at(-10)]);
    await apply(await event('invoice.activated', 'order_invoice', second.id, 2, { orderId: sale.id }, at(-10)));
    await apply(sale.key);
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 3000, completed_at: at(0) });
    expect(await changes(sale.id)).toHaveLength(1);
    expect(await milestones()).toHaveLength(1);
  });

  it('converges to ordered replay under a concurrent disqualification and late completion, retaining every decision', async () => {
    const ordered = await order(0);
    const shuffled = await order(0);
    await apply(ordered.key);
    await apply(await refund(ordered, 4, 205));
    const late = await refund(shuffled, 4, 205);
    await apply(late);
    await apply(shuffled.key);
    const summary = async (sale: Sale) => {
      const row = await current(sale.id);
      return [row.counts, row.reason, row.retained_product_minor, row.completed_at,
        (await changes(sale.id)).reduce((sum, event) => sum + event.payload.delta, 0)];
    };
    expect(await summary(shuffled)).toEqual(await summary(ordered));
    const first = (await milestones()).at(-1);
    const sale = first.seller_order_id === ordered.id ? ordered : shuffled;
    const other = sale === ordered ? shuffled : ordered;
    const replacement = await order(-1);
    const error = await ruling(sale, 'erroneous_completion');
    const holder = await db.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT id FROM customer_acquisitions WHERE id=$1 FOR UPDATE', [acquisitionId]);
      const pending = Promise.all([apply(error), apply(replacement.key)]);
      const blocked = await waitUntilBlocked(holder);
      await holder.query('COMMIT');
      await pending;
      expect(blocked).toBe(true);
      expect((await milestones()).at(-1)).toMatchObject({ seller_order_id: replacement.id, anchor_at: at(-1) });
      await apply(await ruling(replacement, 'proven_fake'));
      const history = await milestones();
      expect(history.at(-1)).toMatchObject({ seller_order_id: other.id, anchor_at: at(0) });
      expect(history.map(m => m.version)).toEqual(history.map((_, i) => i + 1));
      expect(history).toContainEqual(first);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it.each([1, 4])('orders verified completion before a same-instant refund of %i units in either delivery order', async quantity => {
    const ordered = await order();
    await apply(ordered.key);
    const returned = await refund(ordered, quantity, ordered.hours);
    await apply(returned);
    await apply(returned);
    const reversed = await order(1);
    const first = await refund(reversed, quantity, reversed.hours);
    await apply(first);
    await apply(reversed.key);
    await apply(first);
    for (const sale of [ordered, reversed]) {
      expect(await current(sale.id)).toMatchObject({ counts: quantity < 4, retained_product_minor: 4000 - quantity * 1000 });
      expect(await rows(`SELECT retained_product_minor,completed_at FROM qualification_events
        WHERE producer='verified_completion' AND seller_order_id=$1`, [sale.id]))
        .toEqual([{ retained_product_minor: 4000, completed_at: at(sale.hours) }]);
    }
    expect(await milestones()).toMatchObject([{ seller_order_id: ordered.id, anchor_at: at(0) }]);
    await apply(await ruling(ordered, 'proven_fake'));
    expect((await milestones()).at(-1)).toMatchObject({ seller_order_id: reversed.id, state: 'effective', anchor_at: at(1) });
  });

  async function approveRefund(id: string, amountMinor: number) {
    const proposal = await api(sb, p.support, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId: id, amountMinor, reason: 'Synthetic return' });
    expect(proposal.status).toBe(201);
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, p.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    const [outbox] = await rows(`SELECT e.id FROM refund_reservations b JOIN refunds r ON r.reservation_id=b.id
      JOIN outbox e ON e.aggregate_id=r.id AND e.event_type='refund.settled'
      WHERE b.remedy_key=$1 AND b.seller_order_id=$2 AND b.settled_at IS NOT NULL`, ['manual-refund:' + requestId, id]);
    return outbox.id as string;
  }

  it.each(['single', 'after item', 'after manual'])('recognizes a proven full manual payment return (%s)', async mode => {
    const { orderId, lineId, price, complete } = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 4 }], 0, 0, 500);
    await complete();
    await snapshot(orderId);
    const [completion] = await rows("SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type='order.completed'", [orderId]);
    await apply(completion.id);
    expect(await current(orderId)).toMatchObject({ counts: true, retained_product_minor: 4000 });
    const [first] = await milestones();
    sb.clock.advance(1000);
    let remaining = price.totalMinor;
    if (mode === 'after item') {
      const issue = await api(sb, p.makerA, 'POST', '/v1/orders/' + orderId + '/missing-items',
        { lineId, quantity: 1, eventId: randomUUID() });
      expect(issue.status).toBe(200);
      await drain(sb);
      const [item] = await rows("SELECT id FROM outbox WHERE event_type='refund.settled' AND payload->>'orderId'=$1", [orderId]);
      await apply(item.id);
      expect(await current(orderId)).toMatchObject({ counts: true, retained_product_minor: 3000 });
      remaining -= 1060;
    }
    let partial: string | undefined;
    if (mode === 'after manual') {
      partial = await approveRefund(orderId, 1060);
      await expect(apply(partial)).rejects.toThrow(/allocation/);
      expect(await current(orderId)).toMatchObject({ counts: true, retained_product_minor: 4000 });
      expect(await rows('SELECT id FROM qualification_events WHERE producer_event_id=$1', [partial])).toHaveLength(0);
      remaining -= 1060;
    }
    const full = await approveRefund(orderId, remaining);
    await apply(full);
    if (partial) await apply(partial);
    await apply(full);
    expect(await current(orderId)).toMatchObject({ counts: false, retained_product_minor: 0, reason: 'full_product_refund' });
    expect(await milestones()).toEqual([first]);
    expect((await changes(orderId)).filter(e => e.payload.delta === -1)).toHaveLength(1);
  });

  it('does not treat a manual payment return of the card portion of mixed tender as a full return', async () => {
    const source = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 1 }]);
    await source.complete();
    const proposal = await api(sb, p.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source.orderId, amountMinor: 500, reason: 'Synthetic credit' });
    const { requestId, termsHash } = proposal.body;
    const decision = await api(sb, p.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
    const item = { makerId: makers.a, listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908 };
    const checkout = await checkoutOne(sb, p.buyer1, item);
    expect(checkout.status).toBe(201);
    const id = checkout.body.orders[0].sellerOrderId;
    const market = { marketId: pilot, currency: 'USD' };
    const hold = await api(sb, p.buyer1, 'POST', '/v1/orders/' + id + '/credit/reserve',
      { ...market, tender: 'mixed', amountMinor: 500 });
    expect(hold.status).toBe(200);
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    const applied = await api(sb, p.founderA, 'POST', '/v1/ops/orders/' + id + '/credit/apply',
      { ...market, reservationId: hold.body.reservationId });
    expect(applied.body.cashDueMinor).toBe(1408);
    await drain(sb);
    const { body } = await api(sb, p.buyer1, 'GET', '/v1/orders/' + id + '/handoff-code');
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code: body.code })).status).toBe(200);
    await snapshot(id);
    const [completion] = await rows("SELECT id FROM outbox WHERE aggregate_id=$1 AND event_type='order.completed'", [id]);
    await apply(completion.id);
    const key = await approveRefund(id, 1408);
    await expect(apply(key)).rejects.toThrow(/allocation/);
    expect(await current(id)).toMatchObject({ counts: true, retained_product_minor: 1800 });
    expect(await rows('SELECT id FROM qualification_events WHERE producer_event_id=$1', [key])).toHaveLength(0);
  });

  it('requires settlement and capture journals before inferring a full manual payment return', async () => {
    const sale = await order();
    await apply(sale.key);
    const id = randomUUID();
    // Deliberately incomplete synthetic ledger. The matching amount and settled flags alone are insufficient.
    await db.query(`WITH approval AS (
      INSERT INTO approval_requests(action,market_id,subject_id,amount_minor,currency,reason,proposed_by,status,
        created_at,decided_at,executed_at) VALUES('manual_refund',$1,$2,4740,'USD','fixture',$3,'approved',$4,$4,$4)
      RETURNING id
    ), terms AS (
      INSERT INTO approval_terms_revisions(request_id,revision,terms_hash,aggregate_minor,tier,required_slots,terms,created_at)
      SELECT id,1,repeat('e',64),4740,2,'[]','{}',$4 FROM approval
    ), reservation AS (
      INSERT INTO refund_reservations(remedy_key,seller_order_id,payment_attempt_id,amount_minor,currency,reason,created_at,settled_at)
      SELECT 'manual-refund:'||id,$2,$5,4740,'USD','manual_refund',$4,$4 FROM approval RETURNING id
    ) INSERT INTO refunds(id,reservation_id,attempt_no,operation_key,provider,provider_account,environment,
      provider_object_id,status,created_at,updated_at,settled_at)
      SELECT $6,id,1,gen_random_uuid(),'fake','fixture','test','fixture','settled',$4,$4,$4 FROM reservation`,
    [pilot, sale.id, p.support, at(1), sale.payment, id]);
    const key = await event('refund.settled', 'refund', id, 1, { orderId: sale.id }, at(1));
    await expect(apply(key)).rejects.toThrow(/allocation/);
    expect(await current(sale.id)).toMatchObject({ counts: true, retained_product_minor: 4000 });
    expect(await rows('SELECT id FROM qualification_events WHERE producer_event_id=$1', [key])).toHaveLength(0);
  });
});
