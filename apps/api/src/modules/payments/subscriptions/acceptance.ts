import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import { appendOutbox } from '../../../platform/outbox';
import { getMakerByPerson } from '../../catalog/makers';
import { lockPayoutScope, type PayoutScope } from '../../ledger/payouts/inputs';
import {
  quoteRestarted, requireCurrentSubscriptionQuote, restartSubscriptionQuote, type SandboxQuotePolicy, type SubscriptionQuote,
} from '../../markets/subscription-quotes';

export interface ConsentPolicy {
  agreementVersion: string;
  quote: SandboxQuotePolicy;
}

export const uuid = z.uuid().toLowerCase();
const version = z.string().min(1).max(100).refine(v => v.trim() === v && !v.includes('\0'));
const acceptance = z.strictObject({
  accepted: z.literal(true), quote: z.unknown(), agreementVersion: version, route: z.enum(['website','grant']),
});
const event = 'subscription_quote.accepted';
export const stale = () => err.conflict('refresh_subscription_consent');
export type Owner = PayoutScope & { actorId: string };

export async function owner(tx: Tx, personId: string): Promise<Owner> {
  const person = uuid.safeParse(personId);
  if (!person.success) throw err.unauthenticated();
  const { rows: [scope] } = await tx.query<PayoutScope>(
    `SELECT k.id AS "makerId", k.market_id AS "marketId", m.currency FROM makers k
     JOIN markets m ON m.id=k.market_id WHERE k.person_id=$1`, [person.data]);
  if (!scope) throw err.notFound();
  await lockPayoutScope(tx, scope);
  const maker = await getMakerByPerson(tx, person.data);
  if (maker?.id !== scope.makerId) throw err.notFound();
  return { actorId: person.data, ...scope };
}

export function validKey(key: string) {
  if (typeof key !== 'string' || key.trim().length < 8 || key.length > 200 || key.includes('\0')) {
    throw err.invalid('invalid_subscription_key');
  }
}

export async function record(tx: Tx, who: Owner, action: string, id: string, revision: number,
  after: unknown, at: Date) {
  const { actorId, marketId } = who;
  const subjectType = 'subscription_consent';
  await recordAudit(tx, { actorId, marketId, action, subjectType, subjectId: id, after, at });
  await appendOutbox(tx, { marketId, aggregateType: subjectType, aggregateId: id,
    aggregateVersion: revision, eventType: action, occurredAt: at, payload: { id, revision } });
}

export interface Acceptance {
  id: string;
  actorId: string;
  quote: SubscriptionQuote;
  route: 'website' | 'grant';
  agreementVersion: string;
  acceptedAt: string;
}

export async function acceptedTerms(tx: Tx, who: Owner, id: string): Promise<Acceptance> {
  if (!uuid.safeParse(id).success) throw err.invalid('invalid_acceptance');
  const { rows: [row] } = await tx.query<{ after: Acceptance }>(
    `SELECT after FROM audit_events WHERE subject_type='subscription_consent'
     AND action=$1 AND subject_id=$2 AND actor_id=$3 AND market_id=$4`,
    [event, id, who.actorId, who.marketId]);
  if (!row || row.after.actorId !== who.actorId || row.after.quote.makerId !== who.makerId ||
      row.after.quote.marketId !== who.marketId || row.after.quote.currency !== who.currency) throw err.notFound();
  return row.after;
}

/** Historical receipts describe consent only. Enrollment must verify the unexpired terms again. */
export async function requireEnrollmentConsent(tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy,
  acceptanceId: string) {
  const who = await owner(tx, personId);
  const terms = await acceptedTerms(tx, who, acceptanceId);
  if (terms.agreementVersion !== policy.agreementVersion) throw stale();
  await requireCurrentSubscriptionQuote(tx, who.actorId, clock, policy.quote, terms.quote);
  if (clock.now() < new Date(terms.acceptedAt)) throw stale();
  return terms;
}

export async function acceptSubscriptionQuote(tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy,
  key: string, body: unknown): Promise<Acceptance> {
  const who = await owner(tx, personId);
  validKey(key);
  const parsed = acceptance.safeParse(body);
  if (!parsed.success) throw err.invalid('explicit_enrollment_required');
  const input = parsed.data;
  const { actorId } = who;
  const result = await runIdempotent(tx, { actorId, verb: event, key, body: { who, input }, now: clock.now() }, async () => {
    if (input.agreementVersion !== policy.agreementVersion) throw stale();
    const shown = await requireCurrentSubscriptionQuote(tx, actorId, clock, policy.quote, input.quote);
    if (input.route !== (shown.premium!.kind === 'grant' ? 'grant' : 'website')) throw stale();
    // One presentation can be accepted only once, even if a double click generated a different key.
    if ((await tx.query(
      `SELECT 1 FROM audit_events WHERE subject_type='subscription_consent' AND action=$1 AND actor_id=$2
        AND after->'quote'->>'quoteId'=$3 LIMIT 1`, [event, actorId, shown.quoteId])).rowCount || await quoteRestarted(tx, shown.quoteId)) throw stale();
    const quote = await restartSubscriptionQuote(tx, actorId, clock, policy.quote, shown);
    const at = clock.now();
    const receipt: Acceptance = { id: randomUUID(), actorId, quote, agreementVersion: input.agreementVersion,
      route: input.route, acceptedAt: at.toISOString() };
    await record(tx, who, event, receipt.id, 1, receipt, at);
    return { statusCode: 201, body: receipt };
  });
  const receipt = result.body as Acceptance;
  // Includes time spent waiting for receipt, audit and outbox writes. A replay never reauthorizes.
  if (!result.replayed) await requireEnrollmentConsent(tx, actorId, clock, policy, receipt.id);
  return receipt;
}
