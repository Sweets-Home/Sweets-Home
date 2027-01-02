import type * as S from './index';

// Synthetic Maryland sandbox. January enrollment, February renewal, April full rate.
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const owner: S.Maker = { actorId: id(100), makerId: id(102), marketId: id(101), currency: 'USD' };
const timezone = 'America/New_York';
const issuedAt = '2027-01-01T05:00:00.000Z';
const asOf = '2027-02-01T05:30:00.000Z';
const paidAt = '2027-02-01T06:00:00.000Z';
const agreementVersion = 'sandbox-v1';
const agreementId = id(103);
const invoiceId = id(151);
const offer = { offerRef: id(901), offerId: id(902) };
const schedule = [1,2,3,4].map(m => {
  const utc = '2027-0' + m + '-0';
  const hour = m === 4 ? '04' : '05';
  const amountMinor = m === 4 ? 2999 : 1999;
  const local = (day: number) => utc + day + 'T00:00:00.000-' + hour + ':00';
  const time = (day: number) => utc + day + 'T' + hour + ':00:00.000Z';
  return { amountMinor, totalMinor: amountMinor, taxMinor: 0, dueAt: time(1), dueLocal: local(1),
    deadlineAt: m === 1 ? null : time(4), deadlineLocal: m === 1 ? null : local(4) };
});
const feb = schedule[1].dueAt;
const mar = schedule[2].dueAt;
const apr = schedule[3].dueAt;
const deadlineAt = schedule[1].deadlineAt!;
const deadlineLocal = schedule[1].deadlineLocal!;
const premium: S.Terms = {
  ...offer, kind: 'paid', scope: 'market', offerVersion: 1, offerClosesAt: feb, qualifiesUntil: feb, currency: 'USD',
  anchor: { timezone, startsAt: issuedAt, anchorLocal: '2027-01-01T00:00:00.000' },
  dueNow: { amountMinor: 1999, taxMinor: 0, totalMinor: 1999 }, coverage: { startsAt: issuedAt, endsAt: feb },
  introEndsAt: apr, nextRenewal: schedule[1], firstFullPriceRenewal: schedule[3], schedule, frequency: 'monthly',
  initialFunding: 'website', renewalOptions: ['website','earnings','cancel'], automaticRenewal: false, withoutOptIn: 'basic',
  cancellation: 'stop_future_renewal_keep_paid_term', routineProration: false,
};
const quote: S.QuoteView = { owner, asOf: issuedAt, agreementVersion, quote: {
  makerId: owner.makerId, marketId: owner.marketId, currency: 'USD', quoteId: id(104), version: 1, timezone, locale: 'en',
  policy: { version: 'example-1', taxBps: 0, ttlMs: 300000 }, issuedAt, expiresAt: '2027-01-01T05:05:00.000Z',
  basic: { amountMinor: 0, taxMinor: 0, totalMinor: 0, selectable: true }, premium,
} };
const agreement: S.Agreement = { agreementId, id: id(105), actorId: owner.actorId, quote: quote.quote,
  agreementVersion, route: 'website', acceptedAt: issuedAt };
const line: S.InvoiceLine = {
  agreementId, invoiceId, version: 1, month: 1, kind: 'renewal', status: 'grace', route: null, dueMinor: 1999,
  taxMinor: 0, timezone, startsAt: feb, endsAt: mar, closedAt: null, deadlineAt, deadlineLocal, paidAt: null,
  collectedMinor: 0, earningsDeductedMinor: 0, websiteMinor: 0, remainingAfterDeductionMinor: null,
  payoutBatchIds: [], review: false, currentRoute: 'earnings', eligibleMinor: 900, shortfallMinor: 1099,
  actions: ['choose-invoice'], collection: null, websiteConsent: null,
};
const invoice: S.Invoice = { owner, asOf, agreement, invoice: line };
const election = { consentId: id(703), version: 3, invoiceId, expectedAttempt: 0, route: 'website' } as const;
const authorized: S.Invoice = { ...invoice, invoice: { ...line, version: 2, currentRoute: 'website',
  eligibleMinor: 0, shortfallMinor: 1999, websiteConsent: election, actions: ['web-payment'] } };
const settled = (route: 'earnings' | 'website', first = false): S.InvoiceLine => {
  const earnings = route === 'earnings';
  const ref = first ? id(150) : invoiceId;
  const collection: S.Collection = {
    invoiceId: ref, attemptId: id(first ? 500 : earnings ? 501 : 502), number: 1, route, consentId: id(first ? 701 : earnings ? 702 : 703),
    consentVersion: first ? 1 : earnings ? 2 : 3, status: 'settled', settlementId: id(first ? 601 : earnings ? 602 : 603),
  };
  return { ...line, ...(first && { startsAt: issuedAt, endsAt: feb, deadlineAt: null, deadlineLocal: null }),
    invoiceId: ref, month: first ? 0 : 1, version: first ? 2 : 3, kind: first ? 'first' : 'renewal', route, collection,
    status: 'paid', currentRoute: null, actions: [], paidAt: first ? issuedAt : paidAt, eligibleMinor: null, shortfallMinor: 0,
    collectedMinor: 1999, websiteMinor: earnings ? 0 : 1999, earningsDeductedMinor: earnings ? 1999 : 0,
    remainingAfterDeductionMinor: earnings ? 201 : null, payoutBatchIds: earnings ? [id(420)] : [] };
};
const first = settled('website', true);
const enrollment: S.Enrollment = { owner, agreement, asOf: issuedAt, invoice: first,
  receipt: { agreementId, invoiceId: first.invoiceId, status: 'settled' } };
const summary: S.Summary = { ...invoice, version: 2, plan: 'premium', benefits: ['premium_volume','premium_referral'],
  period: { invoiceId, startsAt: feb, endsAt: deadlineAt, kind: 'grace' }, awaitingInvoice: null,
  renewal: { route: 'earnings', pendingReconciliation: false, effectiveAt: feb, dueAt: mar, amountMinor: 1999 },
  eligibleMinor: 900, payoutCycle: { cadence: 'weekly', version: 'weekly-1' }, nextPayout: null,
  nextCutoffAt: '2027-02-02T05:00:00.000Z', nextRunAt: '2027-02-03T14:00:00.000Z',
  actions: ['future','invoice','revoke','cancel'],
};
const grace: S.Statement = { ...summary, agreements: [agreement], invoices: [line, first], deductions: [],
  timeline: [{ invoiceId: first.invoiceId, at: issuedAt, status: 'paid' }, { invoiceId, at: feb, status: 'invoiced' }] };
function statement(route: 'earnings' | 'website'): S.Statement {
  const i = settled(route);
  const earnings = route === 'earnings';
  return { ...grace, invoice: i, invoices: [i, first], asOf: '2027-02-02T05:01:00.000Z',
    version: earnings ? 2 : 3, period: { invoiceId, kind: 'paid', startsAt: paidAt, endsAt: mar },
    actions: ['future','revoke','cancel'], eligibleMinor: 0,
    deductions: earnings ? [{ invoiceId, at: paidAt, amountMinor: -1999, remainingMinor: 201, payoutBatchIds: [id(420)] }] : [],
    nextPayout: { batchId: id(420), netMinor: earnings ? 201 : 2200, cutoffAt: summary.nextCutoffAt!,
      runAt: summary.nextRunAt!, version: 'weekly-1' },
    timeline: [...grace.timeline, { invoiceId, at: paidAt, status: 'paid' }] };
}
const payment: S.Payment = { owner, agreement, invoice: settled('website'), expectedVersion: 2, asOf: paidAt,
  receipt: { invoiceId, attemptId: id(502), status: 'settled' } };
const notices = { owner, asOf, notices: [{ id: id(995), invoiceId, timezone, at: asOf, locale: 'ar', detail: {
  kind: 'subscription.shortfall', currency: 'USD', dueMinor: 1999, shortfallMinor: 1099, deadlineLocal } }] };

const choices: S.Choice[] = [
  { agreementId, action: 'future', route: 'website' }, { agreementId, action: 'invoice', invoiceId, route: 'website' },
  { agreementId, action: 'cancel' }, { agreementId, action: 'revoke' },
];
const changes = choices.map((choice, n) => {
  const future = choice.action === 'future';
  const cancel = choice.action === 'cancel';
  const effective = future ? mar : 'immediate';
  const recordedAt = asOf;
  const effectiveAt = future ? mar : recordedAt;
  const preview: S.FundingPreview['preview'] = {
    id: id(300 + n), choice, agreementVersion, acceptanceId: agreement.id, quoteId: quote.quote.quoteId,
    transition: { coverageEndsAt: deadlineAt, futureRoute: 'earnings', methodAfter: 'route' in choice ? choice.route : null,
      effectiveAt: effective, coverageAfter: cancel ? 'immediate' : deadlineAt,
      canStillSettle: future ? 'earnings' : cancel ? 'none' : choice.action === 'invoice' ? 'website' : 'manual',
      activeInvoice: { invoiceId, kind: 'renewal', amountMinor: 1999, currency: 'USD', dueAt: feb, endsAt: mar,
        deadlineAt, status: 'unpaid', route: 'earnings', attempt: 0 } },
    expectedVersion: 2, locale: 'en', frequency: 'monthly', grace: true, expectedAttempt: choice.action === 'invoice' ? 0 : null,
    affectedInvoiceId: future ? null : invoiceId, route: 'route' in choice ? choice.route : 'cancel',
    period: { startsAt: future ? mar : feb, endsAt: future ? apr : mar, ...premium.dueNow, currency: 'USD' },
    deadlineAt, validUntil: deadlineAt, effective,
  };
  const confirmation: S.FundingReceipt = { owner, receipt: { ...preview, consentId: id(n === 1 ? 703 : 710 + n), version: 3, effectiveAt, recordedAt,
    transition: { ...preview.transition, effectiveAt, coverageAfter: cancel ? recordedAt : deadlineAt } } };
  return { view: { owner, asOf, preview }, confirmation };
});

const admin: S.CatalogTarget = { actorId: id(800), role: 'ADM', makerId: null, marketId: owner.marketId };
const approver: S.CatalogTarget = { ...admin, actorId: id(801), role: 'OWN' };
const draft: S.Draft = { offerRef: offer.offerRef, expectedVersion: 0, reason: 'Maryland sandbox', terms: {
  kind: 'paid', currency: 'USD', regularMinor: 2999, introMinor: 1999, introMonths: 3,
  opensAt: issuedAt, endsAt: feb, qualifiesFrom: issuedAt, qualifiesUntil: feb } };
const item: S.Offer = { ...offer, version: 1, stage: 'draft', terms: draft.terms, authorId: admin.actorId,
  approvedBy: null, makerId: null, marketId: owner.marketId, actions: ['approve', 'reject'] };
const catalog = { owner: admin, asOf: issuedAt, items: [] };
const ownerCatalog = { owner: approver, asOf: issuedAt, items: [item] };
const draftReceipt = { owner: admin, receipt: { ...offer, version: 1, action: 'draft' } };
const approval = { owner: approver, receipt: { ...offer, version: 1, action: 'approve' } };
// Alternative outcome of the same pending draft. The reason stays in the private audit.
const rejection: S.OfferReceipt = { owner: approver, receipt: { ...offer, version: 1, action: 'reject' } };
const rejectedCatalog: S.Catalog = { ...ownerCatalog, items: [{ ...item, stage: 'rejected', actions: [] }] };

const financeTarget: S.FinanceTarget = { ...owner, role: 'FIN', actorId: id(802) };
const supportTarget: S.SupportTarget = { ...owner, role: 'SUP', actorId: id(803) };
const support = { owner: supportTarget, timeline: [{ at: issuedAt, status: 'paid' }] };
const evidence = { invoiceId, evidenceId: id(804), reason: 'duplicate_success' } as const;
const finding: S.Finding = { ...evidence, version: 1, status: 'open', ageSeconds: 0, openedAt: paidAt, nextAction: 'investigate' };
const exceptions = { owner: financeTarget, asOf: paidAt, items: [finding], nextCursor: null };
const explained = { owner: financeTarget, receipt: { ...evidence, id: id(805), status: 'investigating', version: 2 } };
const finance = {
  owner: financeTarget, asOf: paidAt, invoiceId, agreementId, kind: 'renewal', status: 'paid', route: 'website',
  dueMinor: 1999, taxMinor: 0, timezone, startsAt: feb, endsAt: mar, closedAt: null, deadlineAt, deadlineLocal, paidAt,
  collectedMinor: 1999, websiteMinor: 1999, earningsDeductedMinor: 0, remainingAfterDeductionMinor: null, payoutBatchIds: [],
  review: true, balanced: true, periodId: id(806), exceptions: [finding], investigations: [], allocations: [],
  periods: [{ kind: 'grace', startsAt: feb, endsAt: paidAt, proofId: id(702), closureId: null },
    { kind: 'paid', startsAt: paidAt, endsAt: mar, proofId: id(603), closureId: null }],
  totals: { foodPayableMinor: 900, foodTaxMinor: 61, earningsDeductedMinor: 0, websiteMinor: 1999,
    subscriptionRevenueMinor: 1999, subscriptionTaxMinor: 0 },
  attempts: [{ invoiceId, attemptId: id(502), number: 1, route: 'website', startedAt: paidAt, decidedAt: paidAt,
    consentId: id(703), consentVersion: 3, resultId: id(603), evidenceId: id(807), journalId: id(808),
    outcome: 'settled', verified: true }],
};

function attempt(status: 'pending' | 'failed' | 'review'): S.Payment {
  const failed = status === 'failed';
  return { ...payment, receipt: { ...payment.receipt, status }, invoice: { ...authorized.invoice, actions: [],
    status: failed ? 'grace' : 'pending', review: status === 'review', version: 3, websiteConsent: null,
    eligibleMinor: failed ? 0 : null, shortfallMinor: failed ? 1999 : null,
    collection: { ...payment.invoice.collection!, status, settlementId: null } } };
}
const zero = { amountMinor: 0, taxMinor: 0, totalMinor: 0 };
const grantDraft: S.Draft = { ...draft, terms: { kind: 'grant', currency: 'USD', regularMinor: 2999,
  opensAt: issuedAt, endsAt: feb, qualifiesFrom: issuedAt, qualifiesUntil: feb, freeMonths: 1, grantStartsAt: feb, grantEndsAt: mar } };

// Independent histories. A free February grant never creates an attempt. A previously
// paid maker receives a fresh enrollment, with no reuse of the introductory months.
function alternative(grant: boolean) {
  const full = schedule.slice(0,2).map(b => ({ ...b, totalMinor: 2999, amountMinor: 2999 }));
  const terms: S.Terms = grant ? { ...premium, scope: 'maker', kind: 'grant', dueNow: zero, introEndsAt: null,
    schedule: [], initialFunding: null, frequency: null, renewalOptions: [], nextRenewal: null, firstFullPriceRenewal: null,
    coverage: { startsAt: feb, endsAt: mar }, anchor: { timezone, startsAt: feb, anchorLocal: '2027-02-01T00:00:00.000' } }
    : { ...premium, introEndsAt: null, schedule: full, dueNow: { amountMinor: 2999, taxMinor: 0, totalMinor: 2999 },
      nextRenewal: full[1], firstFullPriceRenewal: full[1] };
  const view: S.QuoteView = { ...quote, quote: { ...quote.quote, quoteId: id(grant ? 950 : 951), premium: terms } };
  const ref = id(grant ? 952 : 953);
  const bill = id(grant ? 954 : 955);
  const result: S.Enrollment = { ...enrollment,
    agreement: { ...agreement, agreementId: ref, id: id(grant ? 956 : 957), quote: view.quote, route: grant ? 'grant' : 'website' },
    invoice: { ...first, ...terms.coverage, invoiceId: bill, agreementId: ref,
      status: grant ? 'scheduled' : 'paid', kind: grant ? 'grant' : 'first', route: grant ? null : 'website',
      dueMinor: grant ? 0 : 2999, collectedMinor: grant ? 0 : 2999, websiteMinor: grant ? 0 : 2999,
      paidAt: grant ? null : issuedAt, shortfallMinor: grant ? null : 0,
      collection: grant ? null : { ...first.collection!, invoiceId: bill } },
    receipt: { agreementId: ref, invoiceId: bill, status: grant ? 'granted' : 'settled' },
  };
  return { view, result };
}

export const subscriptionFixtures = {
  grant: alternative(true), reactivation: alternative(false), grantDraft,
  pending: attempt('pending'), failed: attempt('failed'), review: attempt('review'),
  owner, quote, summary, enrollment, grace, earnings: statement('earnings'), website: statement('website'),
  invoice, changes, authorized, payment, notices, admin, approver, draft, catalog, ownerCatalog, draftReceipt, approval, rejection, rejectedCatalog,
  financeTarget, supportTarget, support, exceptions, explained, finance,
};
