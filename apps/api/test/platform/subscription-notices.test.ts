import { randomUUID } from 'node:crypto';
import { Subscriptions } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../src/db/pool';
import { jobHandlers } from '../../src/jobs/registry';
import { FakeSubscriptionGateway } from '../../src/modules/payments/fake-provider';
import { paySubscriptionWebsite } from '../../src/modules/payments/subscriptions';
import { drainJobs } from '../../src/platform/jobs';
import { queueSubscriptionEligibility, queueSubscriptionSweep } from '../../src/platform/subscriptions';
import { makerSubscriptionNotices } from '../../src/platform/subscriptions/notice-history';
import type { Sandbox } from '../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshSandbox } from '../helpers/sandbox';
import { makerId, policy, seed } from '../plan06/benefits/world';
import { enroll, releaseEarnings, seedSecondMaker } from '../plan06/workers/world';

const { makerA, makerB } = SANDBOX_IDS.people;
const jan = '2027-01-01T05:00:00.000Z';
const due = '2027-02-01T05:00:00.000Z';
const deadline = '2027-02-04T05:00:00.000Z';
const timezone = 'America/New_York';

describe('P06-14E · maker subscription notice history', () => {
  let sb: Sandbox;
  let gateway: FakeSubscriptionGateway;
  const worker = () => ({ ...sb.deps, subscriptionWorker: { version: 'sandbox-v1' as const, gateway, policy } });
  const sweep = async () => {
    await queueSubscriptionSweep(worker(), randomUUID(), 5);
    await drainJobs(worker(), jobHandlers, { maxRounds: 60 });
  };
  const history = (actor: string = makerA) => withTx(sb.deps.pool, async tx => {
    await tx.query('SET TRANSACTION READ ONLY');
    const view = await makerSubscriptionNotices(tx, actor, sb.clock);
    expect(Subscriptions.Notices.parse(view)).toEqual(view);
    return view;
  });
  const receipts = async (actor: string = makerA) => (await sb.deps.pool.query(
    `SELECT id,kind,event_key AS key,payload,delivered_at AS at FROM notifications
      WHERE recipient_id=$1 AND channel='in_app' AND kind LIKE 'subscription.%'
      ORDER BY delivered_at DESC,id DESC`, [actor])).rows;
  beforeEach(async () => {
    ({ sb } = await freshSandbox({ clockIso: jan }));
    await withTx(sb.deps.pool, async tx => { await seed(tx); await seedSecondMaker(tx); });
    gateway = new FakeSubscriptionGateway(sb.clock);
  });
  afterEach(async () => { await sb.app.close(); });

  it('binds Arabic receipts to the actual first and renewal invoices through expiry and worker retries', async () => {
    const first = await enroll(sb, gateway, { ar: true });
    await first.choose('earnings');
    await sweep();
    sb.clock.set(due);
    await sweep();
    const { rows: [renewal] } = await sb.deps.pool.query(
      "SELECT id FROM subscription_invoices WHERE agreement_id=$1 AND kind='renewal'", [first.agreementId]);
    sb.clock.set(deadline);
    await sweep();
    const raw = await receipts();
    const snapshot = await history();
    expect(snapshot.owner).toEqual({ actorId: makerA, makerId, marketId: SANDBOX_IDS.markets.pilot, currency: 'USD' });
    expect(snapshot.asOf).toBe(deadline);
    expect(snapshot.notices.map(n => n.id)).toEqual(raw.map(r => r.id));
    expect(snapshot.notices).toHaveLength(6);
    for (const n of snapshot.notices) {
      const receipt = raw.find(r => r.id === n.id);
      expect(n).toMatchObject({ at: receipt.at.toISOString(), locale: 'ar', timezone });
      expect(n.detail).toEqual({ kind: receipt.kind, ...withoutText(receipt.payload) });
      const invoice = ['subscription.shortfall', 'subscription.expiry'].includes(n.detail.kind) ? renewal.id
        : n.detail.kind === 'subscription.route' ? null : first.invoiceId;
      expect(n.invoiceId).toBe(invoice);
    }
    expect(snapshot.notices.map(n => n.detail)).toEqual(expect.arrayContaining([
      { kind: 'subscription.payment', currency: 'USD', amountMinor: 1999 },
      { kind: 'subscription.next_amount', amountMinor: 1999, currency: 'USD', dueLocal: '2027-02-01T00:00:00.000-05:00' },
      { kind: 'subscription.shortfall', currency: 'USD', dueMinor: 1999, shortfallMinor: 1999,
        deadlineLocal: '2027-02-04T00:00:00.000-05:00' },
    ]));
    await sweep();
    expect(await history()).toEqual(snapshot);
    expect(await receipts()).toEqual(raw);
  });

  it('keeps website reminders and invoice-specific funding linked to the exact renewal', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('website');
    await sweep();
    sb.clock.set(due);
    await sweep();
    const { rows: [renewal] } = await sb.deps.pool.query(
      "SELECT id FROM subscription_invoices WHERE agreement_id=$1 AND kind='renewal'", [first.agreementId]);
    sb.clock.advance(1000);
    await first.choose('website', renewal.id);
    await sweep();
    const { notices } = await history();
    expect(notices.every(n => n.locale === 'en')).toBe(true);
    expect(notices.filter(n => n.invoiceId === renewal.id).map(n => n.detail)).toEqual([
      { kind: 'subscription.route', route: 'website', effectiveLocal: '2027-02-01T00:00:01.000-05:00' },
      { kind: 'subscription.website', currency: 'USD', dueMinor: 1999, shortfallMinor: 1999,
        deadlineLocal: '2027-02-04T00:00:00.000-05:00' },
    ]);
  });

  it.each(['earnings', 'website'] as const)('retains the original reminder after renewal via %s', async route => {
    const first = await enroll(sb, gateway);
    await first.choose(route);
    await sweep();
    sb.clock.set(due);
    await sweep();
    const reminder = (await history()).notices[0];
    const invoiceId = reminder.invoiceId!;
    expect(invoiceId).toBeTruthy();
    expect(invoiceId).not.toBe(first.invoiceId);
    expect(reminder.detail.kind).toBe(route === 'earnings' ? 'subscription.shortfall' : 'subscription.website');
    sb.clock.advance(1000);
    if (route === 'website') {
      const { consentId } = await first.choose(route, invoiceId);
      await paySubscriptionWebsite(sb.deps.pool, makerA, sb.clock, policy, randomUUID(), { invoiceId, consentId }, gateway);
    } else {
      await queueSubscriptionEligibility(worker(), await releaseEarnings(sb));
    }
    await sweep();
    const { notices } = await history();
    expect(notices.map(n => n.id)).toEqual((await receipts()).map(r => r.id));
    expect(notices).toContainEqual(reminder);
    expect(notices.filter(n => n.detail.kind === 'subscription.payment').map(n => n.invoiceId))
      .toEqual([invoiceId, first.invoiceId]);
    expect(notices).toContainEqual(expect.objectContaining({ invoiceId, detail: {
      kind: 'subscription.next_amount', amountMinor: 1999, currency: 'USD', dueLocal: '2027-03-01T00:00:00.000-05:00',
    } }));
  });

  it('resolves cancellation and paid term end separately from a grant with no charge', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('cancel');
    const grant = await enroll(sb, gateway, { other: true, grant: true, ar: true });
    await sweep();
    expect((await history(makerB)).notices).toEqual([]);
    sb.clock.set(due);
    await sweep();
    sb.clock.set('2027-03-01T05:00:00Z');
    await sweep();
    const a = await history();
    expect(a.notices.map(n => n.detail.kind).sort()).toEqual([
      'subscription.activation', 'subscription.cancellation', 'subscription.expiry', 'subscription.payment',
    ]);
    expect(a.notices.find(n => n.detail.kind === 'subscription.cancellation')?.invoiceId).toBeNull();
    expect(a.notices[0]).toMatchObject({ invoiceId: first.invoiceId, detail: { kind: 'subscription.expiry' } });
    const b = await history(makerB);
    expect(b.owner).toMatchObject({ actorId: makerB, makerId: CATALOG_IDS.makers.b });
    expect(b.notices.map(n => n.detail.kind)).toEqual(['subscription.expiry', 'subscription.activation']);
    expect(b.notices.every(n => n.locale === 'ar' && n.invoiceId === grant.invoiceId)).toBe(true);
    expect(JSON.stringify(a)).not.toContain(grant.invoiceId);
  });

  it('requires the server actor, excludes other recipients and follows source ownership for copied receipts', async () => {
    await expect(history('invalid')).rejects.toMatchObject({ httpStatus: 401 });
    await expect(history(SANDBOX_IDS.people.founderA)).rejects.toMatchObject({ httpStatus: 404 });
    await enroll(sb, gateway);
    await sweep();
    await sb.deps.pool.query(`
      INSERT INTO notifications(recipient_id,event_key,channel,kind,payload,created_at,attempted_at,delivered_at)
      SELECT $2,event_key,channel,kind,payload,created_at,attempted_at,delivered_at
        FROM notifications WHERE recipient_id=$1 AND kind LIKE 'subscription.%'`, [makerA, makerB]);
    expect(await receipts(makerB)).toHaveLength(3);
    expect((await history(makerB)).notices).toEqual([]);
    expect((await history()).notices).toHaveLength(3);
  });

  it('requires an audited reminder and delivery strictly before its original deadline', async () => {
    const first = await enroll(sb, gateway);
    await first.choose('earnings');
    await sweep();
    sb.clock.set(due);
    await sweep();
    const original = await history();
    expect(original.notices[0].detail.kind).toBe('subscription.shortfall');
    const db = sb.deps.pool;
    // A second incomplete source record has no corresponding audited intent.
    await db.query(`
      WITH missing_audit AS (
        INSERT INTO subscription_events(source,event_ref,agreement_id,invoice_id,kind,payload,occurred_at,recorded_at)
        SELECT source,'synthetic-incomplete',agreement_id,invoice_id,kind,payload,occurred_at,recorded_at
        FROM subscription_events WHERE source='subscription.grace' AND kind='reminder'
        RETURNING id
      )
      INSERT INTO notifications(recipient_id,event_key,channel,kind,payload,created_at,attempted_at,delivered_at)
      SELECT recipient_id,kind||':'||m.id::text,channel,kind,payload,created_at,attempted_at,delivered_at
        FROM notifications CROSS JOIN missing_audit m WHERE kind='subscription.shortfall'`);
    expect(await receipts()).toHaveLength(original.notices.length + 1);
    expect(await history()).toEqual(original);
    sb.clock.set(deadline);
    await db.query("UPDATE notifications SET attempted_at=$1,delivered_at=$1 WHERE kind='subscription.shortfall'", [deadline]);
    expect((await history()).notices).toEqual(original.notices.slice(1));
  });

  it('ignores future and incomplete deliveries, unrelated channels, malformed evidence and injected fields', async () => {
    await enroll(sb, gateway);
    await sweep();
    const initial = await history();
    expect(initial.notices).toHaveLength(3);
    const db = sb.deps.pool;
    await db.query(`
      INSERT INTO notifications(recipient_id,event_key,channel,kind,payload,created_at,attempted_at,delivered_at)
      SELECT recipient_id,event_key,'push',kind,payload,created_at,attempted_at,delivered_at
        FROM notifications WHERE recipient_id=$1 AND kind LIKE 'subscription.%'`, [makerA]);
    await db.query(`UPDATE notifications SET payload=payload||'{"message":"private","link":"omit","actor":"omit"}'::jsonb
      WHERE recipient_id=$1 AND channel='in_app'`, [makerA]);
    expect(await history()).toEqual(initial);
    sb.clock.set('2027-01-01T04:59:59.999Z');
    expect((await history()).notices).toEqual([]);
    sb.clock.set(jan);
    await db.query(`UPDATE notifications SET delivered_at=NULL WHERE kind='subscription.activation'`);
    await db.query(`UPDATE notifications SET payload=payload||'{"amountMinor":1998}'::jsonb WHERE kind='subscription.payment'`);
    await db.query(`UPDATE notifications SET payload=payload||'{"dueLocal":"2027-02-01T05:00:00.000Z"}'::jsonb
      WHERE kind='subscription.next_amount'`);
    expect((await history()).notices).toEqual([]);
  });
});

function withoutText({ message: _message, locale: _locale, ...structured }: Record<string, unknown>) {
  return structured;
}
