import type { CaseAction, CaseDetail, CaseIntake, CaseReceipt, CaseSummary } from './cases';
import type { GovernanceDecision, GovernanceProposal, GovernanceReceipt, GovernanceReview, SuspensionNotice } from './governance';
import type { MissingItemClaim, MissingItemReceipt } from './missing-items';
import type { FinancePayouts, MakerPayouts, PayoutCycle, PayoutHold, PayoutSafeguard } from './payouts';
import type { CreditBalance, CreditReceipt, CreditReserve, OrderCredit } from './mixed-credit';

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

/** Finance sees a ready proposal. After execution, the parties and Support can verify settlement. */
export function fixtureCaseExecution() {
  const { views, summary } = fixtureCase();
  const accept = { action: 'accept', role: 'maker', version: 3, at: '2026-12-07T15:20:00.000Z' } as const;
  const consent = { ...accept, details: { type: 'accept', expectedVersion: 2 } } as const;
  const execute = { type: 'execute', expectedVersion: 3, reason: 'Verified the packing record' } satisfies CaseAction;
  const event = { role: 'FIN', version: 4, action: 'execute', at: '2026-12-07T15:25:00.000Z' } as const;
  const receipt = { caseId: summary.caseId, version: 4, status: 'verifying', late: false } satisfies CaseReceipt;
  const deadlines = { ...summary.deadlines, objection: null };
  const finance = { ...views.finance, version: 3, status: 'awaiting_execution', deadlines,
    decision: { ...views.finance.decision, makerResponse: 'accepted' },
    events: [...views.finance.events, accept] } satisfies CaseDetail<'finance'>;
  const link = { makerResponse: 'accepted', settlement: 'due', owedRemedyId: id(441) } as const;
  const customer = { ...views.customer, ...receipt, deadlines, decision: { ...views.customer.decision, ...link },
    events: [...views.customer.events, accept, event] } satisfies CaseDetail<'customer'>;
  const maker = { ...views.maker, ...receipt, deadlines, decision: { ...views.maker.decision, ...link },
    events: [...views.maker.events, consent, event] } satisfies CaseDetail<'maker'>;
  const staff = { ...views.staff, ...receipt, deadlines, decision: { ...views.staff.decision, ...link },
    events: [...views.staff.events, { ...consent, actorId: id(11) }, { ...event, actorId: id(4), details: execute }],
  } satisfies CaseDetail<'staff'>;
  return { execute, receipt, finance, customer, maker, staff };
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

/** A released hold and a paid successor to a failed, fully returned synthetic payout. */
export function fixturePayoutDesk() {
  const target = { marketId, makerId: id(501) };
  const payableId = id(901);
  const orderId = id(902);
  const batchId = id(907);
  const timezone = 'America/New_York';
  const cycle = {
    version: 'basic-v1', plan: 'basic', cadence: 'fortnightly', effectiveAt: '2026-12-08T05:00:00.000Z',
    anchor: '2026-12-16', cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
  } satisfies PayoutCycle;
  const safeguard = { payableId, risk: 'imminent_financial_risk', evidenceRef: id(904),
    reason: 'Synthetic account discrepancy', reviewAt: '2026-12-15T15:00:00.000Z' } satisfies PayoutSafeguard;
  const hold = { ...safeguard, holdId: id(905), raisedBy: id(4), createdAt: '2026-12-14T10:00:00.000Z',
    reviewedBy: null, reviewReason: null, releasedAt: null } satisfies PayoutHold;
  const release = { reason: 'Independent verification completed' };
  const released = { holdId: hold.holdId, actionId: id(906) };
  const cleared = { ...hold, reviewedBy: id(1), reviewReason: release.reason, releasedAt: '2026-12-15T13:00:00.000Z' };
  const failed = { attemptId: id(908), replaces: null, providerRef: 'fake_payout:' + id(908),
    balanceReturned: true, status: 'failed' } as const;
  const paid = { attemptId: id(909), replaces: failed.attemptId, providerRef: 'fake_payout:' + id(909),
    balanceReturned: false, status: 'paid' } as const;
  const status = { batchId, state: 'paid', reason: null, nextAction: null, providerRef: paid.providerRef,
    expectedBankArrivalAt: null, actualBankArrivalAt: null } as const;
  const line = { ...status, payableId, orderId, amountMinor: 1680, eligibleAt: '2026-12-09T15:10:00.000Z', reviewAt: null };
  const batch = { ...status, runDate: cycle.anchor, version: cycle.version, scheduledAt: '2026-12-16T09:15:00.000Z',
    cutoffAt: '2026-12-16T05:00:00.000Z', runAt: '2026-12-16T14:00:00.000Z', netMinor: 1680, offsetMinor: 0,
    items: [{ orderId, payableId, adjustmentId: null, amountMinor: 1680 }] };
  const maker = {
    ...target, timezone, currency: 'USD', cycle: { ...cycle, timezone }, nextCycle: null, availableMinor: 0,
    scheduleReason: 'below_minimum', lines: [line], adjustments: [], batches: [{ ...batch, attempts: [failed, paid] }],
    nextRun: { runDate: '2026-12-30', cutoffAt: '2026-12-30T05:00:00.000Z', runAt: '2026-12-30T14:00:00.000Z' },
  } satisfies MakerPayouts;
  const finance = { ...maker, safeguards: [cleared], batches: [{ ...batch, attempts: [
    { ...failed, returnRef: 'synthetic-balance' }, { ...paid, returnRef: null },
  ] }] } satisfies FinancePayouts;
  return { target, cycle, safeguard, hold, release, released, maker, finance };
}

/** Apply and release are alternative outcomes of the same synthetic reservation. */
export function fixtureMixedCredit() {
  const scope = { marketId, currency: 'USD' } as const;
  const orderId = id(921);
  const balance = { currency: 'USD', issuedMinor: 1000, heldMinor: 500, spentMinor: 0, availableMinor: 500 } satisfies CreditBalance;
  const reserve = { ...scope, tender: 'mixed', amountMinor: 500 } satisfies CreditReserve;
  const allocation = { reservationId: id(922), amountMinor: reserve.amountMinor, cashDueMinor: 1620 };
  const order = { ...scope, orderId, reservation: { ...allocation, status: 'reserved', restoredMinor: 0 } } satisfies OrderCredit;
  const selection = { ...scope, reservationId: allocation.reservationId };
  const reserved = { ...allocation, kind: 'reserve', id: allocation.reservationId } satisfies CreditReceipt;
  const applied = { ...allocation, kind: 'apply', id: id(923) } satisfies CreditReceipt;
  const released = { ...allocation, kind: 'release', id: id(924), cashDueMinor: 2120 } satisfies CreditReceipt;
  return { scope, orderId, balance, reserve, selection, order, reserved, applied, released };
}
