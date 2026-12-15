import type { CaseAction, CaseDetail, CaseIntake, CaseReceipt, CaseSummary } from './cases';
import type { GovernanceDecision, GovernanceProposal, GovernanceReceipt, GovernanceReview, SuspensionNotice } from './governance';
import type { MissingItemClaim, MissingItemReceipt } from './missing-items';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const marketId = id(101);
const openedAt = '2026-12-07T15:00:00.000Z';

export function fixtureCase() {
  const intake = {
    issue: 'missing_item', lineIds: [id(111)], statement: 'One tray was missing.', timeSensitive: false,
    evidence: [{ kind: 'photo', reference: 'synthetic_box' }],
  } satisfies CaseIntake;
  const opened = { caseId: id(211), version: 1, status: 'open', late: false } satisfies CaseReceipt;
  const objection = '2026-12-08T15:10:00.000Z';
  const summary = {
    ...opened, orderId: id(311), version: 2, status: 'awaiting_maker', issue: intake.issue, lineIds: intake.lineIds,
    policyVersion: 'support-v1', openedAt, handoffAt: '2026-12-07T14:45:00.000Z',
    deadlines: { intake: '2026-12-07T16:45:00.000Z', maker: null, support: null, objection, appeal: null },
    reviewMode: null, pendingMinor: 1060, overdue: [], automationAllowed: false,
  } satisfies CaseSummary;
  const decision = { outcome: 'maker_debit' as const, amountMinor: 1060, reversed: false, objectionDeadline: objection };
  const reason = 'The packing record shows a missing tray.';
  const reviewed = { ...decision, reason, aggregateMinor: 1060 };
  const first = { version: 1, at: openedAt, action: 'open', role: 'customer' } as const;
  const second = { version: 2, at: '2026-12-07T15:10:00.000Z', action: 'decide', role: 'SUP', outcome: decision.outcome } as const;
  const details = {
    type: 'decide', expectedVersion: 1, reason, outcome: decision.outcome, amountMinor: decision.amountMinor,
    corroboration: { kind: 'record', reference: 'synthetic_record' },
  } satisfies CaseAction;
  const base = { ...summary, currency: 'USD' };
  const views = {
    customer: { ...base, decision, events: [{ ...first, details: intake }, second] } satisfies CaseDetail<'customer'>,
    maker: { ...base, decision, events: [first, second] } satisfies CaseDetail<'maker'>,
    finance: { ...base, decision: reviewed, events: [first, second] } satisfies CaseDetail<'finance'>,
    staff: { ...base, decision: reviewed, events: [
      { ...first, actorId: id(21), details: intake }, { ...second, actorId: id(3), details },
    ] } satisfies CaseDetail<'staff'>,
  };
  const action = { expectedVersion: 2, type: 'object', reason: 'A second packing slip needs review.' } satisfies CaseAction;
  const acted = { ...opened, version: 3, status: 'under_review' } satisfies CaseReceipt;
  return { marketId, intake, opened, summary, views, action, acted };
}

export function fixtureGovernance() {
  const proposal = {
    action: 'suspend', marketId, makerId: id(501), evidenceRef: id(701),
    responseDueAt: '2026-12-08T15:00:00.000Z', reason: 'Review a synthetic food safety report.',
  } satisfies GovernanceProposal;
  const proposed = {
    requestId: id(801), termsHash: 'a'.repeat(64), phase: 'initial', status: 'pending', disagreement: false, appealBy: null,
  } satisfies GovernanceReceipt;
  const response = 'The affected batch was withdrawn.';
  const termsHash = 'b'.repeat(64);
  const first = {
    phase: proposed.phase, kind: 'vote', termsHash, at: '2026-12-07T15:30:00.000Z',
    actorId: id(1), grantId: id(201), grantExpiresAt: null,
    payload: { decision: 'approve', reason: 'Reviewed the response.' },
  } as const;
  const review = {
    ...proposed, termsHash, subjectKey: 'suspend:' + proposal.makerId, proposedBy: id(1), subjectPersonId: id(11),
    previousRequestId: null, marketId, terms: proposal, response, appeal: null, votes: [first], current: null,
    history: [{
      phase: proposed.phase, kind: 'response', actorId: id(11), grantId: null, grantExpiresAt: null,
      at: '2026-12-07T15:20:00.000Z', termsHash: proposed.termsHash, payload: { statement: response },
    }, first],
  } satisfies GovernanceReview;
  const vote = { decision: 'approve', reason: 'Reviewed independently.', termsHash } satisfies GovernanceDecision;
  const appealBy = '2026-12-14T16:00:00.000Z';
  const voted = { ...proposed, termsHash, status: 'suspended', appealBy } satisfies GovernanceReceipt;
  const path = '/v1/makers/me/suspensions/' + proposed.requestId;
  const notice = {
    requestId: proposed.requestId, phase: proposed.phase, status: voted.status, disagreement: false,
    reason: proposal.reason, effect: 'new_orders_restricted', responseDueAt: proposal.responseDueAt,
    responsePath: path + '/responses', response, appealBy, appealPath: path + '/appeals', appeal: null,
  } satisfies SuspensionNotice;
  return { proposal, proposed, review, vote, voted, notice };
}

/** Alternative claims against a fresh F2 sale. A whole line and a partial claim cannot both settle. */
export function fixtureMissingItem() {
  const orderId = id(411);
  const whole = { lineId: id(412) } satisfies MissingItemClaim;
  const partial = { ...whole, eventId: id(413), quantity: 1 } satisfies MissingItemClaim;
  const receipt = {
    owedRemedyId: id(414), refundId: id(415), alreadyConfirmed: false, amountMinor: 1120,
    allocation: { quantity: 1, productMinor: 1000, discountMinor: 0, serviceFeeMinor: 60, commissionMinor: 160, taxMinor: 60 },
  } satisfies MissingItemReceipt;
  const wholeReceipt = { owedRemedyId: id(416), refundId: id(417), alreadyConfirmed: false, amountMinor: 4480 } satisfies MissingItemReceipt;
  return { orderId, partial, whole, receipt, wholeReceipt };
}
