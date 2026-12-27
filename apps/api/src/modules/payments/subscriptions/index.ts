import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import { owner, record, stale, uuid, validKey, type ConsentPolicy } from './acceptance';
import { describe, parseChoice } from './funding';
import { closeCanceledGrace } from './grace';

export { readSubscriptionTransition } from './transitions';

export { acceptSubscriptionQuote, requireEnrollmentConsent, type Acceptance, type ConsentPolicy } from './acceptance';
export { renewalPreference } from './funding';

const previewEvent = 'subscription_funding.previewed';
const confirmation = z.strictObject({ accepted:z.literal(true), preview:z.unknown() });
const previewRef = z.object({ id:uuid, choice:z.unknown() });
type Preview = Awaited<ReturnType<typeof describe>> & { id:string };
type Receipt = Preview & { consentId:string; version:number; effectiveAt:string; recordedAt:string };

function timely(preview: Preview, clock: Clock) {
  if (!(clock.now().getTime() < Date.parse(preview.validUntil))) throw stale();
}

/** Capture the exact period displayed, so changing even a valid route requires another preview. */
export async function previewSubscriptionFunding(tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy,
  choice: unknown): Promise<Preview> {
  const who = await owner(tx,personId);
  const at = clock.now();
  const preview = { id:randomUUID(), ...await describe(tx, who, clock, policy, parseChoice(choice), at) };
  await record(tx, who, previewEvent, preview.id, 1, preview, at);
  timely(preview,clock);
  return preview;
}

export async function confirmSubscriptionFunding(tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy,
  key: string, body: unknown): Promise<Receipt> {
  const who = await owner(tx,personId);
  validKey(key);
  const request = confirmation.safeParse(body);
  if (!request.success) throw err.invalid('explicit_consent_required');
  const input = request.data.preview;
  const ref = previewRef.safeParse(input);
  if (!ref.success) throw err.invalid('invalid_funding_preview');
  const { actorId, makerId } = who;
  const event = 'subscription_funding.confirmed';
  const result = await runIdempotent(tx, { actorId, verb:event, key, body:{ who, input }, now:clock.now() }, async () => {
    const { id } = ref.data;
    const { rows: [stored] } = await tx.query<{ after: Preview; at: Date }>(
      `SELECT after,at FROM audit_events WHERE subject_type='subscription_consent'
       AND action=$1 AND subject_id=$2 AND actor_id=$3 AND market_id=$4`, [previewEvent,id,actorId,who.marketId]);
    if (!stored) throw err.notFound();
    if (!isDeepStrictEqual(stored.after,input)) throw stale();
    const choice = parseChoice(ref.data.choice);
    const preview = { id, ...await describe(tx,who,clock,policy,choice,stored.at) };
    if (!isDeepStrictEqual(stored.after,preview)) throw stale();
    const at = clock.now();
    if (at < stored.at) throw stale();
    const effectiveAt = preview.effective === 'immediate' ? at.toISOString() : preview.effective;
    const version = preview.expectedVersion + 1;
    const consentId = randomUUID();
    const { coverageAfter } = preview.transition;
    const transition = { ...preview.transition, effectiveAt,
      coverageAfter:coverageAfter==='immediate' ? effectiveAt : coverageAfter };
    const receipt = { ...preview, transition, consentId, version, effectiveAt, recordedAt:at.toISOString() };
    await tx.query(
      `INSERT INTO subscription_consents
       (id,agreement_id,maker_id,actor_id,version,route,invoice_id,terms,effective_at,recorded_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [consentId,choice.agreementId,makerId,actorId,version,preview.route,
        choice.action === 'invoice' ? choice.invoiceId : null,receipt,effectiveAt,at]);
    await record(tx,who,event,consentId,version,receipt,at);
    if (choice.action==='cancel' && preview.affectedInvoiceId) {
      await closeCanceledGrace(tx,preview.affectedInvoiceId,clock);
    }
    return { statusCode:201, body:receipt };
  });
  const receipt = result.body as Receipt;
  if (!result.replayed) timely(receipt,clock);
  return receipt;
}

export { enrollSubscription, grantActive } from './enrollment';
export type { Enrollment, FirstCharge, FakeEnrollmentGateway } from './first-charge';
export { materializeRenewal } from './invoice';
export { collectRenewalEarnings, previewRenewalEarnings, reviewSubscriptionRefund } from './earnings';
export { runSubscriptionGrace, currentGraceReminder, graceCandidates } from './grace';
export { paySubscriptionWebsite } from './website';
export { reconcileSubscriptionWebsite } from './website-evidence';
export type { WebsiteReceipt } from './website-records';
export type { WebsiteGateway, WebsiteRequest } from '../provider';
