import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Pool, type Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import { reviewOpen } from './website-records';
import { lockActorAuthority, requireAnyRole } from '../../identity/actor';
import { startsWith } from '../../markets/subscription-quotes';
import {
  owner, requireEnrollmentConsent, stale, uuid, validKey, type Acceptance, type ConsentPolicy, type Owner,
} from './acceptance';
import {
  completeFirstCharge, enrollmentEvent, type Enrollment, type FakeEnrollmentGateway, type FirstCharge,
} from './first-charge';

const command = z.strictObject({ acceptanceId:uuid });

async function previous(tx: Tx, who: Owner, acceptanceId: string) {
  const { rows:[receipt] } = await tx.query<Enrollment>(
    `SELECT a.id AS "agreementId", i.id AS "invoiceId",
      CASE WHEN i.kind='grant' THEN 'granted' ELSE coalesce(r.outcome,'reconcile') END AS status
     FROM subscription_agreements a JOIN subscription_invoices i ON i.agreement_id=a.id AND i.kind IN ('first','grant')
     LEFT JOIN subscription_results r ON r.invoice_id=i.id AND r.number=1
     WHERE a.actor_id=$1 AND a.maker_id=$2 AND a.market_id=$3 AND a.currency=$4 AND a.terms->>'id'=$5`,
    [who.actorId, who.makerId, who.marketId, who.currency, acceptanceId]);
  return receipt;
}

async function grantAuthority(tx: Tx, who: Owner, offerId: string, clock: Clock) {
  const { rows:[proof] } = await tx.query<{ issuerId:string; approverId:string; approvedAt:Date; approvalId:string }>(
    `SELECT o.author_id AS "issuerId", p.approver_id AS "approverId", p.approved_at AS "approvedAt", p.id AS "approvalId"
     FROM subscription_offers o JOIN subscription_publications p ON p.offer_id=o.id
     WHERE o.id=$1 AND o.maker_id=$2 AND o.market_id=$3 AND o.kind='grant' AND o.author_id<>p.approver_id`,
    [offerId, who.makerId, who.marketId]);
  if (!proof) throw stale();
  const issuer = await lockActorAuthority(tx, proof.issuerId, () => clock.now());
  const approver = await lockActorAuthority(tx, proof.approverId, () => clock.now());
  // Both clocks must reflect waits for either signer.
  const now = clock.now();
  for (const actor of [issuer.actor, approver.actor]) {
    actor.grants = actor.grants.filter(g => !g.expiresAt || now < g.expiresAt);
  }
  requireAnyRole(issuer.actor, ['ADM'], who.marketId);
  requireAnyRole(approver.actor, ['OWN'], null);
  return proof;
}

function timely(a: Acceptance, at: Date) {
  if (at < new Date(a.acceptedAt) || at >= new Date(a.quote.expiresAt)) throw stale();
  // Acceptance started the month. Claim the payment at once, or ask again rather than shorten it.
  if (a.route === 'website' && !startsWith(new Date(a.quote.premium!.coverage.startsAt), at)) throw stale();
}

async function prepare(tx: Tx, who: Owner, a: Acceptance, clock: Clock) {
  const p = a.quote.premium!;
  const grant = a.route === 'grant';
  if (!grant && await reviewOpen(tx,who)) throw stale();
  const proof = grant ? await grantAuthority(tx, who, p.offerId, clock) : null;
  const now = clock.now();
  timely(a, now);
  const { startsAt, endsAt } = p.coverage;
  const { totalMinor, taxMinor } = p.dueNow;
  if ((await tx.query('SELECT 1 FROM subscription_invoices WHERE maker_id=$1 AND starts_at=$2',
    [who.makerId, startsAt])).rowCount) throw stale();
  const agreementId = randomUUID();
  const invoiceId = randomUUID();
  const receipt: Enrollment = { agreementId, invoiceId, status: grant ? 'granted' : 'reconcile' };
  await tx.query(
    `INSERT INTO subscription_agreements
      (id,offer_id,kind,maker_id,market_id,currency,actor_id,locale,terms,anchor_local,timezone,accepted_at,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [agreementId, p.offerId, p.kind, who.makerId, who.marketId, who.currency, who.actorId, a.quote.locale,
      a, p.anchor.anchorLocal, p.anchor.timezone, a.acceptedAt, now]);
  await tx.query(
    `INSERT INTO subscription_invoices
      (id,agreement_id,maker_id,market_id,currency,kind,amount_minor,tax_minor,terms,starts_at,ends_at,due_at,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$10,$12)`,
    [invoiceId, agreementId, who.makerId, who.marketId, who.currency, grant ? 'grant' : 'first',
      totalMinor, taxMinor, a, startsAt, endsAt, now]);
  if (proof) {
    await tx.query('INSERT INTO subscription_periods(invoice_id,recorded_at) VALUES ($1,$2)', [invoiceId, now]);
    await enrollmentEvent(tx, who, receipt, 'granted', { ...proof, acceptanceId:a.id, startsAt, endsAt }, now);
    // Durable notice schedule for P06-14. Do not enqueue an unregistered job.
    await enrollmentEvent(tx, who, receipt, 'grant_ending', { dueAt:endsAt, endsAt, locale:a.quote.locale }, now);
    return { receipt };
  }

  const consentId = randomUUID();
  const attemptId = randomUUID();
  const request: FirstCharge = {
    attemptId, invoiceId, requestRef:'fake:first:'+invoiceId, amountMinor:totalMinor,
    currency:who.currency, startedAt:now.toISOString(),
  };
  await tx.query(
    `INSERT INTO subscription_consents
      (id,agreement_id,maker_id,actor_id,version,route,invoice_id,terms,effective_at,recorded_at)
     VALUES ($1,$2,$3,$4,1,'website',$5,$6,$7,$8)`,
    [consentId, agreementId, who.makerId, who.actorId, invoiceId, a, a.acceptedAt, now]);
  await tx.query(
    `INSERT INTO subscription_attempts
      (id,invoice_id,agreement_id,consent_id,number,route,amount_minor,currency,request_ref,started_at,recorded_at)
     VALUES ($1,$2,$3,$4,1,'website',$5,$6,$7,$8,$8)`,
    [attemptId, invoiceId, agreementId, consentId, totalMinor, who.currency, request.requestRef, now]);
  await enrollmentEvent(tx, who, receipt, 'first_claimed', { acceptanceId:a.id, attemptId, consentId }, now);
  return { receipt, request };
}

/** Internal sandbox only. One actor-bound command receipt and one claim per acceptance.
 * Only the committing creator owns the single outbound call. A crash after commit requires reconciliation. */
export async function enrollSubscription(db: Pool, personId: string, clock: Clock, policy: ConsentPolicy,
  key: string, body: unknown, provider: FakeEnrollmentGateway): Promise<Enrollment> {
  if (provider?.mode !== 'fake' || typeof provider.charge !== 'function') throw err.invalid('fake_provider_required');
  validKey(key);
  const parsed = command.safeParse(body);
  if (!parsed.success) throw err.invalid('invalid_enrollment');
  const { acceptanceId } = parsed.data;
  const claim = await withTx(db, async tx => {
    const who = await owner(tx, personId);
    let acceptance: Acceptance | undefined;
    let request: FirstCharge | undefined;
    const result = await runIdempotent(tx, {
      actorId:who.actorId, verb:'subscription.enroll', key, body:{ who, acceptanceId }, now:clock.now(),
    }, async () => {
      const prior = await previous(tx, who, acceptanceId);
      if (prior) return { statusCode:200, body:prior };
      acceptance = await requireEnrollmentConsent(tx, who.actorId, clock, policy, acceptanceId);
      const prepared = await prepare(tx, who, acceptance, clock);
      request = prepared.request;
      return { statusCode:201, body:prepared.receipt };
    });
    const receipt = result.replayed ? await previous(tx, who, acceptanceId) : result.body as Enrollment;
    if (!receipt) throw stale();
    if (acceptance) {
      if (acceptance.route === 'grant') await grantAuthority(tx, who, acceptance.quote.premium!.offerId, clock);
      timely(acceptance, clock.now());
    }
    return { receipt, request, who, starts:acceptance?.quote.premium!.coverage.startsAt };
  });
  if (!claim.request) return claim.receipt;
  let proof: unknown;
  const dispatched = startsWith(new Date(claim.starts!), clock.now());
  if (dispatched) {
    try { proof = await provider.charge({ ...claim.request }); }
    catch { /* No raw provider errors, retries or assumed failures. */ }
  }
  return withTx(db, tx => completeFirstCharge(tx, claim.who, claim.receipt, claim.request!, dispatched, proof, clock));
}

export async function grantActive(tx: Tx, personId: string, clock: Clock) {
  const who = await owner(tx, personId);
  const { rows } = await tx.query<{ starts:Date; ends:Date }>(
    `SELECT p.starts_at AS starts, coalesce(p.closed_at,p.ends_at) AS ends
     FROM subscription_periods p JOIN subscription_invoices i ON p.invoice_id=i.id
     WHERE p.maker_id=$1 AND i.market_id=$2 AND i.kind='grant'`, [who.makerId, who.marketId]);
  const now = clock.now();
  return rows.some(p => p.starts <= now && now < p.ends);
}
