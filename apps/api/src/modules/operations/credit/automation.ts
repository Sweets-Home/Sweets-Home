import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { SANDBOX_IDS } from '../../../sandbox/seed';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority, requireAnyRole } from '../../identity/actor';
import { lockOrder, makerPersonId, withoutDropped } from '../../orders/repo';
import { hexDigest, uuid } from '../../orders/validation';
import { nonCaseRemediesMinor } from '../approval-terms';
import { lockRemedyCapture } from '../remedy-cash';
import { caseContext } from './cases';
import { marketFields, requireMarket, requireSandbox } from './scope';

// Match governance's two sandbox signers. Appointing another platform
// Owner does not expand authority to approve or revoke goodwill rules.
const founders: readonly string[] = [SANDBOX_IDS.people.founderA, SANDBOX_IDS.people.founderB];

const ruleSchema = z.strictObject({
  ...marketFields, id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/), revision: z.int().positive().max(2147483647),
  action: z.literal('goodwill_credit'), criteriaDigest: hexDigest, maxMinor: z.int().positive().max(1500),
});
export type Rule = z.infer<typeof ruleSchema>;
interface Vote {
  revision: number; termsHash: string; personId: string; grantId: string;
  expiresAt: Date | null; at: Date; decision: 'approve' | 'revoke';
}

async function votes(tx: Tx, rule: Rule) {
  await requireMarket(tx, rule.marketId);
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['credit-rule:' + rule.marketId + ':' + rule.id]);
  const { rows } = await tx.query<Vote>(
    `SELECT revision, terms_hash AS "termsHash", person_id AS "personId", grant_id AS "grantId",
      grant_expires_at AS "expiresAt", recorded_at AS at, decision
     FROM sandbox_rule_reviews WHERE rule_id=$1 AND market_id=$2 AND revision >= $3`,
    [rule.id, rule.marketId, rule.revision]);
  return rows;
}

/** Record decisions about a criteria digest. No criteria runner, financial
 * action, approval-request signature or job dispatch is supplied here. */
export async function reviewAutomation(tx: Tx, deps: AppDeps, personId: string, input: Rule, decision: Vote['decision']) {
  requireSandbox(deps);
  const rule = ruleSchema.parse(input);
  z.enum(['approve','revoke']).parse(decision);
  const prior = await votes(tx, rule);
  const { actor, now } = await lockActorAuthority(tx, uuid.parse(personId), () => deps.clock.now());
  const grant = actor.grants.find(g => g.role === 'OWN' && g.marketId === null);
  if (!grant || !founders.includes(actor.personId)) throw err.forbidden('founder_required');
  const hash = digest(rule);
  if (prior.some(v => v.revision !== rule.revision || v.termsHash !== hash)) throw err.conflict('rule_terms_changed');
  const own = prior.find(v => v.personId === actor.personId && v.decision === decision);
  if (own) {
    if (own.grantId !== grant.id || (own.expiresAt && now >= own.expiresAt)) throw err.forbidden('missing_grant');
    return;
  }
  if (prior.some(v => v.decision === 'revoke')) throw err.conflict('rule_revoked');
  await tx.query(
    `INSERT INTO sandbox_rule_reviews
       (rule_id,revision,market_id,terms_hash,terms,person_id,grant_id,grant_expires_at,decision,recorded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [rule.id, rule.revision, rule.marketId, hash, rule, actor.personId, grant.id, grant.expiresAt, decision, now]);
  await recordAudit(tx, { actorId: actor.personId, action: 'credit.rule_' + decision, subjectType: 'market',
    subjectId: rule.marketId, marketId: rule.marketId, after: { hash, grantId: grant.id }, at: now });
  if (grant.expiresAt && deps.clock.now() >= grant.expiresAt) throw err.forbidden('missing_grant');
}

const assessment = z.strictObject({ rule: ruleSchema, orderId: uuid, amountMinor: z.int().positive() });

/** Advisory preconditions only. No real automation is installed. A future
 * executor must verify the signed objective criteria and recheck everything
 * in the same order-locked transaction as its effects. */
export async function automationEligibility(tx: Tx, deps: AppDeps, personId: string, input: z.infer<typeof assessment>) {
  requireSandbox(deps);
  const { rule, orderId, amountMinor } = assessment.parse(input);
  const order = await lockOrder(tx, orderId);
  const staffId = uuid.parse(personId);
  if (order.marketId !== rule.marketId || order.currency !== rule.currency || staffId === order.customerId
    || staffId === await makerPersonId(tx, order.makerId)) throw err.notFound('order_not_found');
  const prior = await votes(tx, rule);
  const { actor } = await lockActorAuthority(tx, staffId, () => deps.clock.now());
  requireAnyRole(actor, ['SUP','LEAD','FIN','OWN'], rule.marketId);
  if (prior.some(v => v.personId === staffId)) throw err.forbidden('rule_self_review');
  const deny = { eligible: false, executionEnabled: false } as const;
  if (order.status !== 'completed' || order.paymentStatus !== 'succeeded' || amountMinor > rule.maxMinor
    || prior.length !== founders.length || !founders.every(id => prior.some(v => v.personId === id))
    || prior.some(v => v.revision !== rule.revision || v.decision !== 'approve' || v.termsHash !== digest(rule))) return deny;

  const capture = await lockRemedyCapture(tx, order);
  const cases = await caseContext(tx, order.id);
  if (!cases.available || cases.unresolved) return deny;
  const aggregate = BigInt(await nonCaseRemediesMinor(tx, order.id)) + BigInt(cases.debitMinor) + BigInt(amountMinor);
  if (aggregate > BigInt(rule.maxMinor)) return deny;
  const { rows: [schema] } = await tx.query("SELECT to_regclass('payout_recovery_events') AS disputes");
  if (!schema.disputes) return deny;
  const risk = await tx.query(
    `SELECT 1 WHERE
       NOT EXISTS (SELECT 1 FROM payment_attempts WHERE id=$2 AND provider='fake' AND environment='test' AND provider_account=$3)
       OR EXISTS (SELECT 1 FROM payout_recovery_events WHERE seller_order_id=$1 AND event->>'kind'='dispute')
       OR EXISTS (SELECT 1 FROM approval_requests WHERE subject_id=$1 AND status <> 'rejected' AND executed_at IS NULL)
       OR EXISTS (SELECT 1 FROM refund_reservations rr WHERE rr.seller_order_id=$1
         AND rr.settled_at IS NULL ${await withoutDropped(tx, 'rr.id')})
       OR EXISTS (SELECT 1 FROM payment_reconciliation_exceptions WHERE seller_order_id=$1 AND status='open')
       OR EXISTS (SELECT 1 FROM reconciliation_exceptions WHERE (seller_order_id=$1 OR payment_attempt_id=$2) AND status='open')`,
    [order.id, capture.id, deps.payments.account]);
  if (risk.rowCount) return deny;

  const { rows: grants } = await tx.query<{ id: string; person: string; granted: Date; expires: Date | null }>(
    `SELECT id, person_id AS person, granted_at AS granted, expires_at AS expires FROM role_grants
     WHERE id=ANY($1::uuid[]) AND role='OWN' AND market_id IS NULL AND revoked_at IS NULL ORDER BY id FOR SHARE`,
    [prior.map(v => v.grantId)]);
  const now = deps.clock.now();
  if (prior.some(v => !grants.some(g => g.id === v.grantId && g.person === v.personId && g.granted <= v.at
    && v.at <= now && (!g.expires || now < g.expires) && (!v.expiresAt || now < v.expiresAt)))) return deny;
  requireAnyRole({ ...actor, grants: actor.grants.filter(g => !g.expiresAt || now < g.expiresAt) },
    ['SUP','LEAD','FIN','OWN'], rule.marketId);
  return { eligible: true, executionEnabled: false, aggregateMinor: Number(aggregate) } as const;
}
