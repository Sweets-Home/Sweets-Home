import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { withTx, type Tx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { calculateWeek } from '../../../src/modules/ledger/tiers/close';
import { projectQualification } from '../../../src/modules/ledger/tiers/events';
import { apply } from '../../../src/modules/ledger/tiers/post';
import { reprice } from '../../../src/modules/ledger/tiers/recompute';
import { subscriptionOfferCommand } from '../../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../../src/modules/markets/subscription-quotes';
import { provisionBasic } from '../../../src/modules/orders/subscription-entitlements/facts';
import { enableSandboxCommission } from '../../../src/modules/payments/commission-snapshot';
import { acceptSubscriptionQuote, enrollSubscription } from '../../../src/modules/payments/subscriptions';
import { recordAudit } from '../../../src/platform/audit';
import { accept, api, checkoutOne, drain, releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS, seedTierPolicies, seedWorld } from '../../../src/sandbox/seed';
import { prepare } from '../../payments/partial-refunds/fixture';

const { people: p, markets: { pilot: marketId } } = SANDBOX_IDS;
export const makerId = CATALOG_IDS.makers.a;
const scope = { makerId, marketId, currency: 'USD' };
export const policy = { agreementVersion: 'v1', quote: { taxBps: 0, ttlMs: 120_000, version: 'test' } };
const origin = new Date('2026-11-19T00:00:00Z');

// Establish the opt-in Basic evidence in the same transaction that creates the synthetic maker.
export async function seed(tx: Tx) {
  await seedWorld(tx);
  await seedTierPolicies(tx);
  await recordAudit(tx, { actorId: p.makerA, action: 'maker.draft_created',
    subjectType: 'maker', subjectId: makerId, marketId, at: origin });
  await provisionBasic(tx, makerId, marketId, origin);
  await tx.query("INSERT INTO role_grants(person_id, role, granted_at) VALUES ($1,'ADM',$2)", [p.founderA, origin]);
  const { rows: [pair] } = await tx.query(`WITH link AS (
      INSERT INTO maker_links(maker_id,purpose,token_digest,key_version,status,issued_by,issued_at)
      VALUES($1,'storefront',repeat('1',64),1,'active',$2,$3) RETURNING id
    ), claimant AS (
      INSERT INTO referral_contexts(link_id,maker_id,token_digest,session_digest,state,created_at,expires_at,closed_at)
      SELECT id,$1,repeat('2',64),repeat('3',64),'consumed',$3,$3::timestamptz+interval '720 hours',$3 FROM link
      RETURNING id,link_id
    ) INSERT INTO customer_acquisitions(customer_id,maker_id,link_id,context_id,identity_digest,signup_ref,created_at)
      SELECT $4,$1,link_id,id,repeat('4',64),'fixture',$3 FROM claimant RETURNING id`, [makerId, p.makerA, origin, p.buyer2]);
  await tx.query(`INSERT INTO acquisition_events(acquisition_id,version,kind,maker_id,customer_id,at)
    VALUES($1,1,'acquired',$2,$3,$4)`, [pair.id, makerId, p.buyer2, origin]);
  await tx.query('INSERT INTO acquisition_accounts VALUES($1,$2,1)', [pair.id, p.buyer2]);
}

export function world(sb: Sandbox) {
  const { clock, deps } = sb;
  const db = deps.pool;
  const tx = <T>(fn: (c: Tx) => Promise<T>) => withTx(db, fn);
  const rows = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
  const event = async (kind: string, id?: string): Promise<string> => (await rows(`SELECT id FROM outbox
    WHERE event_type=$1 AND ($2::uuid IS NULL OR aggregate_id=$2)
    ORDER BY occurred_at DESC, aggregate_version DESC`, [kind, id]))[0].id;
  const qualify = async (kind: string, id: string) => {
    const source = await event(kind, id);
    await tx(c => projectQualification(c, clock, source));
  };
  const enable = (id: string) => tx(c => enableSandboxCommission(c, deps, id));

  async function enroll(unknown = false) {
    const offer = { marketId, makerId: null, offerRef: randomUUID(), reason: 'synthetic' };
    const from = '2026-11-30T05:00:00Z', to = '2029-01-01T05:00:00Z';
    const terms = { opensAt: from, endsAt: to, qualifiesFrom: from, qualifiesUntil: to, currency: 'USD',
      regularMinor: 2999, kind: 'paid', introMinor: 1999, introMonths: 3 };
    for (const action of ['draft', 'approve', 'publish']) {
      await tx(c => subscriptionOfferCommand(c, action === 'draft' ? p.founderA : p.founderB, clock, randomUUID(),
        { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
    }
    const quote = await tx(c => subscriptionQuote(c, p.makerA, clock, policy.quote, randomUUID()));
    const receipt = await tx(c => acceptSubscriptionQuote(c, p.makerA, clock, policy, randomUUID(),
      { quote, agreementVersion: policy.agreementVersion, route: 'website', accepted: true }));
    const result = await enrollSubscription(db, p.makerA, clock, policy, randomUUID(), { acceptanceId: receipt.id }, {
      mode: 'fake', charge: async r => unknown ? null
        : { ...r, outcome: 'settled', evidenceRef: randomUUID(), decidedAt: r.startedAt },
    });
    expect(result.status).toBe(unknown ? 'reconcile' : 'settled');
    return event(unknown ? 'subscription.first_uncertain' : 'subscription.first_settled');
  }

  async function referral() {
    const paymentMethodRef = await setupPayment(sb, p.buyer2);
    const sale = await checkoutOne(sb, p.buyer2, { makerId, paymentMethodRef,
      listingVersionId: CATALOG_IDS.versions.maamoul, expectedTotalMinor: 1908 });
    expect(sale.status).toBe(201);
    const id = sale.body.orders[0].sellerOrderId as string;
    await enable(id);
    await releaseToMaker(sb);
    expect((await accept(sb, p.makerA, id)).status).toBe(202);
    await drain(sb);
    const code = handoffCodeFor(deps.config.HANDOFF_CODE_SECRET, id);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/handoffs/code', { code })).status).toBe(200);
    await qualify('order.completed', id);
    clock.advance(3_600_000);
    return id;
  }

  async function sale() {
    const f = await prepare(sb, [{ unitPriceMinor: 10000, quantity: 1 }], 0, 0, 0);
    await enable(f.orderId);
    await f.complete();
    await qualify('order.completed', f.orderId);
    return f.orderId;
  }

  async function five() {
    return { marketplace: [await sale(), await sale(), await sale()], acquired: [await referral(), await referral()] };
  }

  async function refund(id: string) {
    clock.advance(1000);
    const [line] = await rows('SELECT id FROM item_snapshots WHERE seller_order_id=$1', [id]);
    expect((await api(sb, p.makerA, 'POST', '/v1/orders/' + id + '/missing-items',
      { lineId: line.id, eventId: randomUUID(), quantity: 1 })).status).toBe(200);
    await drain(sb);
    const [remedy] = await rows('SELECT refund_id FROM owed_remedies WHERE seller_order_id=$1', [id]);
    await qualify('refund.settled', remedy.refund_id);
    return event('qualification.changed', id);
  }

  async function close(localStart: string) {
    const week = await tx(c => calculateWeek(c, { makerId, localStart }, clock));
    expect(week.state).toBe('closed');
    return event('tier.week_closed', week.id);
  }
  const price = (localStart: string, id: string) => tx(c => reprice(c, { makerId, localStart }, id, clock));
  const lines = (order: string) => rows(`SELECT l.*,r.input_version,r.trigger_event FROM correction_lines l
    JOIN tier_recalculations r ON r.id=l.recalculation_id JOIN benefit_applications a ON a.id=l.replacement_application_id
    WHERE l.seller_order_id=$1 ORDER BY a.version`, [order]);

  // Isolated Finance fixture only. The event processor never obtains or issues these approvals.
  async function command(orderId: string, offsetLimitMinor = 0, recourseRef: string | null = null) {
    const l = (await lines(orderId)).at(-1)!;
    const input = { ...scope, lineId: String(l.id), inputVersion: Number(l.input_version),
      actorId: String(p.founderA), authorizationId: randomUUID() };
    const [grant] = await rows("SELECT id FROM role_grants WHERE role='FIN' AND person_id=$1", [input.actorId]);
    const proof = { ...scope, orderId, inputVersion: input.inputVersion, grantId: grant.id,
      applicationId: l.replacement_application_id, makerDeltaMinor: l.maker_delta_minor,
      expiresAt: '2029-01-01T00:00:00.000Z', recourseRef, offsetLimitMinor };
    await db.query(`INSERT INTO audit_events(id,actor_id,actor_kind,action,subject_type,subject_id,market_id,after,at)
      VALUES($1,$2,'person','fixture.tier_authorized','correction_line',$3,$4,$5,$6)`,
    [input.authorizationId, input.actorId, input.lineId, marketId, proof, clock.now()]);
    return input;
  }
  const post = (input: Awaited<ReturnType<typeof command>>) => tx(c => apply(c, deps, input));
  return { tx, rows, event, enroll, referral, sale, five, refund, close, price, lines, command, post };
}
