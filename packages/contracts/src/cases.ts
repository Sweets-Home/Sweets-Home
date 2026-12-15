import { z } from 'zod';
import { OrderStatus } from './schemas';

const id = z.uuid().toLowerCase();
const at = z.iso.datetime();
const note = z.string().trim().min(3).max(2000).refine(s => !s.includes('\0'));
const minor = z.int().nonnegative();
const positive = z.int().positive().max(2_147_483_647);
const reference = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const issue = z.enum(['missing_item', 'opening', 'safety', 'visible_defect', 'taste']);
const lineIds = z.array(id).min(1).max(100).refine(ids => new Set(ids).size === ids.length);
const evidence = z.array(z.strictObject({
  kind: z.enum(['photo', 'message', 'specification', 'record']), reference,
})).max(12);
const statement = { statement: note, evidence: evidence.optional() };
export const CaseIntake = z.strictObject({ issue, lineIds, timeSensitive: z.boolean().optional(), ...statement });
export type CaseIntake = z.infer<typeof CaseIntake>;

const version = { expectedVersion: positive };
const reason = { ...version, reason: note };
const assessment = { ...reason, type: z.literal('assess_safety'), communication: note };
const assess = z.strictObject({ ...assessment, scope: z.enum(['item', 'store']) });
const assessBatch = z.strictObject({
  ...assessment, scope: z.literal('batch'), batchRef: reference,
  affectedOrderIds: z.array(id).min(1).max(200).refine(ids => new Set(ids).size === ids.length),
});
const decision = { ...reason, type: z.literal('decide') };
const actions = z.union([
  z.strictObject({ ...version, type: z.literal('statement'), ...statement }),
  z.strictObject({ ...decision, outcome: z.literal('no_remedy') }),
  z.strictObject({ ...decision, outcome: z.literal('owed'), owedRemedyId: id }),
  z.strictObject({ ...decision, outcome: z.literal('maker_debit'), amountMinor: positive,
    corroboration: z.strictObject({ kind: z.literal('record'), reference }) }),
  z.strictObject({ ...reason, type: z.enum(['finance_review','withdraw','release','object','appeal','close','execute']) }),
  z.strictObject({ ...version, type: z.literal('accept') }),
  z.strictObject({ ...reason, type: z.literal('review'), outcome: z.enum(['reverse', 'uphold']) }),
  z.strictObject({ ...reason, type: z.literal('reopen'), evidence: evidence.min(1).optional() }),
]);
export const CaseAction = z.union([actions, assess, assessBatch]);
export type CaseAction = z.infer<typeof CaseAction>;

export const CaseReceipt = z.strictObject({
  caseId: id, version: positive, late: z.boolean(),
  status: z.enum(['open', 'escalated', 'assessed', 'awaiting_finance', 'awaiting_maker', 'awaiting_execution',
    'under_review', 'reversed', 'decided', 'verifying', 'closed']),
});
export type CaseReceipt = z.infer<typeof CaseReceipt>;
export const CaseSummary = CaseReceipt.extend({
  orderId: id, lineIds, issue, policyVersion: z.string().min(1), openedAt: at, handoffAt: at.nullable(),
  deadlines: z.strictObject({ intake: at.nullable(), maker: at.nullable(), support: at.nullable(),
    objection: at.nullable(), appeal: at.nullable() }),
  overdue: z.array(z.enum(['maker', 'support', 'objection', 'appeal'])),
  reviewMode: z.enum(['independent', 'joint_reconsideration']).nullable(),
  pendingMinor: minor, automationAllowed: z.literal(false),
});
export type CaseSummary = z.infer<typeof CaseSummary>;
export const CaseList = z.strictObject({ cases: z.array(CaseSummary) })
  .refine(({ cases }) => new Set(cases.map(c => c.caseId)).size === cases.length);
export type CaseList = z.infer<typeof CaseList>;

const affected = { affectedOrders: z.array(z.strictObject({ orderId: id, status: OrderStatus })).min(1) };
const eventDetails = z.union([CaseIntake, actions, assess.extend(affected), assessBatch.extend(affected)]);
const event = z.strictObject({
  version: positive, at,
  role: z.enum(['customer','maker','SUP','LEAD','OWN','COMP','FIN']),
  action: z.enum(['open','statement','assess_safety','decide','finance_review','withdraw','release',
    'accept','object','appeal','review','close','reopen','execute']),
  outcome: z.enum(['no_remedy','maker_debit','owed','reverse','uphold']).optional(),
});
const privateEvent = event.extend({ details: eventDetails.optional() });
const staffEvent = event.extend({ actorId: id, details: eventDetails });
const visible = {
  outcome: z.enum(['no_remedy','maker_debit','owed']), amountMinor: minor, reversed: z.boolean(),
  makerResponse: z.enum(['accepted','objected']).optional(), objectionDeadline: at.optional(),
  owedRemedyId: id.optional(), settlement: z.enum(['due','processing','settled','failed','superseded']).optional(),
};
const partyDecision = z.strictObject(visible);
const reviewedDecision = partyDecision.extend({ reason: note, aggregateMinor: minor.optional() });

type AuditEvent = z.infer<typeof privateEvent> & { actorId?: string };
const challenge = (e: AuditEvent) => e.action === 'appeal' || e.action === 'reopen' || e.action === 'object';

// Review mode on the wire belongs to the most recent challenge. A later appeal of an already
// executed obligation must not retroactively change the quorum for its original execution.
function reviewComplete(history: AuditEvent[], currentMode: CaseSummary['reviewMode'], laterChallenge: boolean) {
  const last = history.findLastIndex(challenge);
  if (last === -1) return !history.some(e => e.action === 'review') && (laterChallenge || currentMode === null);
  if (!currentMode) return false;
  const reviews = history.slice(last + 1);
  const finalVote = reviews.findLast(e => e.action === 'review');
  const joint = laterChallenge ? reviews.filter(e => e.action === 'review').length > 1 : currentMode === 'joint_reconsideration';
  const votes = new Map<string, string>();
  let anonymousUpholds = 0;
  let complete = false;
  for (const e of reviews) {
    if (e.action === 'statement' && !complete) {
      // Additional evidence invalidates incomplete votes on the server.
      votes.clear();
      anonymousUpholds = 0;
    }
    if (e.action !== 'review') continue;
    if (complete || e.role !== 'OWN' || (e.outcome !== 'uphold' && e.outcome !== 'reverse')) return false;
    if (!joint) {
      if (e.outcome !== 'uphold') return false;
      complete = true;
    } else if (e.actorId) {
      votes.set(e.actorId, e.outcome);
      if (votes.size > 2) return false;
      if (votes.size === 2 && new Set(votes.values()).size === 1) {
        // A completed reversal needs a fresh challenge before it can be reconsidered.
        if (e.outcome === 'reverse') return false;
        complete = true;
      }
    } else {
      // Without IDs, earlier upholds can be replacements by one founder. Only the last
      // vote can finish the review. Both upholds must survive the last evidence reset,
      // and the server verifies who cast them.
      if (e.outcome === 'uphold') anonymousUpholds++;
      complete = e === finalVote && e.outcome === 'uphold' && anonymousUpholds >= 2;
    }
  }
  return complete;
}

function consistent(detail: CaseSummary & {
  events: z.infer<typeof privateEvent>[]; decision: z.infer<typeof partyDecision> | null;
}) {
  const { events, decision, deadlines, pendingMinor, status } = detail;
  if (events.length !== detail.version || events.some((e, index) => {
    if (e.version !== index + 1 || (e.action === 'open') !== (index === 0)) return true;
    if (!e.details) return false;
    const d = e.details;
    if ('issue' in d) return e.action !== 'open' || detail.issue !== d.issue || d.lineIds.join() !== detail.lineIds.join();
    return d.type !== e.action || d.expectedVersion !== index || ('outcome' in d ? d.outcome : undefined) !== e.outcome;
  })) return false;
  const executions = events.filter(e => e.action === 'execute');
  if (executions.length > 1 || (executions.length && decision?.outcome !== 'maker_debit')) return false;
  if (pendingMinor !== (decision?.outcome === 'maker_debit' && !decision.reversed && decision.settlement !== 'settled'
    ? decision.amountMinor : 0)) return false;
  if ((status === 'awaiting_maker') !== !!deadlines.objection) return false;
  if (status === 'awaiting_maker' && (!decision?.objectionDeadline || deadlines.objection !== decision.objectionDeadline)) return false;
  // A withdrawal cancels that proposal. Reviews and reversals retain the latest original ruling.
  const latest = events.findLast(e => e.action === 'decide' || e.action === 'withdraw');
  if (!decision) return latest?.action !== 'decide' && ['open', 'escalated', 'assessed'].includes(status);
  if (latest?.action !== 'decide' || latest.outcome !== decision.outcome) return false;
  const terms = latest.details;
  if (terms && 'type' in terms && terms.type === 'decide') {
    if ('reason' in decision && decision.reason !== terms.reason) return false;
    if (terms.outcome === 'maker_debit' && terms.amountMinor !== decision.amountMinor) return false;
    if (terms.outcome === 'owed' && terms.owedRemedyId !== decision.owedRemedyId) return false;
  }
  const execution = executions[0];
  if (decision.outcome === 'maker_debit') {
    if ('reason' in decision && (!('aggregateMinor' in decision) ||
        typeof decision.aggregateMinor !== 'number' || decision.aggregateMinor < decision.amountMinor)) return false;
    if (execution || status === 'awaiting_execution') {
      if (!decision.objectionDeadline) return false;
      const end = execution ? execution.version - 1 : events.length;
      const history = events.slice(latest.version, end);
      const responses = history.filter(e => ['accept', 'object', 'release'].includes(e.action));
      if (responses.length !== 1) return false;
      const [response] = responses;
      const beforeDeadline = Date.parse(response.at) < Date.parse(decision.objectionDeadline);
      if (response.action === 'release') {
        if (beforeDeadline || response.role !== 'FIN' || decision.makerResponse !== undefined) return false;
      } else if (!beforeDeadline || response.role !== 'maker' ||
          decision.makerResponse !== (response.action === 'accept' ? 'accepted' : 'objected')) return false;
      const laterChallenge = !!execution && events.slice(execution.version).some(challenge);
      if (!reviewComplete(history, detail.reviewMode, laterChallenge)) return false;
      if (status === 'awaiting_execution' && decision.reversed) return false;
    }
    if (execution) {
      if (execution.role !== 'FIN' || execution.outcome || detail.issue !== 'missing_item' || detail.lineIds.length !== 1 ||
          !['verifying','under_review','reversed','closed'].includes(status) || decision.settlement === 'superseded' ||
          (status === 'verifying' && decision.reversed) || (status === 'closed' && decision.settlement !== 'settled')) return false;
      if ('actorId' in execution && events.some(e =>
        'actorId' in e && e.actorId === execution.actorId && (e.role === 'customer' || e.role === 'maker' ||
          (e.version >= latest.version && e.version < execution.version && ['decide','finance_review','release','review'].includes(e.action))))) return false;
    }
  }
  if (status === 'verifying' && decision.outcome !== 'owed' && !execution) return false;
  if (status === 'decided' && decision.outcome !== 'no_remedy') return false;
  if (status.startsWith('awaiting_') && decision.outcome !== 'maker_debit') return false;
  if (status === 'reversed' && !decision.reversed) return false;
  if (['open','escalated','assessed'].includes(status)) return false;
  if ((decision.outcome === 'owed' || !!execution) !== !!decision.owedRemedyId ||
      !!decision.owedRemedyId !== !!decision.settlement) return false;
  if (decision.outcome !== 'maker_debit' && (decision.objectionDeadline || decision.makerResponse)) return false;
  return (decision.outcome === 'no_remedy') === (decision.amountMinor === 0);
}

// Party and Finance results contain details only on that viewer's own events. Staff see the audit identity.
// The caller specifies the expected projection locally. This choice never grants a server role.
const detail = CaseSummary.extend({ currency: z.string().regex(/^[A-Z]{3}$/) });
const ownEvents = (role: 'customer' | 'maker' | 'FIN') =>
  z.array(privateEvent).refine(events => events.every(e => !e.details || e.role === role));
const partyDetail = (role: 'customer' | 'maker') => detail.extend({
  decision: partyDecision.nullable(), events: ownEvents(role),
}).refine(consistent);
export const CaseDetails = {
  customer: partyDetail('customer'),
  maker: partyDetail('maker'),
  finance: detail.extend({ decision: reviewedDecision, events: ownEvents('FIN') }).refine(consistent)
    .refine(d => d.decision.outcome === 'maker_debit' && ['awaiting_finance', 'awaiting_maker','awaiting_execution'].includes(d.status)),
  staff: detail.extend({ decision: reviewedDecision.nullable(), events: z.array(staffEvent) }).refine(consistent),
};
export type CaseAudience = keyof typeof CaseDetails;
export type CaseDetail<A extends CaseAudience = CaseAudience> = z.infer<typeof CaseDetails[A]>;
