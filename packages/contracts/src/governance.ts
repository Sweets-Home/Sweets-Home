import { z } from 'zod';

const id = z.uuid().toLowerCase();
const at = z.iso.datetime();
const instant = z.iso.datetime({ offset: true, precision: 3 }).transform(value => new Date(value).toISOString());
const reason = z.string().trim().min(3).max(500).refine(s => !s.includes('\0'));
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const phase = z.enum(['initial','joint_reconsideration']);
const access = { personId: id, role: z.enum(['OWN','FIN']), marketId: id.nullable(), expiresAt: instant.nullable(), reason };
export const GovernanceProposal = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('grant'), ...access }),
  z.strictObject({ action: z.literal('revoke'), ...access, grantId: id }),
  z.strictObject({ action: z.literal('platform_bank'), providerChangeRef: id, reason }),
  z.strictObject({ action: z.literal('refund_limit'), marketId: id, currency: z.string().regex(/^[A-Z]{3}$/),
    role: z.enum(['SUP','LEAD','OWN']), amountMinor: z.int().nonnegative().max(2_147_483_647), reason }),
  z.strictObject({ action: z.literal('suspend'), marketId: id, makerId: id, evidenceRef: id, responseDueAt: instant, reason }),
]).refine(t => !('personId' in t && t.role === 'OWN' && t.marketId !== null));
export type GovernanceProposal = z.infer<typeof GovernanceProposal>;
const vote = z.strictObject({ decision: z.enum(['approve','reject','lift','uphold']), reason });
export const GovernanceDecision = vote.extend({ termsHash: hash });
export type GovernanceDecision = z.infer<typeof GovernanceDecision>;
export const SuspensionStatement = z.strictObject({ statement: reason });
export type SuspensionStatement = z.infer<typeof SuspensionStatement>;

const execution = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['granted','revoked']), grantId: id }),
  z.strictObject({ status: z.literal('suspended'), appealBy: at }),
  z.strictObject({ status: z.enum(['rejected','recorded','lifted','upheld']) }),
]);
const status = z.enum(['pending','rejected','granted','revoked','recorded','suspended','lifted','upheld']);
const result = z.strictObject({
  requestId: id, termsHash: hash, phase, status, disagreement: z.boolean(), appealBy: at.nullable(),
});
type Result = z.infer<typeof result>;
function validResult(r: Pick<Result, 'phase' | 'disagreement' | 'status' | 'appealBy'>) {
  const joint = r.phase === 'joint_reconsideration';
  if (r.disagreement && r.status !== 'pending') return false;
  if (joint ? !['pending','lifted','upheld'].includes(r.status) : ['lifted','upheld'].includes(r.status)) return false;
  return !!r.appealBy === (r.status === 'suspended' || joint);
}
export const GovernanceReceipt = result.extend({ grantId: id.optional() })
  .refine(validResult).refine(r => !!r.grantId === ['granted','revoked'].includes(r.status));
export type GovernanceReceipt = z.infer<typeof GovernanceReceipt>;

const event = { phase, termsHash: hash, at };
const noGrant = { grantId: z.null(), grantExpiresAt: z.null() };
const ballot = z.strictObject({ ...event, kind: z.literal('vote'), actorId: id,
  grantId: id, grantExpiresAt: at.nullable(), payload: vote });
const historyEvent = z.discriminatedUnion('kind', [
  ballot,
  z.strictObject({ ...event, ...noGrant, kind: z.enum(['response','appeal']), actorId: id, payload: SuspensionStatement }),
  z.strictObject({ ...event, ...noGrant, kind: z.literal('execution'), actorId: z.null(), payload: execution }),
]);
function subject(t: GovernanceProposal) {
  switch (t.action) {
    case 'platform_bank': return t.action;
    case 'refund_limit': return [t.action, t.marketId, t.role].join(':');
    case 'suspend': return [t.action, t.makerId].join(':');
    default: return ['access', t.personId, t.role, t.marketId ?? 'platform'].join(':');
  }
}

function appliedSetting(terms: GovernanceProposal, outcome: Result['status']) {
  switch (terms.action) {
    case 'grant': return outcome === 'granted';
    case 'revoke': return outcome === 'revoked';
    case 'refund_limit':
    case 'platform_bank': return outcome === 'recorded';
    case 'suspend': return ['suspended','lifted','upheld'].includes(outcome);
  }
}

export const GovernanceReview = result.extend({
  subjectKey: z.string(), proposedBy: id, previousRequestId: id.nullable(), subjectPersonId: id.nullable(),
  marketId: id.nullable(), terms: GovernanceProposal, history: z.array(historyEvent), votes: z.array(ballot).max(2),
  response: reason.nullable(), appeal: reason.nullable(),
  current: z.strictObject({ requestId: id, terms: GovernanceProposal, status: status.exclude(['pending','rejected']) }).nullable(),
}).refine(validResult).refine(review => {
  const { terms, current, votes, history, phase, subjectKey } = review;
  if (subject(terms) !== subjectKey || (current && subject(current.terms) !== subjectKey)) return false;
  // A later request may have replaced this setting, e.g. a revoke after a grant.
  if (current && !appliedSetting(current.terms, current.status)) return false;
  const executions = history.filter(e => e.kind === 'execution');
  if (new Set(executions.map(e => e.phase)).size !== executions.length) return false;
  for (const e of executions) {
    const { payload } = e;
    if (e.phase === 'joint_reconsideration') {
      if (phase !== e.phase || terms.action !== 'suspend' || !['lifted','upheld'].includes(payload.status)) return false;
    } else if (payload.status !== 'rejected') {
      if (!appliedSetting(terms, payload.status) || ['lifted','upheld'].includes(payload.status)) return false;
      if (payload.status === 'suspended' && payload.appealBy !== review.appealBy) return false;
      if (terms.action === 'revoke' && (payload.status !== 'revoked' || payload.grantId !== terms.grantId)) return false;
    }
  }
  if (phase === 'joint_reconsideration' && !executions.some(e => e.payload.status === 'suspended')) return false;
  if (current?.requestId === review.requestId &&
    (current.status !== executions.at(-1)?.payload.status || JSON.stringify(current.terms) !== JSON.stringify(terms))) return false;
  if (review.marketId !== ('marketId' in terms ? terms.marketId : null)) return false;
  if ('personId' in terms && review.subjectPersonId !== terms.personId) return false;
  if ((review.appeal !== null) !== (phase === 'joint_reconsideration')) return false;
  if (terms.action !== 'suspend' && (review.appeal || review.response || review.appealBy)) return false;
  if (terms.action === 'suspend' && !review.subjectPersonId) return false;
  for (const kind of ['response', 'appeal'] as const) {
    const entries = history.filter(e => e.kind === kind);
    const first = entries[0];
    if (entries.length > 1 || (first && (first.actorId !== review.subjectPersonId || !('statement' in first.payload)))) return false;
    if ((first && 'statement' in first.payload ? first.payload.statement : null) !== review[kind]) return false;
  }
  const active = history.filter(e => e.phase === phase);
  const cast = active.filter(e => e.kind === 'vote');
  if (new Set(votes.map(v => v.actorId)).size !== votes.length || votes.length !== cast.length) return false;
  if (votes.some((v, i) => v.termsHash !== review.termsHash || v.actorId === review.subjectPersonId
    || JSON.stringify(v) !== JSON.stringify(cast[i]))) return false;
  const split = votes.length === 2 && votes[0].payload.decision !== votes[1].payload.decision;
  if (review.disagreement !== split) return false;
  const execution = active.find(e => e.kind === 'execution');
  if ((votes.length === 2 && !split) !== !!execution) return false;
  if (execution && (execution.termsHash !== review.termsHash
    || !matchesVote(votes[0].payload.decision, execution.payload.status))) return false;
  return review.status === (execution?.payload.status ?? 'pending');
});
export type GovernanceReview = z.infer<typeof GovernanceReview>;

/** A pending receipt may describe the first vote or a split. An execution must reflect the agreeing vote. */
export function matchesVote(decision: GovernanceDecision['decision'], outcome: GovernanceReceipt['status']) {
  if (outcome === 'pending') return true;
  switch (decision) {
    case 'approve': return ['granted','revoked','recorded','suspended'].includes(outcome);
    case 'reject': return outcome === 'rejected';
    case 'lift': return outcome === 'lifted';
    case 'uphold': return outcome === 'upheld';
  }
}

// The maker projection excludes founder identities, votes, evidence and terms hashes.
// Navigation is local to the authenticated request even when the notice contains action paths.
export const SuspensionNotice = z.strictObject({
  requestId: id, phase, status: z.enum(['pending','rejected','suspended','lifted','upheld']), disagreement: z.boolean(),
  effect: z.enum(['unchanged','new_orders_restricted']), reason, responseDueAt: at, responsePath: z.string(),
  response: reason.nullable(), appealBy: at.nullable(), appealPath: z.string(), appeal: reason.nullable(),
}).refine(n => {
  const base = '/v1/makers/me/suspensions/' + n.requestId;
  return n.responsePath === base + '/responses' && n.appealPath === base + '/appeals'
    && validResult(n) && (n.appeal !== null) === (n.phase === 'joint_reconsideration')
    && (n.effect === 'new_orders_restricted') === (!!n.appealBy && n.status !== 'lifted');
});
export type SuspensionNotice = z.infer<typeof SuspensionNotice>;
export const SuspensionReceipt = z.strictObject({ requestId: id, recorded: z.enum(['response','appeal']) });
export type SuspensionReceipt = z.infer<typeof SuspensionReceipt>;
