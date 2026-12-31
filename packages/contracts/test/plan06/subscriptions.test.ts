import { describe, expect, it } from 'vitest';
import { createApiClient, Subscriptions as S, subscriptionFixtures as f } from '../../src';

const call = { idempotencyKey: 'subscription-example-01' };

describe('F9 on the maker statement', () => {
  it('proves one invoice, one grace deadline and either full-payment route', () => {
    const [grace, earnings, website] = [f.grace, f.earnings, f.website].map(v => S.Statement.parse(v));
    expect(grace.invoice).toMatchObject({ dueMinor: 1999, eligibleMinor: 900, shortfallMinor: 1099,
      collectedMinor: 0, deadlineAt: '2027-02-04T05:00:00.000Z', deadlineLocal: '2027-02-04T00:00:00.000-05:00' });
    expect(earnings.deductions).toEqual([expect.objectContaining({
      invoiceId: grace.invoice!.invoiceId, amountMinor: -1999, remainingMinor: 201 })]);
    expect(earnings.nextPayout?.netMinor).toBe(201);
    expect(website.deductions).toEqual([]);
    expect(website.invoice).toMatchObject({ invoiceId: grace.invoice!.invoiceId, websiteMinor: 1999,
      earningsDeductedMinor: 0, remainingAfterDeductionMinor: null });
    expect(website.nextPayout?.netMinor).toBe(2200);
  });

  it('rejects broken monetary, temporal, revision, scope and state links', () => {
    for (const patch of [{ dueMinor: 1998 }, { shortfallMinor: 1098 }, { collectedMinor: 1 },
      { status: 'paid' }, { deadlineAt: '2027-02-04T05:01:00.000Z' }, { deadlineLocal: '2027-02-04T05:00:00.000+00:00' },
      { version: 0 }, { agreementId: f.owner.makerId }, { actions: ['web-payment'] }]) {
      expect(S.Invoice.safeParse({ ...f.invoice, invoice: { ...f.invoice.invoice, ...patch } }).success).toBe(false);
    }
    expect(S.Invoice.safeParse({ ...f.invoice, asOf: f.invoice.invoice.deadlineAt }).success).toBe(false);
    expect(S.Statement.safeParse({ ...f.earnings, deductions: [] }).success).toBe(false);
    expect(S.Statement.safeParse({ ...f.website, deductions: f.earnings.deductions }).success).toBe(false);
  });

  it('preserves the accepted price schedule, tax and anchor', () => {
    const q = S.Quote.parse(f.quote.quote);
    expect(q.premium?.schedule.map(b => b.totalMinor)).toEqual([1999, 1999, 1999, 2999]);
    for (const mutate of [
      (p: S.Terms) => { p.schedule[1].totalMinor++; },
      (p: S.Terms) => { p.anchor.anchorLocal = '2027-01-03T00:00:00.000'; },
      (p: S.Terms) => { p.schedule[1].dueAt = p.schedule[0].dueAt; },
      (p: S.Terms) => { p.nextRenewal = p.firstFullPriceRenewal; },
    ]) {
      const corrupt = structuredClone(q);
      mutate(corrupt.premium!);
      expect(S.Quote.safeParse(corrupt).success).toBe(false);
    }
  });
});

// The web harness creates a standards Request. The native harness supplies only the
// fetch response methods consumed by the shared client, with an independent JSON copy.
function transport(surface: 'mobile' | 'web', replies: unknown[], recovery = new Map<string, string>()) {
  const sent: { path: string; method: string; key: string | null; body: unknown }[] = [];
  let token: string | null = 'fixture';
  const api = createApiClient({ baseUrl: 'https://sandbox.invalid/', getToken: () => token,
    subscriptionRecovery: recovery,
    fetchImpl: async (url, init) => {
      const request = surface === 'web' ? new Request(url, init) : null;
      const headers = request?.headers ?? new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer fixture');
      expect(init).toMatchObject({ cache: 'no-store', redirect: 'error' });
      const body = request ? await request.text() : init?.body as string | undefined;
      sent.push({ method: request?.method ?? init!.method!, path: String(url).replace('https://sandbox.invalid/v1', ''),
        key: headers.get('idempotency-key'), body: body ? JSON.parse(body) : null });
      const reply = await replies.shift();
      if (reply instanceof Error) throw reply;
      if (reply instanceof Response) return reply;
      const payload = JSON.stringify(reply);
      return request ? new Response(payload, { status: 200 }) :
        { ok: true, status: 200, json: async () => JSON.parse(payload) } as Response;
    } });
  return { api: api.subscriptions, sent, signOut: () => { token = null; } };
}

describe.each(['web', 'mobile'] as const)('%s subscription client', surface => {
  it('round trips maker examples through the actual transport and sends references only', async () => {
    const { api, sent } = transport(surface, [f.summary, f.quote, f.enrollment, f.grace, f.invoice, f.notices]);
    expect(await api.get(f.owner)).toEqual(f.summary);
    const quote = await api.quote(f.owner, { locale: 'en' }, call);
    expect(quote).toEqual(f.quote);
    expect(await api.enroll(f.owner, quote, { accepted: true, route: 'website' }, call)).toEqual(f.enrollment);
    expect(await api.statement(f.owner)).toEqual(f.grace);
    expect(await api.invoice(f.owner, f.invoice.invoice.invoiceId)).toEqual(f.invoice);
    expect(await api.notices(f.owner)).toEqual(f.notices);
    expect(sent.map(x => x.path)).toEqual(['/maker/subscription','/maker/subscription/quotes',
      '/maker/subscription/enrollments','/maker/subscription/statement',
      '/maker/subscription/invoices/' + f.invoice.invoice.invoiceId, '/maker/subscription/notices']);
    expect(sent[2]).toMatchObject({ method: 'POST', key: call.idempotencyKey });
    expect(sent[2].body).toEqual({ quoteId: quote.quote.quoteId, expectedVersion: 1,
      agreementVersion: quote.agreementVersion, route: 'website', accepted: true });
  });

  it('requires a bound fresh read after a lost reply, then the original identity and payload', async () => {
    const recovery = new Map<string, string>();
    const start = transport(surface, [new Error('lost')], recovery);
    await expect(start.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    const summary = { ...f.summary, ...f.authorized, version: 3, actions: ['future','revoke','cancel'] };
    const { api, sent } = transport(surface, [f.summary, summary, f.authorized, f.payment], recovery);
    await expect(api.get(f.owner)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    expect(await api.get(f.owner)).toEqual(summary);
    await expect(api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 409 });
    await api.invoice(f.owner, f.authorized.invoice.invoiceId);
    await expect(api.payWebsite(f.owner, f.authorized, { idempotencyKey: 'other-key' })).rejects.toMatchObject({ status: 409 });
    expect(await api.payWebsite(f.owner, f.authorized, call)).toEqual(f.payment);
    expect(sent.map(x => x.method)).toEqual(['GET', 'GET', 'GET', 'POST']);
    expect(sent[3]).toEqual(start.sent[0]);
  });
});

describe.each(['web', 'mobile'] as const)('%s preference and operations', surface => {
  it('keeps a future change distinct from a current election, immediate revocation and cancellation', async () => {
    for (const example of f.changes) {
      const { api, sent } = transport(surface, [example.view, example.confirmation]);
      const choice = example.view.preview.choice;
      const preview = await api.preview(f.owner, f.summary, choice, call);
      expect(preview).toEqual(example.view);
      expect(await api.confirm(f.owner, f.summary, preview, { accepted: true }, call)).toEqual(example.confirmation);
      expect(sent[1].path).toBe(choice.action === 'cancel' ? '/maker/subscription/cancellations' : '/plan/renewal-preference');
      expect(sent[1].body).not.toHaveProperty('period');
      expect(sent[1].body).toMatchObject({ accepted: true, previewId: preview.preview.id, expectedVersion: f.summary.version });
    }
  });

  it('keeps staff roles, offer stages, evidence and support disclosures separate', async () => {
    const { api, sent } = transport(surface, [f.catalog, f.draftReceipt, f.ownerCatalog, f.approval,
      f.exceptions, f.finance, f.explained, f.support]);
    expect(await api.offers(f.admin)).toEqual(f.catalog);
    expect(await api.draft(f.admin, f.draft, call)).toEqual(f.draftReceipt);
    const list = await api.offers(f.approver);
    expect(await api.decide(f.approver, list.items[0], { action: 'approve', reason: 'Fixture reviewed' }, call)).toEqual(f.approval);
    const page = await api.exceptions(f.financeTarget, { limit: 20 });
    expect(page).toEqual(f.exceptions);
    expect(await api.reconciliation(f.financeTarget, page.items[0].invoiceId)).toEqual(f.finance);
    expect(await api.explain(f.financeTarget, page.items[0], 'awaiting_provider_confirmation', call)).toEqual(f.explained);
    expect(await api.history(f.supportTarget)).toEqual(f.support);
    expect(sent[3].path).toBe('/ops/subscription-offers/' + list.items[0].offerId + '/decisions');
    expect(sent[4].path).toContain('/ops/subscription-exceptions?marketId=');
    expect(sent[6].body).toMatchObject({ expectedVersion: page.items[0].version });
    expect(S.SupportHistory.safeParse({ ...f.support, timeline: [{ ...f.support.timeline[0], invoiceId: f.owner.actorId }] }).success).toBe(false);
  });

  it('refuses an unapproved action, a forged request and another actor before dispatch', async () => {
    const { api, sent } = transport(surface, []);
    await expect(api.payWebsite(f.owner, f.invoice, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.enroll(f.owner, f.quote, { accepted: true, route: 'grant' }, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.quote(f.owner, { locale: 'ar', ...{ amountMinor: 1 } }, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.payWebsite({ ...f.owner, actorId: f.admin.actorId }, f.authorized, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.decide({ ...f.approver, actorId: f.admin.actorId }, f.ownerCatalog.items[0],
      { action: 'approve', reason: 'Self' }, call)).rejects.toMatchObject({ status: 422 });
    expect(sent).toEqual([]);
  });
});

describe.each(['web','mobile'] as const)('%s recovery and authority', surface => {
  it('accepts a targeted grant without a claim and reactivates at full price', async () => {
    for (const example of [f.grant, f.reactivation]) {
      const { api, sent } = transport(surface, [example.view, example.result]);
      const offerId = example.view.quote.premium!.offerId;
      const displayed = await api.quote(f.owner, { locale: 'en', offerId }, call);
      const enrolled = await api.enroll(f.owner, displayed, { accepted: true, route: example.result.agreement.route }, call);
      expect(enrolled).toEqual(example.result);
      expect(sent[0].body).toEqual({ locale: 'en', offerId });
      if (enrolled.receipt.status === 'granted') {
        expect(enrolled.invoice).toMatchObject({ status: 'scheduled', dueMinor: 0, collection: null, actions: [] });
        expect(enrolled.agreement.quote.premium!.nextRenewal).toBeNull();
      } else expect(enrolled.agreement.quote.premium!.schedule.map(b => b.totalMinor)).toEqual([2999,2999]);
    }
  });

  it('publishes only through the approving Owner, retires separately and scopes grants', async () => {
    const approved: S.Offer = { ...f.ownerCatalog.items[0], stage: 'approved', approvedBy: f.approver.actorId, actions: ['publish'] };
    const live: S.Offer = { ...approved, stage: 'published', actions: ['retire'] };
    const { api, sent } = transport(surface, ['publish','retire'].map(action =>
      ({ owner: f.approver, receipt: { ...f.approval.receipt, action } })));
    const publish = { action: 'publish' as const, reason: 'Approved example' };
    await expect(api.decide({ ...f.approver, actorId: f.owner.actorId }, approved, publish, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.decide(f.approver, live, publish, call)).rejects.toMatchObject({ status: 422 });
    expect((await api.decide(f.approver, approved, publish, call)).receipt.action).toBe('publish');
    expect((await api.decide(f.approver, live, { ...publish, action: 'retire' }, call)).receipt.action).toBe('retire');
    await expect(api.draft(f.admin, f.grantDraft, call)).rejects.toMatchObject({ status: 422 });
    expect(sent).toHaveLength(2);
    const admin = { ...f.admin, makerId: f.owner.makerId };
    const granted = transport(surface, [{ ...f.draftReceipt, owner: admin }]);
    await granted.api.draft(admin, f.grantDraft, call);
    expect(granted.sent[0].body).toMatchObject({ action: 'draft', makerId: f.owner.makerId, terms: f.grantDraft.terms });
  });

  it('keeps pending, review and failed collection distinct from a receipt and never retries a stale choice', async () => {
    for (const example of [f.pending, f.failed, f.review]) {
      const { api, sent } = transport(surface, [example]);
      expect(await api.payWebsite(f.owner, f.authorized, call)).toEqual(example);
      const { receipt: _, expectedVersion: __, ...current } = example;
      await expect(api.payWebsite(f.owner, current, call)).rejects.toMatchObject({ status: 422 });
      expect(sent).toHaveLength(1);
    }
    const replay = { ...f.payment, receipt: f.pending.receipt };
    const { api } = transport(surface, [replay]);
    expect((await api.payWebsite(f.owner, f.authorized, call)).invoice.status).toBe('paid');
  });

  it('sanitizes authentication, scope, conflict, validation and unavailable outcomes', async () => {
    for (const [status, code] of [[401,'unauthenticated'],[403,'forbidden'],[404,'not_found'],
      [409,'refresh_subscription_quote'],[422,'invalid_request']] as const) {
      const { api } = transport(surface, [Response.json({ error: { code, payload: f.finance } }, { status })]);
      await expect(api.get(f.owner)).rejects.toMatchObject({ status, code, details: {} });
    }
    for (const outcome of ['unknown','expired','disabled','reconcile']) {
      const { api } = transport(surface, [{ outcome }]);
      await expect(api.get(f.owner)).rejects.toMatchObject({ code: 'subscription_' + outcome });
    }
    const switched = transport(surface, [f.summary]);
    const inFlight = switched.api.get(f.owner);
    switched.signOut();
    await expect(inFlight).rejects.toMatchObject({ status: 401 });
    await expect(switched.api.get(f.owner)).rejects.toMatchObject({ status: 401 });
    expect(switched.sent).toHaveLength(1);
  });

  it('rejects valid-looking foreign, stale and altered responses without exposing their contents', async () => {
    const switched = { ...f.owner, actorId: f.admin.actorId };
    const { api } = transport(surface, [f.invoice, f.invoice, f.quote,
      { ...f.finance, owner: { ...f.financeTarget, makerId: f.admin.actorId } }, { ...f.invoice, extra: f.finance },
      { ...f.payment, expectedVersion: 1 }]);
    await expect(api.invoice(switched, f.invoice.invoice.invoiceId)).rejects.toMatchObject({ status: 0 });
    await expect(api.invoice(f.owner, f.owner.makerId)).rejects.toMatchObject({ status: 0 });
    await expect(api.quote(f.owner, { locale: 'ar' }, call)).rejects.toMatchObject({ status: 0 });
    await expect(api.reconciliation(f.financeTarget, f.finance.invoiceId)).rejects.toMatchObject({ status: 0 });
    await expect(api.invoice(f.owner, f.invoice.invoice.invoiceId)).rejects.toMatchObject({ status: 0 });
    const bad = transport(surface, [{ ...f.payment, expectedVersion: 1 }]);
    await expect(bad.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    await expect(bad.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 409 });
  });

  it('will not unlock a lost command on a failed, foreign, pending or altered read', async () => {
    const { receipt: _, expectedVersion: __, ...pending } = f.pending;
    const paid = { ...f.authorized, asOf: f.payment.asOf, invoice: { ...f.payment.invoice, version: 4 } };
    const result = { ...f.payment, ...paid };
    const { api, sent } = transport(surface, [new Error('lost'), new Error('offline'), f.authorized, pending, f.authorized, paid, result]);
    const ref = f.authorized.invoice.invoiceId;
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    await expect(pay()).rejects.toMatchObject({ status: 0 });
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject({ status: 0 });
    await expect(pay()).rejects.toMatchObject({ status: 409 });
    await expect(api.invoice(f.owner, f.owner.actorId)).rejects.toMatchObject({ status: 0 });
    await api.invoice(f.owner, ref);
    await expect(pay()).rejects.toMatchObject({ status: 409 });
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    await expect(pay()).rejects.toMatchObject({ status: 409 });
    expect(await api.invoice(f.owner, ref)).toEqual(paid);
    const changed = structuredClone(f.authorized);
    changed.invoice.websiteConsent!.consentId = f.owner.marketId;
    await expect(api.payWebsite(f.owner, changed, call)).rejects.toMatchObject({ status: 409 });
    expect(await pay()).toEqual(result);
    expect(sent.filter(r => r.method === 'POST')).toHaveLength(2);
  });
});

it('keeps unknown eligibility null, never collects against it, and respects elapsed grace at expiry', () => {
  const unknown = structuredClone(f.summary);
  Object.assign(unknown.invoice!, { eligibleMinor: null, shortfallMinor: null, actions: [] });
  Object.assign(unknown, { eligibleMinor: null, actions: [] });
  expect(S.Summary.parse(unknown)).toEqual(unknown);
  expect(S.Summary.safeParse({ ...unknown, actions: ['future'] }).success).toBe(false);
  expect(S.Summary.safeParse({ ...unknown, eligibleMinor: 0 }).success).toBe(false);
  const ended = { ...f.summary, asOf: f.invoice.invoice.deadlineAt, plan: 'basic', benefits: [], period: null,
    invoice: f.pending.invoice, renewal: { ...f.summary.renewal, pendingReconciliation: true }, actions: ['cancel'] };
  expect(S.Summary.parse(ended)).toEqual(ended);
  expect(S.Summary.safeParse({ ...ended, renewal: f.summary.renewal }).success).toBe(false);
  expect(S.Summary.safeParse({ ...ended, actions: ['invoice'] }).success).toBe(false);
  const expired = { ...ended, invoice: { ...f.invoice.invoice, status: 'expired', currentRoute: null,
    actions: [], eligibleMinor: null, shortfallMinor: null }, renewal: null, actions: ['quote'] };
  expect(S.Summary.parse(expired)).toEqual(expired);
  expect(S.Summary.safeParse({ ...expired, asOf: '2027-02-04T04:59:59.999Z' }).success).toBe(false);
});

it('binds scope, schedule, version, invoice route, timeline and separate gross and net evidence', () => {
  const q = f.quote.quote;
  for (const patch of [{ currency: 'EUR' }, { version: 2 }, { timezone: 'UTC' },
    { issuedAt: '2027-01-01T05:00:00' }, { policy: { ...q.policy, taxBps: 600 } }])
    expect(S.Quote.safeParse({ ...q, ...patch }).success).toBe(false);
  expect(S.QuoteView.safeParse({ ...f.quote, asOf: q.expiresAt }).success).toBe(false);
  expect(S.QuoteView.safeParse({ ...f.quote, quote: { ...q, makerId: q.marketId } }).success).toBe(false);
  expect(S.Quote.safeParse({ ...q, premium: null }).success).toBe(true);
  expect(S.Agreement.safeParse({ ...f.enrollment.agreement, quote: { ...q, premium: null } }).success).toBe(false);
  expect(S.Payment.safeParse({ ...f.payment, receipt: { ...f.payment.receipt, attemptId: q.quoteId } }).success).toBe(false);
  expect(S.Preference.safeParse({ ...f.changes[0].confirmation.receipt, version: 9 }).success).toBe(false);
  expect(S.Statement.safeParse({ ...f.website, timeline: [{ ...f.website.timeline[0], invoiceId: q.quoteId }] }).success).toBe(false);
  const review = { ...f.finance, periods: null, totals: { ...f.finance.totals, foodTaxMinor: null, foodPayableMinor: null },
    attempts: [{ ...f.finance.attempts[0], consentVersion: null, verified: false }] };
  expect(S.Reconciliation.parse(review)).toEqual(review);
  expect(S.Reconciliation.safeParse({ ...review, review: false }).success).toBe(false);
  expect(S.Reconciliation.safeParse({ ...f.finance, totals: { ...f.finance.totals, websiteMinor: 2000 } }).success).toBe(false);
  expect(S.Reconciliation.safeParse({ ...f.finance, attempts: [{ ...f.finance.attempts[0], invoiceId: q.quoteId }] }).success).toBe(false);
  const earnings = { ...f.earnings, nextPayout: { ...f.earnings.nextPayout, netMinor: 1101 } };
  expect(S.Statement.parse(earnings)).toEqual(earnings); // separate $9 sale shares the batch
});

describe.each(['web','mobile'] as const)('%s replay integrity', surface => {
  it('never starts a second website attempt on a spent consent under a different key', async () => {
    for (const reply of [f.payment, f.failed, f.pending, f.review]) {
      const { api, sent } = transport(surface, [reply, reply]);
      await api.payWebsite(f.owner, f.authorized, call);
      await expect(api.payWebsite(f.owner, f.authorized, { idempotencyKey: 'next-attempt' })).rejects.toMatchObject({ status: 409 });
      expect(sent).toHaveLength(1);
    }
  });
  it('binds the recovery GET to immutable agreement and period as well as the path', async () => {
    const differentAgreement = structuredClone(f.authorized);
    differentAgreement.agreement.agreementId = differentAgreement.invoice.agreementId = f.owner.marketId;
    const stale = structuredClone(f.authorized);
    stale.invoice.version = 1;
    const { api, sent } = transport(surface, [new Error('lost'), differentAgreement, stale, f.authorized, f.payment]);
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    await expect(pay()).rejects.toMatchObject({ status: 0 });
    const read = () => api.invoice(f.owner, f.authorized.invoice.invoiceId);
    await expect(read()).rejects.toMatchObject({ status: 0 });
    await expect(pay()).rejects.toMatchObject({ status: 409 });
    await expect(read()).rejects.toMatchObject({ status: 0 });
    await expect(pay()).rejects.toMatchObject({ status: 409 });
    await read();
    expect(await pay()).toEqual(f.payment);
    expect(sent.filter(r => r.method === 'POST')).toHaveLength(2);
  });
});

// A website attempt is still in flight. The provider can confirm an earlier
// success after coverage stopped, even if the deadline has since passed.
function pendingStop(action: 'cancel' | 'revoke', overdue = false) {
  const { receipt: _, expectedVersion: __, ...invoice } = f.pending;
  const deadline = invoice.invoice.deadlineAt!;
  const asOf = overdue ? '2027-02-04T05:00:01.000Z' : invoice.asOf;
  invoice.asOf = asOf;
  const basic = { plan: 'basic' as const, benefits: [], period: null };
  const summary: S.Summary = { ...f.summary, ...invoice, version: 3, ...(overdue && basic),
    renewal: { ...f.summary.renewal!, pendingReconciliation: true }, actions: ['cancel','revoke'] };
  const change = f.changes.find(c => c.view.preview.choice.action === action)!;
  const p = change.view.preview;
  const cutoff = action === 'cancel' && !overdue;
  const transition: S.FundingPreview['preview']['transition'] = { ...p.transition, canStillSettle: 'reconcile',
    coverageAfter: cutoff ? 'immediate' : deadline,
    activeInvoice: { ...p.transition.activeInvoice!, status: 'pending', route: 'website', attempt: 1 } };
  const preview = { ...p, expectedVersion: summary.version, transition,
    validUntil: overdue ? '2027-02-04T05:05:01.000Z' : deadline };
  const view: S.FundingPreview = { owner: f.owner, asOf, preview };
  const confirmation: S.FundingReceipt = { owner: f.owner, receipt: { ...change.confirmation.receipt, ...preview,
    effectiveAt: asOf, recordedAt: asOf, version: 4,
    transition: { ...transition, effectiveAt: asOf, coverageAfter: cutoff ? asOf : deadline } } };
  const stopped: S.Summary = { ...summary, ...(cutoff && basic), renewal: null, actions: [], version: 4,
    asOf: new Date(Date.parse(asOf) + 1000).toISOString() };
  return { invoice, summary, stopped, view, confirmation };
}

describe.each(['web','mobile'] as const)('%s stopping renewal with a pending website claim', surface => {
  const previewKey = { idempotencyKey: 'preview-stop' };
  const stopKey = { idempotencyKey: 'confirm-stop' };
  const blocked = { status: 409, code: 'subscription_read_required' };

  it('reads stopped Basic coverage and the pending invoice together in summary and statement', async () => {
    const { stopped, summary } = pendingStop('cancel');
    const statement = { ...f.grace, ...stopped, invoices: [stopped.invoice, f.enrollment.invoice],
      timeline: [...f.grace.timeline, { invoiceId: null, at: summary.asOf, status: 'renewal_stopped' }] };
    const { api } = transport(surface, [stopped, statement, pendingStop('revoke').stopped]);
    expect(await api.get(f.owner)).toEqual(stopped);
    expect(await api.statement(f.owner)).toEqual(statement);
    expect((await api.get(f.owner)).period?.kind).toBe('grace');
    for (const bad of [{ renewal: summary.renewal }, { actions: ['cancel'] }, { benefits: summary.benefits },
      { period: summary.period }, { invoice: f.invoice.invoice }])
      expect(S.Summary.safeParse({ ...stopped, ...bad }).success).toBe(false);
  });

  it.each([['cancel',false], ['cancel',true], ['revoke',false]] as const)(
    'permits %s after both matching reads (overdue %s) without losing payment recovery', async (action, overdue) => {
      const { invoice, summary, view, confirmation } = pendingStop(action, overdue);
      const recovery = new Map<string,string>();
      const start = transport(surface, [new Error('payment reply lost')], recovery);
      await expect(start.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
      const settled = { ...invoice, invoice: { ...f.payment.invoice, version: 4 } };
      const payment = { ...f.payment, ...settled, receipt: f.pending.receipt };
      const otherAttempt = { ...summary, invoice: { ...invoice.invoice, collection: {
        ...invoice.invoice.collection!, attemptId: f.owner.marketId } } };
      const { api, sent } = transport(surface, [invoice, otherAttempt, summary, view, confirmation, invoice, settled, payment], recovery);
      const read = () => api.invoice(f.owner, invoice.invoice.invoiceId);
      const pay = () => api.payWebsite(f.owner, f.authorized, call);
      const preview = (s: S.Summary) => api.preview(f.owner, s, view.preview.choice, previewKey);
      await read();
      await expect(preview(summary)).rejects.toMatchObject(blocked);
      await expect(preview(await api.get(f.owner))).rejects.toMatchObject(blocked);
      const observed = await api.get(f.owner);
      await expect(preview({ ...observed, version: 4 })).rejects.toMatchObject(blocked);
      await expect(api.quote(f.owner, { locale: 'en' }, call)).rejects.toMatchObject(blocked);
      await expect(pay()).rejects.toMatchObject(blocked);
      const displayed = await preview(observed);
      expect(displayed).toEqual(view);
      expect(await api.confirm(f.owner, observed, displayed, { accepted: true }, stopKey)).toEqual(confirmation);
      await expect(pay()).rejects.toMatchObject(blocked);
      await read();
      await expect(pay()).rejects.toMatchObject(blocked);
      await read();
      await expect(api.payWebsite(f.owner, f.authorized, stopKey)).rejects.toMatchObject(blocked);
      expect(sent.map(x => x.method)).toEqual(['GET','GET','GET','POST','POST','GET','GET']);
      expect(sent[4].path).toBe(action === 'cancel' ? '/maker/subscription/cancellations' : '/plan/renewal-preference');
      expect(await pay()).toEqual(payment);
      expect(sent.at(-1)).toEqual(start.sent[0]);
    });

  it('recovers a lost cancellation receipt separately on reopen, even while the payment is pending', async () => {
    const { invoice, summary, stopped, view, confirmation } = pendingStop('cancel');
    const recovery = new Map<string,string>();
    const start = transport(surface, [new Error('lost'), summary, invoice, view, new Error('lost')], recovery);
    await expect(start.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    const s = await start.api.get(f.owner);
    await expect(start.api.preview(f.owner, s, view.preview.choice, previewKey)).rejects.toMatchObject(blocked);
    await start.api.invoice(f.owner, invoice.invoice.invoiceId);
    const preview = await start.api.preview(f.owner, s, view.preview.choice, previewKey);
    await expect(start.api.confirm(f.owner, s, preview, { accepted: true }, stopKey)).rejects.toMatchObject({ status: 0 });
    const canceled: S.Invoice = { ...invoice, asOf: stopped.asOf, invoice: { ...f.failed.invoice, version: 4,
      status: 'canceled', currentRoute: null, eligibleMinor: null, shortfallMinor: null } };
    const staleStop = { ...stopped, version: summary.version - 1, invoice: { ...invoice.invoice, version: 5 } };
    const { api, sent } = transport(surface, [f.summary, staleStop, stopped, confirmation, invoice, canceled,
      { ...f.failed, ...canceled }], recovery);
    const retry = (key = stopKey) => api.confirm(f.owner, s, preview, { accepted: true }, key);
    await expect(retry()).rejects.toMatchObject(blocked);
    await expect(api.get(f.owner)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    await expect(retry()).rejects.toMatchObject(blocked);
    await expect(api.get(f.owner)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    await expect(retry()).rejects.toMatchObject(blocked);
    expect(await api.get(f.owner)).toEqual(stopped);
    await expect(retry(previewKey)).rejects.toMatchObject(blocked);
    expect(await retry()).toEqual(confirmation);
    expect(sent[3]).toEqual(start.sent[4]);
    await api.invoice(f.owner, invoice.invoice.invoiceId);
    await expect(api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject(blocked);
    await api.invoice(f.owner, invoice.invoice.invoiceId);
    expect(sent.map(x => x.method)).toEqual(['GET','GET','GET','POST','GET','GET']);
    expect((await api.payWebsite(f.owner, f.authorized, call)).invoice.status).toBe('canceled');
    expect(sent.at(-1)).toEqual(start.sent[0]);
    await expect(api.payWebsite(f.owner, f.authorized, previewKey)).rejects.toMatchObject({ code: 'subscription_consent_used' });
  });

  it('can stop renewal after settlement without replaying payment or cutting the paid term short', async () => {
    const { agreement, owner, invoice, asOf } = f.payment;
    const paid = { agreement, owner, invoice, asOf };
    const summary: S.Summary = { ...f.summary, ...paid, period: f.website.period, actions: ['cancel'], version: 3 };
    const change = f.changes.find(c => c.view.preview.choice.action === 'cancel')!;
    const end = invoice.endsAt;
    const preview: S.FundingPreview['preview'] = { ...change.view.preview, expectedVersion: 3,
      period: f.changes[0].view.preview.period, validUntil: end, grace: false, deadlineAt: null, affectedInvoiceId: null,
      transition: { ...change.view.preview.transition, coverageEndsAt: end, coverageAfter: end, activeInvoice: null } };
    const receipt = { ...change.confirmation.receipt, ...preview, version: 4, effectiveAt: asOf, recordedAt: asOf,
      transition: { ...preview.transition, effectiveAt: asOf } };
    const { api, sent } = transport(surface, [new Error('lost'), paid, summary, { owner, asOf, preview }, { owner, receipt }]);
    await expect(api.payWebsite(owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    await api.invoice(owner, invoice.invoiceId);
    const observed = await api.get(owner);
    const displayed = await api.preview(owner, observed, preview.choice, previewKey);
    const result = await api.confirm(owner, observed, displayed, { accepted: true }, stopKey);
    expect(result.receipt.transition.coverageAfter).toBe(end);
    await expect(api.payWebsite(owner, f.authorized, stopKey)).rejects.toMatchObject(blocked);
    expect(sent.filter(s => s.path.endsWith('/web-payment'))).toHaveLength(1);
  });
});

describe.each(['web','mobile'] as const)('%s disputed grace', surface => {
  it('keeps a newer website choice under review without enabling payment', async () => {
    const { summary, view } = pendingStop('cancel');
    summary.invoice = { ...f.failed.invoice, review: true, eligibleMinor: null, shortfallMinor: null };
    view.preview.transition.activeInvoice!.status = 'review';
    const { api, sent } = transport(surface, [summary, view]);
    const observed = await api.get(f.owner);
    expect(await api.preview(f.owner, observed, view.preview.choice, call)).toEqual(view);
    const invoice = { ...f.invoice, asOf: summary.asOf, invoice: summary.invoice };
    await expect(api.payWebsite(f.owner, invoice, call)).rejects.toMatchObject({ status: 422 });
    expect(sent).toHaveLength(2);
  });

  it.each(['cancel','revoke'] as const)('recovers %s without clearing review or releasing payment', async action => {
    // P06-15 QA14. A verified failure is followed by contradictory evidence.
    const { summary, stopped, view, confirmation } = pendingStop(action);
    const invoice: S.Invoice = { owner: f.owner, agreement: f.failed.agreement, asOf: summary.asOf,
      invoice: { ...f.failed.invoice, review: true, currentRoute: null, eligibleMinor: null, shortfallMinor: null } };
    summary.invoice = invoice.invoice;
    stopped.invoice = action === 'cancel' ? { ...invoice.invoice, version: 4, status: 'canceled' } : invoice.invoice;
    for (const t of [view.preview.transition, confirmation.receipt.transition])
      t.activeInvoice = { ...t.activeInvoice!, status: 'review', route: null };
    const statement = { ...f.grace, ...summary, invoices: [summary.invoice, f.enrollment.invoice] };
    const { api, sent } = transport(surface, [new Error('lost'), invoice, summary, statement, view,
      new Error('lost stop'), stopped, confirmation, invoice, { ...invoice, invoice: stopped.invoice }]);
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    const blocked = { code: 'subscription_read_required' };
    await expect(pay()).rejects.toMatchObject({ status: 0 });
    await api.invoice(f.owner, invoice.invoice.invoiceId);
    const observed = await api.get(f.owner);
    expect(observed).toEqual(summary);
    expect(await api.statement(f.owner)).toEqual(statement);
    await expect(pay()).rejects.toMatchObject(blocked);
    await expect(api.payWebsite(f.owner, invoice, call)).rejects.toMatchObject({ status: 422 });
    await expect(api.preview(f.owner, observed, f.changes[0].view.preview.choice, call)).rejects.toMatchObject({ status: 422 });
    const displayed = await api.preview(f.owner, observed, view.preview.choice, { idempotencyKey: 'preview-stop' });
    expect(displayed.preview.transition.canStillSettle).toBe('reconcile');
    const confirm = () => api.confirm(f.owner, observed, displayed, { accepted: true }, { idempotencyKey: 'confirm-stop' });
    await expect(confirm()).rejects.toMatchObject({ status: 0 });
    await expect(confirm()).rejects.toMatchObject(blocked);
    expect(await api.get(f.owner)).toEqual(stopped);
    expect(await confirm()).toEqual(confirmation);
    if (action === 'cancel') {
      await expect(api.invoice(f.owner, invoice.invoice.invoiceId)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
      await expect(pay()).rejects.toMatchObject(blocked);
    }
    expect((await api.invoice(f.owner, invoice.invoice.invoiceId)).invoice).toEqual(stopped.invoice);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(sent[7]).toEqual(sent[5]);
    expect(sent.filter(s => s.path.endsWith('/web-payment'))).toHaveLength(1);
    for (const patch of [{ actions: ['future'] }, { actions: ['invoice'] }, { renewal: f.summary.renewal },
      { invoice: { ...summary.invoice, websiteConsent: f.authorized.invoice.websiteConsent, actions: ['web-payment'] } }])
      expect(S.Summary.safeParse({ ...summary, ...patch }).success).toBe(false);
  });
});

// Device A lost its failed website receipt. Device B then chose new funding
// and started a distinct attempt on the same invoice.
function laterAttempt(outcome: 'website' | 'earnings' | 'pending') {
  const line = outcome === 'pending' ? f.pending.invoice : outcome === 'earnings' ? f.earnings.invoice! : f.payment.invoice;
  const current: S.Invoice = { owner: f.owner, asOf: f.payment.asOf, agreement: f.payment.agreement,
    invoice: { ...line, version: 5, collection: { ...line.collection!, number: 2, consentVersion: 4,
      attemptId: '00000000-0000-4000-8000-000000000503', consentId: '00000000-0000-4000-8000-000000000704' } } };
  const result = { ...f.failed, ...current, originalAttempt: f.failed.invoice.collection! };
  return { current, result };
}

describe.each(['web','mobile'] as const)('%s first invoice during enrollment', surface => {
  const { receipt, ...paid } = f.enrollment;
  const { invoice, owner, agreement } = paid;
  const ref = invoice.invoiceId;
  const decision = { accepted: true, route: 'website' } as const;
  const mismatch = { status: 0, code: 'response_identity_mismatch' };
  const pending: S.Invoice = { ...paid, invoice: { ...invoice, version: 1, status: 'pending', paidAt: null,
    route: null, collectedMinor: 0, websiteMinor: 0, shortfallMinor: null,
    collection: { ...invoice.collection!, status: 'pending', settlementId: null } } };
  const summary: S.Summary = { ...f.summary, ...pending, plan: 'review', period: null, benefits: [], renewal: null, actions: [] };
  const statement: S.Statement = { ...summary, agreements: [agreement], invoices: [pending.invoice], deductions: [], timeline: [] };
  const reconcile: S.Enrollment = { ...pending, receipt: { ...receipt, status: 'reconcile' } };

  const otherId = '00000000-0000-4000-8000-000000000199';
  const otherInvoice = { ...pending.invoice, invoiceId: otherId,
    collection: { ...pending.invoice.collection!, invoiceId: otherId } };
  const duplicate = { ...reconcile, invoice: otherInvoice, receipt: { ...reconcile.receipt, invoiceId: otherId } };
  const settled: S.Summary = { ...f.summary, ...paid, renewal: null, actions: ['future'],
    period: { kind: 'paid', invoiceId: ref, startsAt: invoice.startsAt, endsAt: invoice.endsAt } };

  it.each(['get','statement','invoice'] as const)('keeps the paid %s invoice when enrollment returns a different ID', async method => {
    let finish!: (result: S.Enrollment) => void;
    const delayed = new Promise<S.Enrollment>(resolve => { finish = resolve; });
    const recovery = new Map<string,string>();
    const { api } = transport(surface, [delayed, paid], recovery);
    const slow = api.enroll(owner, f.quote, decision, call);
    const views = { get: settled, statement: { ...statement, ...settled, invoices: [invoice] }, invoice: paid };
    const reader = transport(surface, [views[method]], recovery).api;
    expect(await (method === 'invoice' ? reader.invoice(owner, ref) : reader[method](owner))).toEqual(views[method]);
    finish(duplicate);
    await expect(slow).rejects.toMatchObject(mismatch);
    expect(await api.invoice(owner, ref)).toEqual(paid);
  });

  it.each(['get','statement','invoice'] as const)('keeps the enrollment invoice across a late %s with another ID', async method => {
    let finish!: () => void;
    const views = { get: { ...summary, invoice: otherInvoice },
      statement: { ...statement, invoice: otherInvoice, invoices: [otherInvoice] }, invoice: { ...pending, invoice: otherInvoice } };
    const delayed = new Promise(resolve => { finish = () => resolve(views[method]); });
    const recovery = new Map<string,string>();
    const { api } = transport(surface, [delayed, f.enrollment], recovery);
    const slow = method === 'invoice' ? api.invoice(owner, otherId) : api[method](owner);
    expect(await api.enroll(owner, f.quote, decision, call)).toEqual(f.enrollment);
    const saved = new Map(recovery);
    finish();
    await expect(slow).rejects.toMatchObject(mismatch);
    expect(recovery).toEqual(saved);
  });

  it('remembers the original invoice after a lost enrollment reply and reopen', async () => {
    const recovery = new Map<string,string>();
    const original = transport(surface, [new Error('lost'), settled], recovery);
    await expect(original.api.enroll(owner, f.quote, decision, call)).rejects.toMatchObject({ code: 'network_error' });
    expect(await original.api.get(owner)).toEqual(settled);
    const { api } = transport(surface, [duplicate, settled, f.enrollment], new Map(recovery));
    await expect(api.enroll(owner, f.quote, decision, call)).rejects.toMatchObject(mismatch);
    expect(await api.get(owner)).toEqual(settled);
    expect(await api.enroll(owner, f.quote, decision, call)).toEqual(f.enrollment);
  });

  it('keeps one invoice per maker and start instant across agreements and time offsets', async () => {
    const shifted = { ...f.invoice, invoice: { ...f.invoice.invoice, invoiceId: otherId,
      startsAt: '2027-02-01T00:00:00.000-05:00' } };
    const { api } = transport(surface, [f.invoice, shifted, f.grant.result, f.invoice]);
    expect(await api.invoice(owner, f.invoice.invoice.invoiceId)).toEqual(f.invoice);
    await expect(api.invoice(owner, otherId)).rejects.toMatchObject(mismatch);
    await expect(api.enroll(owner, f.grant.view, { accepted: true, route: 'grant' }, call)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(owner, f.invoice.invoice.invoiceId)).toEqual(f.invoice);
  });

  it('allows later periods and separate makers but only one first or grant invoice per agreement', async () => {
    const grant = f.grant.result;
    const sameAgreement = { ...grant, agreement: { ...grant.agreement, agreementId: agreement.agreementId },
      invoice: { ...grant.invoice, agreementId: agreement.agreementId }, receipt: { ...grant.receipt, agreementId: agreement.agreementId } };
    const maker = { ...owner, makerId: '00000000-0000-4000-8000-000000000198' };
    const separate = { ...pending, owner: maker, invoice: otherInvoice,
      agreement: { ...agreement, quote: { ...agreement.quote, makerId: maker.makerId } } };
    const { api } = transport(surface, [paid, sameAgreement, f.invoice, separate]);
    expect(await api.invoice(owner, ref)).toEqual(paid);
    await expect(api.enroll(owner, f.grant.view, { accepted: true, route: 'grant' }, call)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(owner, f.invoice.invoice.invoiceId)).toEqual(f.invoice);
    expect(await api.invoice(maker, otherId)).toEqual(separate);
  });


  it.each(['get','statement','invoice'] as const)('rejects a delayed pending %s after enrollment settled', async method => {
    let release!: () => void;
    const delayed = new Promise(resolve => { release = () => resolve({ get: summary, statement, invoice: pending }[method]); });
    const recovery = new Map<string,string>();
    const { api } = transport(surface, [delayed, paid], recovery);
    const slow = method === 'invoice' ? api.invoice(owner, ref) : api[method](owner);
    const other = transport(surface, [f.enrollment], recovery);
    expect(await other.api.enroll(owner, f.quote, decision, call)).toEqual(f.enrollment);
    release();
    await expect(slow).rejects.toMatchObject(mismatch);
    expect(await api.invoice(owner, ref)).toEqual(paid);
  });

  it('rejects delayed reconciliation after a paid detail and requires a fresh summary before replay', async () => {
    let release!: (value: S.Enrollment) => void;
    const delayed = new Promise<S.Enrollment>(resolve => { release = resolve; });
    const recovery = new Map<string,string>();
    const current: S.Summary = { ...f.summary, ...paid, renewal: null, actions: ['future'],
      period: { kind: 'paid', invoiceId: ref, startsAt: invoice.startsAt, endsAt: invoice.endsAt } };
    const { api, sent } = transport(surface, [delayed, summary, current, f.enrollment], recovery);
    const enroll = () => api.enroll(owner, f.quote, decision, call);
    const slow = enroll();
    const other = transport(surface, [paid], recovery);
    expect(await other.api.invoice(owner, ref)).toEqual(paid);
    release(reconcile);
    await expect(slow).rejects.toMatchObject(mismatch);
    await expect(api.get(owner)).rejects.toMatchObject(mismatch);
    await expect(enroll()).rejects.toMatchObject({ code: 'subscription_read_required' });
    expect(await api.get(owner)).toEqual(current);
    expect(await enroll()).toEqual(f.enrollment);
    expect(sent[3]).toEqual(sent[0]);
  });

  it('accepts pending enrollment before settlement and rejects a later conflicting settlement', async () => {
    const changed = { ...invoice, version: 3, collection: { ...invoice.collection!, settlementId: f.payment.invoice.collection!.settlementId } };
    const { api } = transport(surface, [reconcile, paid, { ...f.enrollment, invoice: changed }, paid]);
    expect(await api.enroll(owner, f.quote, decision, call)).toEqual(reconcile);
    expect(await api.invoice(owner, ref)).toEqual(paid);
    await expect(api.enroll(owner, f.quote, decision, call)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(owner, ref)).toEqual(paid);
  });
});

describe.each(['web','mobile'] as const)('%s overlapping subscription reads', surface => {
  const ref = f.authorized.invoice.invoiceId;
  const mismatch = { status: 0, code: 'response_identity_mismatch' };
  const { receipt: _, expectedVersion: __, ...paid } = f.payment;
  const { agreements, invoices, deductions, timeline, ...paidSummary } = f.website;

  it('requires a read started after each lost reply, even on an identical retry across clients', async () => {
    let release!: (value: S.Invoice) => void;
    const delayed = new Promise<S.Invoice>(resolve => { release = resolve; });
    const recovery = new Map<string,string>();
    const start = transport(surface, [new Error('lost'), delayed], recovery);
    const retry = transport(surface, [f.authorized, new Error('lost again')], recovery);
    await expect(start.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ code: 'network_error' });
    const slow = start.api.invoice(f.owner, ref);
    expect(await retry.api.invoice(f.owner, ref)).toEqual(f.authorized);
    await expect(retry.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ code: 'network_error' });
    expect(retry.sent[1]).toEqual(start.sent[0]);
    release(f.authorized);
    expect(await slow).toEqual(f.authorized);
    const { api, sent } = transport(surface, [f.authorized, f.payment], recovery);
    const replay = () => api.payWebsite(f.owner, f.authorized, call);
    await expect(replay()).rejects.toMatchObject({ status: 409, code: 'subscription_read_required' });
    expect(sent).toEqual([]);
    expect(await api.invoice(f.owner, ref)).toEqual(f.authorized);
    expect(await replay()).toEqual(f.payment);
    expect(sent[1]).toEqual(start.sent[0]);
  });

  it.each(['get','statement'] as const)('rejects delayed grace on %s after a paid detail', async method => {
    let release!: (value: S.Summary) => void;
    const delayed = new Promise<S.Summary>(resolve => { release = resolve; });
    const recovery = new Map<string,string>();
    const { api } = transport(surface, [delayed, f.earnings, f.website], recovery);
    const slow = api[method](f.owner);
    const detail = transport(surface, [paid], recovery);
    expect(await detail.api.invoice(f.owner, ref)).toEqual(paid);
    release(method === 'get' ? f.summary : f.grace);
    await expect(slow).rejects.toMatchObject(mismatch);
    await expect(api.statement(f.owner)).rejects.toMatchObject(mismatch);
    expect(await api.statement(f.owner)).toEqual(f.website);
  });

  it.each(['get','statement'] as const)('rejects delayed payment actions after a paid %s', async method => {
    let release!: (value: S.Invoice) => void;
    const delayed = new Promise<S.Invoice>(resolve => { release = resolve; });
    const recovery = new Map<string,string>();
    const { api } = transport(surface, [delayed, { ...f.authorized, invoice: { ...f.authorized.invoice, version: 4 } }, paid], recovery);
    const slow = api.invoice(f.owner, ref);
    const response = method === 'get' ? paidSummary : f.website;
    const observer = transport(surface, [response], recovery);
    expect(await observer.api[method](f.owner)).toEqual(response);
    release(f.authorized);
    await expect(slow).rejects.toMatchObject(mismatch);
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(f.owner, ref)).toEqual(paid);
  });

  it.each(['get','statement'] as const)('blocks a previously permitted retry after %s shows a pending invoice', async method => {
    const { invoice, summary } = pendingStop('cancel');
    const pending = method === 'get' ? summary : { ...f.grace, ...summary, invoices: [invoice.invoice, f.enrollment.invoice] };
    const settled = { ...paid, invoice: { ...paid.invoice, version: 4 } };
    const payment = { ...f.payment, ...settled };
    const { api, sent } = transport(surface, [new Error('lost'), f.authorized, pending, settled, payment]);
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    await expect(pay()).rejects.toMatchObject({ code: 'network_error' });
    expect(await api.invoice(f.owner, ref)).toEqual(f.authorized);
    expect(await api[method](f.owner)).toEqual(pending);
    await expect(pay()).rejects.toMatchObject({ code: 'subscription_read_required' });
    expect(sent.map(r => r.method)).toEqual(['POST','GET','GET']);
    expect(await api.invoice(f.owner, ref)).toEqual(settled);
    expect(await pay()).toEqual(payment);
    expect(sent[4]).toEqual(sent[0]);
  });

  it('keeps statement history separate from current invoice revisions and settlements', async () => {
    const { receipt: _, ...first } = f.enrollment;
    const earlierMonth = { ...first, invoice: { ...first.invoice, version: 7 } };
    const { api } = transport(surface, [earlierMonth, f.website, paid, first, earlierMonth]);
    const priorRef = first.invoice.invoiceId;
    expect(await api.invoice(f.owner, priorRef)).toEqual(earlierMonth);
    expect(await api.statement(f.owner)).toEqual(f.website);
    expect(await api.invoice(f.owner, ref)).toEqual(paid);
    await expect(api.invoice(f.owner, priorRef)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(f.owner, priorRef)).toEqual(earlierMonth);
  });
});

describe.each(['web','mobile'] as const)('%s website receipt after another attempt', surface => {
  const blocked = { code: 'subscription_read_required' };
  const ref = f.authorized.invoice.invoiceId;
  const other = { idempotencyKey: 'other-attempt' };
  const mismatch = { status: 0, code: 'response_identity_mismatch' };
  const earlier = { ...f.authorized, asOf: f.failed.asOf, invoice: f.failed.invoice };

  it('checks an in-flight payment against a concurrent read in another client', async () => {
    const { current, result } = laterAttempt('website');
    let release!: (value: S.Payment) => void;
    const delayed = new Promise<S.Payment>(resolve => { release = resolve; });
    const recovery = new Map<string,string>();
    const { api, sent } = transport(surface, [delayed, current, result], recovery);
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    const first = pay();
    const observer = transport(surface, [current], recovery);
    expect(await observer.api.invoice(f.owner, ref)).toEqual(current);
    release(f.failed);
    await expect(first).rejects.toMatchObject(mismatch);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    expect(await pay()).toEqual(result);
    expect(sent.map(r => r.method)).toEqual(['POST','GET','POST']);
    expect(sent[2]).toEqual(sent[0]);
  });

  it('isolates invoice revisions by maker and rejects equal or newer reversals of settlement', async () => {
    const { current } = laterAttempt('website');
    const otherMaker = structuredClone(earlier);
    otherMaker.owner.makerId = otherMaker.agreement.quote.makerId = f.admin.actorId;
    const reverted = (version: number) => ({ ...earlier, invoice: { ...earlier.invoice, version } });
    const { api, sent } = transport(surface, [current, otherMaker, reverted(5), reverted(6), current]);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    expect(await api.invoice(otherMaker.owner, ref)).toEqual(otherMaker);
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject(mismatch);
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    expect(sent.map(r => r.method)).toEqual(Array(5).fill('GET'));
  });

  it.each(['before','after'])('rejects a delayed grace read %s recovering a paid invoice', async timing => {
    const { current, result } = laterAttempt('website');
    let release!: (value: S.Invoice) => void;
    const delayed = new Promise<S.Invoice>(resolve => { release = resolve; });
    const { api, sent } = transport(surface, [new Error('lost'), delayed, current,
      ...(timing === 'after' ? [result] : []), f.failed]);
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    await expect(pay()).rejects.toMatchObject({ status: 0 });
    const slow = api.invoice(f.owner, ref);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    if (timing === 'after') expect(await pay()).toEqual(result);
    release(earlier);
    await expect(slow).rejects.toMatchObject(mismatch);
    await expect(pay()).rejects.toMatchObject(mismatch);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(sent.map(r => r.method)).toEqual(timing === 'after' ? ['POST','GET','GET','POST','POST'] : ['POST','GET','GET','POST']);
    expect(sent.at(-1)).toEqual(sent[0]);
  });

  it('retains the newest replay across reopen, rejected responses and lost retries', async () => {
    const { current, result } = laterAttempt('earnings');
    const next = { ...current, invoice: { ...current.invoice, version: 6 } };
    const swapped = { ...next, invoice: { ...next.invoice, version: 7,
      collection: { ...next.invoice.collection!, settlementId: f.owner.actorId } } };
    const recovery = new Map<string,string>();
    const first = transport(surface, [new Error('lost'), earlier, result], recovery);
    await expect(first.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    expect(await first.api.invoice(f.owner, ref)).toEqual(earlier);
    expect(await first.api.payWebsite(f.owner, f.authorized, call)).toEqual(result);
    const { api, sent } = transport(surface, [f.failed, earlier, swapped, next, new Error('lost again'),
      current, next, { ...result, ...swapped }, next, { ...result, ...next }], new Map(recovery));
    const pay = () => api.payWebsite(f.owner, f.authorized, call);
    const read = () => api.invoice(f.owner, ref);
    await expect(pay()).rejects.toMatchObject(mismatch);
    await expect(read()).rejects.toMatchObject(mismatch);
    await expect(read()).rejects.toMatchObject(mismatch);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(await read()).toEqual(next);
    await expect(pay()).rejects.toMatchObject({ code: 'network_error' });
    await expect(read()).rejects.toMatchObject(mismatch);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(await read()).toEqual(next);
    await expect(pay()).rejects.toMatchObject(mismatch);
    expect(await read()).toEqual(next);
    expect(await pay()).toEqual({ ...result, ...next });
    expect(sent.filter(r => r.method === 'POST')).toEqual(Array(4).fill(first.sent[0]));
  });

  it('keeps the first settlement separate from a later invoice with a lower version', async () => {
    const { current, result } = laterAttempt('website');
    const invoiceId = '00000000-0000-4000-8000-000000000152';
    const consentId = '00000000-0000-4000-8000-000000000705';
    const [, , march, april] = f.quote.quote.premium!.schedule;
    const dates = { invoiceId, month: 2, startsAt: march.dueAt, endsAt: april.dueAt,
      deadlineAt: march.deadlineAt, deadlineLocal: march.deadlineLocal };
    const authorized = { ...f.authorized, asOf: march.dueAt, invoice: { ...f.authorized.invoice, ...dates,
      websiteConsent: { ...f.authorized.invoice.websiteConsent!, invoiceId, consentId } } };
    const collection = { ...f.payment.invoice.collection!, invoiceId, consentId,
      attemptId: '00000000-0000-4000-8000-000000000504', settlementId: '00000000-0000-4000-8000-000000000604' };
    const paid = { ...f.payment, asOf: march.dueAt, invoice: { ...f.payment.invoice, ...dates,
      paidAt: march.dueAt, collection }, receipt: { ...f.payment.receipt, invoiceId, attemptId: collection.attemptId } };
    const { api, sent } = transport(surface, [new Error('lost'), current, result, authorized, paid, earlier, current]);
    await expect(api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    expect(await api.payWebsite(f.owner, f.authorized, call)).toEqual(result);
    expect(await api.invoice(f.owner, invoiceId)).toEqual(authorized);
    expect(await api.payWebsite(f.owner, authorized, other)).toEqual(paid);
    await expect(api.invoice(f.owner, ref)).rejects.toMatchObject(mismatch);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    expect(sent.filter(r => r.method === 'POST').map(r => r.key)).toEqual([call.idempotencyKey, call.idempotencyKey, other.idempotencyKey]);
  });

  it.each(['website','earnings'] as const)('recovers the original failure after a later %s settlement', async route => {
    const { current, result } = laterAttempt(route);
    const recovery = new Map<string,string>();
    const first = transport(surface, [new Error('lost')], recovery);
    await expect(first.api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    const { api, sent } = transport(surface, [current, result, f.quote], recovery);
    const pay = (key = call) => api.payWebsite(f.owner, f.authorized, key);
    await expect(pay()).rejects.toMatchObject(blocked);
    expect(await api.invoice(f.owner, ref)).toEqual(current);
    await expect(pay(other)).rejects.toMatchObject(blocked);
    expect(await pay()).toEqual(result);
    await expect(pay(other)).rejects.toMatchObject({ code: 'subscription_consent_used' });
    expect(await api.quote(f.owner, { locale: 'en' }, other)).toEqual(f.quote);
    expect(sent[1]).toEqual(first.sent[0]);
    expect(sent.map(s => s.method)).toEqual(['GET','POST','POST']);
  });

  it('blocks replay on a pending read but shows a new claim that began after a definitive read', async () => {
    const { current, result } = laterAttempt('pending');
    const { owner, asOf, agreement, invoice } = f.failed;
    const { api, sent } = transport(surface, [new Error('lost'), { owner, asOf, agreement, invoice }, result]);
    await expect(api.payWebsite(owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    await api.invoice(owner, ref);
    expect(await api.payWebsite(owner, f.authorized, call)).toEqual(result);
    await expect(api.payWebsite(owner, current, other)).rejects.toMatchObject({ status: 422 });
    expect(sent[2]).toEqual(sent[0]);
    const pending = transport(surface, [new Error('lost'), current]);
    await expect(pending.api.payWebsite(owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
    await pending.api.invoice(owner, ref);
    await expect(pending.api.payWebsite(owner, f.authorized, call)).rejects.toMatchObject(blocked);
    expect(pending.sent).toHaveLength(2);
  });

  it('rejects a replay that loses or substitutes the latest observed settlement', async () => {
    const { current, result } = laterAttempt('website');
    const invoice = current.invoice;
    for (const wrong of [f.failed, f.payment, { ...result, invoice: { ...invoice, version: 4 } },
      { ...result, invoice: { ...invoice, version: 6, collection: { ...invoice.collection!, attemptId: f.owner.makerId } } }]) {
      const { api, sent } = transport(surface, [new Error('lost'), current, wrong]);
      const pay = () => api.payWebsite(f.owner, f.authorized, call);
      await expect(pay()).rejects.toMatchObject({ status: 0 });
      await api.invoice(f.owner, ref);
      await expect(pay()).rejects.toMatchObject({ status: 0 });
      await expect(pay()).rejects.toMatchObject(blocked);
      expect(sent[2]).toEqual(sent[0]);
    }
  });

  it('keeps an earnings settlement that won before the website claim', async () => {
    const invoice = f.earnings.invoice!;
    const won = { ...f.payment, invoice, receipt: { ...f.payment.receipt, attemptId: invoice.collection!.attemptId } };
    const { api } = transport(surface, [won]);
    expect(await api.payWebsite(f.owner, f.authorized, call)).toEqual(won);
  });

  it('rejects mismatched, unresolved or reused attempts and consent on either route', async () => {
    for (const route of ['website','earnings'] as const) {
      const { current, result } = laterAttempt(route);
      const a = result.originalAttempt;
      const b = current.invoice.collection!;
      const changed = (patch: Partial<S.Collection>) => ({ ...result, originalAttempt: { ...a, ...patch } });
      for (const corrupt of [
        { ...result, originalAttempt: undefined }, changed({ invoiceId: f.owner.marketId }),
        changed({ attemptId: b.attemptId }), changed({ route: 'earnings' }), changed({ status: 'pending' }),
        changed({ status: 'settled', settlementId: b.settlementId }), changed({ number: 2 }),
        changed({ consentId: b.consentId }), changed({ consentVersion: b.consentVersion }),
        { ...result, receipt: { ...result.receipt, status: 'settled' } },
        { ...result, receipt: { ...result.receipt, attemptId: b.attemptId } },
      ]) expect(S.Payment.safeParse(corrupt).success).toBe(false);
      for (const corrupt of [changed({ consentId: f.owner.makerId }), changed({ consentVersion: 2 }),
        { ...changed({ number: 2 }), invoice: { ...current.invoice, collection: { ...b, number: 3 } } }]) {
        const { api, sent } = transport(surface, [corrupt]);
        await expect(api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject({ status: 0 });
        await expect(api.payWebsite(f.owner, f.authorized, call)).rejects.toMatchObject(blocked);
        expect(sent).toHaveLength(1);
      }
    }
  });
});
