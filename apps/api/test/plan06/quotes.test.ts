import { randomUUID } from 'node:crypto';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { withTx, type Pool, type Tx } from '../../src/db/pool';
import { FakeClock } from '../../src/platform/clock';
import { CATALOG_IDS, SANDBOX_IDS } from '../../src/sandbox/seed';
import { freshWorld } from '../helpers/sandbox';
import { subscriptionOfferCommand } from '../../src/modules/markets/subscription-offers';
import {
  billingAnchor, billingDue, requireCurrentSubscriptionQuote, subscriptionQuote,
} from '../../src/modules/markets/subscription-quotes';

const zone = 'America/New_York';
const jan = '2027-01-01T05:00:00.000Z';
const feb = '2027-02-01T05:00:00.000Z';
const mar = '2027-03-01T05:00:00.000Z';
const apr = '2027-04-01T04:00:00.000Z';

describe('P06-03 original local anchor', () => {
  it.each([
    ['2027-01-31T13:47:25.321Z', '2027-02-28T13:47:25.321Z', '2027-03-31T12:47:25.321Z'],
    ['2028-01-31T13:47:25.321Z', '2028-02-29T13:47:25.321Z', '2028-03-31T12:47:25.321Z'],
    ['2027-02-14T07:37:25.321Z', '2027-03-14T07:00:00.000Z', '2027-04-14T06:37:25.321Z'],
    ['2027-10-07T05:30:00.000Z', '2027-11-07T05:30:00.000Z', '2027-12-07T06:30:00.000Z'],
  ])('clamps dates, handles clock changes and restores original time for %s', (first, second, third) => {
    const anchor = billingAnchor(new Date(first), zone);
    expect(billingDue(anchor, 0).toISOString()).toBe(first);
    expect(billingDue(anchor, 1).toISOString()).toBe(second);
    expect(billingDue(anchor, 2).toISOString()).toBe(third);
    expect(anchor.timezone).toBe(zone);
  });

  it('preserves the actual enrollment instant even in the second occurrence of a repeated hour', () => {
    const anchor = billingAnchor(new Date('2027-11-07T06:30:00Z'), zone);
    expect(billingDue(anchor, 0).toISOString()).toBe('2027-11-07T06:30:00.000Z');
    expect(() => billingDue(anchor, 1.2)).toThrow();
    expect(() => billingDue(anchor, -1)).toThrow();
  });
});

const { founderA, founderB, makerA, makerB, buyer1 } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;
const makerId = CATALOG_IDS.makers.a;
const policy = { taxBps: 0, ttlMs: 300_000, version: 'example-1' };
const window = {
  opensAt: jan, endsAt: '2028-01-01T05:00:00Z', qualifiesFrom: jan, qualifiesUntil: '2028-01-01T05:00:00Z',
  currency: 'USD', regularMinor: 2999,
};
const paid = { ...window, kind: 'paid', introMinor: 1999, introMonths: 3 };
const grant = { ...window, kind: 'grant', freeMonths: 1, grantStartsAt: feb, grantEndsAt: mar, endsAt: feb };
let db: Pool;
let clock: FakeClock;
let close: () => Promise<void>;

async function publish(terms: object = paid, target: string | null = null) {
  const scope = { marketId, makerId: target, offerRef: randomUUID(), reason: 'synthetic offer' };
  const act = (action: string) => withTx(db, tx => subscriptionOfferCommand(
    tx, action === 'draft' ? founderA : founderB, clock, randomUUID(), {
      ...scope, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }),
    },
  ));
  await act('draft');
  await act('approve');
  const { body } = await act('publish');
  return { offerId: body.offerId, retire: () => act('retire') };
}
function preview(actor = makerA as string, settings = policy, key: string = randomUUID()) {
  return withTx(db, tx => subscriptionQuote(tx, actor, clock, settings, key));
}
function check(quote: unknown, actor = makerA as string, settings = policy) {
  return withTx(db, tx => requireCurrentSubscriptionQuote(tx, actor, clock, settings, quote));
}

describe('P06-03 quote receipts', () => {
  beforeEach(async () => {
    const { sb } = await freshWorld();
    close = () => sb.app.close();
    db = sb.deps.pool;
    clock = new FakeClock(jan);
    await db.query("INSERT INTO role_grants(person_id,role,granted_at) VALUES ($1,'ADM',$2)", [founderA, jan]);
  });
  afterEach(async () => { await close(); });

  it('shows February as the next renewal, April as the first full price and Basic without an offer', async () => {
    expect(await preview()).toMatchObject({ basic: { totalMinor: 0 }, premium: null });
    await publish();
    const quote = await preview();
    expect(quote.premium).toMatchObject({
      dueNow: { amountMinor: 1999, taxMinor: 0, totalMinor: 1999 },
      coverage: { startsAt: jan, endsAt: feb }, introEndsAt: apr,
      nextRenewal: { dueAt: feb, totalMinor: 1999 },
      firstFullPriceRenewal: { dueAt: apr, totalMinor: 2999 },
    });
    expect(quote.premium!.schedule.map(row => [row.dueAt, row.totalMinor])).toEqual([
      [jan, 1999], [feb, 1999], [mar, 1999], [apr, 2999],
    ]);
    clock.advance(1000);
    await expect(check(quote)).resolves.toEqual(quote);
    expect((await db.query('SELECT 1 FROM subscription_agreements')).rows).toEqual([]);
  });

  it('does not carry a long-lived preview past its first coverage boundary', async () => {
    await publish();
    const policyWithLongTtl = { ...policy, ttlMs: 40 * 86_400_000 };
    const quote = await preview(makerA, policyWithLongTtl);
    expect(quote.expiresAt).toBe(feb);
    clock.set(feb);
    await expect(check(quote, makerA, policyWithLongTtl)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('bounds last-minute quotes by exclusive qualification close but preserves the individual schedule', async () => {
    await publish({ ...paid, qualifiesUntil: feb });
    clock.set('2027-02-01T04:59:59.999Z');
    const quote = await preview();
    expect(quote.expiresAt).toBe(feb);
    expect(quote.premium!.introEndsAt).toBe('2027-05-01T03:59:59.999Z');
    await check(quote);
    clock.advance(1);
    await expect(check(quote)).rejects.toMatchObject({ httpStatus: 409 });
    expect((await preview()).premium).toBeNull();
  });

  it('keeps one localized receipt, charges nothing, rejects substitutions, and invalidates changed terms', async () => {
    const { offerId, retire } = await publish();
    const key = randomUUID();
    const taxed = { ...policy, taxBps: 600 };
    const cached = (locale: string) => withTx(db, tx => subscriptionQuote(tx, makerA, clock, taxed, key, { locale, offerId }));
    const quote = await cached('ar');
    expect(quote).toMatchObject({ locale: 'ar', premium: {
      dueNow: { amountMinor: 1999, taxMinor: 120, totalMinor: 2119 },
      firstFullPriceRenewal: { amountMinor: 2999, taxMinor: 180, totalMinor: 3179 },
      renewalOptions: ['website', 'earnings', 'cancel'], automaticRenewal: false,
    } });
    clock.advance(1000);
    await expect(cached('ar')).resolves.toEqual(quote);
    await expect(cached('en')).rejects.toMatchObject({ httpStatus: 409 });
    expect((await db.query('SELECT 1 FROM audit_events WHERE subject_id=$1', [quote.quoteId])).rowCount).toBe(1);
    expect((await db.query('SELECT 1 FROM outbox WHERE aggregate_id=$1', [quote.quoteId])).rowCount).toBe(1);
    expect((await db.query('SELECT 1 FROM subscription_invoices')).rowCount).toBe(0);
    await expect(check(quote, makerB, taxed)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(preview(buyer1)).rejects.toMatchObject({ httpStatus: 404 });
    await expect(check(quote)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(check({ ...quote, expiresAt: feb }, makerA, taxed)).rejects.toMatchObject({ httpStatus: 409 });
    await expect(check({ ...quote, premium: { ...quote.premium, dueNow: { totalMinor: 1 } } }, makerA, taxed))
      .rejects.toMatchObject({ httpStatus: 409 });
    await retire();
    await expect(check(quote, makerA, taxed)).rejects.toMatchObject({ httpStatus: 409 });
    expect((await preview()).premium).toBeNull();
  });

  it('displays a 72 elapsed hour deadline and freezes the enrollment zone', async () => {
    await publish();
    clock.set('2027-02-13T15:00:00Z');
    const quote = await preview();
    expect(quote.premium!.nextRenewal).toMatchObject({
      dueAt: '2027-03-13T15:00:00.000Z', deadlineAt: '2027-03-16T15:00:00.000Z',
      deadlineLocal: '2027-03-16T11:00:00.000-04:00',
    });
    await db.query("UPDATE markets SET timezone='America/Chicago' WHERE id=$1", [marketId]);
    expect(billingDue(quote.premium!.anchor, 1).toISOString()).toBe('2027-03-13T15:00:00.000Z');
    await expect(check(quote)).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('a targeted grant replaces the paid offer and preserves the three discounted months after it ends', async () => {
    await publish();
    const paidPreview = await preview();
    const { offerId } = await publish(grant, makerId);
    await expect(check(paidPreview)).rejects.toMatchObject({ httpStatus: 409 });
    const quote = await preview();
    expect(quote.premium).toMatchObject({ kind: 'grant', dueNow: { totalMinor: 0 }, nextRenewal: null,
      coverage: { startsAt: feb, endsAt: mar }, schedule: [], automaticRenewal: false });
    await check(quote);
    await priorAgreement(offerId, 'grant');
    expect((await preview()).premium).toBeNull();
    clock.set(mar);
    expect((await preview()).premium!.schedule.map(row => row.totalMinor)).toEqual([1999, 1999, 1999, 2999]);
  });

  it('does not spend the introductory allowance on failed payment or let another enrollment pass while uncertain', async () => {
    const { offerId } = await publish();
    const original = await preview();
    const agreement = await priorAgreement(offerId, 'paid');
    const first = await claim(agreement, false);
    await expect(check(original)).rejects.toMatchObject({ httpStatus: 409 });
    expect((await preview()).premium).toBeNull();
    await db.query(`INSERT INTO subscription_results(attempt_id,outcome,evidence_ref,decided_at)
      VALUES ($1,'failed',$2,$3)`, [first.attemptId, randomUUID(), jan]);
    expect((await preview()).premium!.dueNow.amountMinor).toBe(1999);
  });

  it('a settled paid month consumes enrollment once even after lapse and never changes a different maker', async () => {
    const { offerId } = await publish();
    const agreement = await priorAgreement(offerId, 'paid');
    const first = await claim(agreement, false);
    await withTx(db, tx => settle(tx, first));
    expect((await preview()).premium).toBeNull();
    clock.set(feb);
    const after = (await preview()).premium!;
    expect(after.dueNow.amountMinor).toBe(2999);
    expect(after.introEndsAt).toBeNull();
    expect(after.nextRenewal).toEqual(after.firstFullPriceRenewal);
    expect((await preview(makerB)).premium!.dueNow.amountMinor).toBe(1999);
  });

  it('a renewal attempt with no result still fences a fresh offer after grace expires', async () => {
    const { offerId } = await publish();
    const agreement = await priorAgreement(offerId, 'paid');
    const first = await claim(agreement, false);
    await withTx(db, tx => settle(tx, first));
    const renewal = await claim(agreement, true);
    clock.set('2027-02-04T05:00:00.000Z');
    expect(await preview()).toMatchObject({ basic: { selectable: true }, premium: null });
    const fail = (id: string) => db.query(`INSERT INTO subscription_results(attempt_id,outcome,evidence_ref,decided_at)
      VALUES ($1,'failed',$2,$3)`, [id, randomUUID(), feb]);
    await fail(renewal.attemptId);
    expect((await preview()).premium!.dueNow.totalMinor).toBe(2999);
    const { rows: [retry] } = await db.query(`INSERT INTO subscription_attempts
      (invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at)
      SELECT invoice_id,consent_id,2,route,amount_minor,currency,$1,started_at
      FROM subscription_attempts WHERE id=$2 RETURNING id`, [randomUUID(), renewal.attemptId]);
    clock.set(apr);
    expect((await preview()).premium).toBeNull();
    await fail(retry.id);
    expect((await preview()).premium!.dueNow.totalMinor).toBe(2999);
  });

  it('rechecks expiry after a wait for the shared maker payout scope', async () => {
    await publish();
    const quote = await preview();
    const tx = await db.connect();
    await tx.query('BEGIN');
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('payout:' || $1::uuid::text, 0))", [makerId]);
    const result = check(quote).catch((error: unknown) => error);
    try {
      await expect.poll(async () => (await db.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())"
      )).rowCount, { timeout: 5000 }).toBe(1);
      clock.set(quote.expiresAt);
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
    await expect(result).resolves.toMatchObject({ httpStatus: 409 });
  });
});

async function priorAgreement(offerId: string, kind: 'paid' | 'grant') {
  const { rows: [row] } = await db.query<{ id: string }>(
    `INSERT INTO subscription_agreements
       (offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at)
     VALUES ($1,$2,$3,$4,'USD',$5,'en',$6,$7,$8,$9) RETURNING id`,
    [offerId, kind, makerId, marketId, makerA, kind === 'grant' ? grant : paid,
      kind === 'grant' ? '2027-02-01' : '2027-01-01', zone, jan]);
  return row.id;
}

async function claim(agreement: string, renewal: boolean) {
  const start = renewal ? feb : jan;
  const { rows: [bill] } = await db.query<{ id: string }>(
    `INSERT INTO subscription_invoices
       (agreement_id,maker_id,market_id,currency,kind,amount_minor,terms,starts_at,ends_at,due_at)
     VALUES ($1,$2,$3,'USD',$4,1999,$5,$6,$7,$6) RETURNING id`,
    [agreement, makerId, marketId, renewal ? 'renewal' : 'first', paid, start, renewal ? mar : feb]);
  const { rows: [choice] } = await db.query<{ id: string }>(
    `INSERT INTO subscription_consents(agreement_id,maker_id,actor_id,version,route,terms,effective_at)
     VALUES ($1,$2,$3,$4,'website',$5,$6) RETURNING id`, [agreement, makerId, makerA, renewal ? 2 : 1, paid, start]);
  const { rows: [attempt] } = await db.query<{ id: string }>(
    `INSERT INTO subscription_attempts(invoice_id,consent_id,number,route,amount_minor,currency,request_ref,started_at)
     VALUES ($1,$2,1,'website',1999,'USD',$3,$4) RETURNING id`, [bill.id, choice.id, randomUUID(), start]);
  return { invoiceId: bill.id, attemptId: attempt.id };
}

async function settle(tx: Tx, first: Awaited<ReturnType<typeof claim>>) {
  const { rows: [journal] } = await tx.query<{ id: string }>(
    `INSERT INTO journals(kind,economic_event_key,currency,posting_count,posted_at)
     VALUES ('subscription_collection',$1,'USD',2,$2) RETURNING id`, ['subscription:' + first.invoiceId, jan]);
  await tx.query(`INSERT INTO postings(journal_id,account,amount_minor,currency) VALUES
    ($1,'asset:processor_clearing',1999,'USD'),($1,'revenue:subscription',-1999,'USD')`, [journal.id]);
  await tx.query(`INSERT INTO subscription_results(attempt_id,outcome,journal_id,evidence_ref,decided_at)
    VALUES ($1,'settled',$2,$3,$4)`, [first.attemptId, journal.id, randomUUID(), jan]);
}
