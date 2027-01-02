import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createApiClient, subscriptionFixtures as f, Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { recoveryStore } from '../../lib/subscription-commands';
import { PlanManager } from './PlanManager';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));

const { makerId, marketId, actorId } = f.owner;
const root = '/v1/maker/subscription';
const pay = `/v1/renewal-invoices/${f.authorized.invoice.invoiceId}/web-payment`;
const reply = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status: number, code: string) => reply({ error: { code, message: code } }, status);
const basic: S.Summary = { ...f.summary, plan: 'basic', benefits: [], period: null, agreement: null, invoice: null, renewal: null,
  eligibleMinor: 0, payoutCycle: null, actions: ['quote'] };
const statement = (s: S.Summary, more: Partial<S.Statement> = {}): S.Statement => ({ ...s, agreements: s.agreement ? [s.agreement] : [],
  invoices: s.invoice ? [s.invoice] : [], deductions: [], timeline: [], ...more });
const summaryOf = ({ agreements: _a, invoices: _i, deductions: _d, timeline: _t, ...s }: S.Statement): S.Summary => s;
const paying: S.Summary = { ...f.summary, version: 3, invoice: f.authorized.invoice, eligibleMinor: 0, actions: ['future', 'revoke', 'cancel'] };
type Call = { method: string; path: string; key: string | null; body: Record<string, unknown> | null };
let state: { summary: unknown; statement: unknown; invoice: unknown };
let posts: (() => Response | Promise<Response>)[];
let calls: Call[];
const sent = () => calls.filter(call => call.method === 'POST');
const fetchImpl = (async (url: string, init: RequestInit = {}) => {
  const method = init.method ?? 'GET';
  const path = new URL(String(url)).pathname;
  calls.push({ method, path, key: new Headers(init.headers).get('idempotency-key'), body: init.body ? JSON.parse(String(init.body)) : null });
  if (method === 'GET') return reply(path === root ? state.summary : path === root + '/statement' ? state.statement : state.invoice)();
  const next = posts.shift();
  if (!next) throw new TypeError('offline');
  return next();
}) as unknown as typeof fetch;

function plan(summary: S.Summary, full: S.Statement = statement(summary), invoice: unknown = null) {
  state = { summary: S.Statement.parse(full) && summary, statement: full, invoice };
}
function signIn(change: Record<string, unknown> = {}) {
  const current = () => true;
  api.value = { restoring: false, marketId, isSessionCurrent: current, storage: { scope: 'test' }, person: { personId: actorId, grants: [] },
    ownedMaker: { id: makerId, personId: actorId, marketId },
    market: { id: marketId, name: 'Maryland', timezone: 'America/New_York', currency: 'USD', currencyExponent: 2 },
    client: createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token', fetchImpl, subscriptionRecovery: recoveryStore('test') }), ...change };
}
const page = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><PlanManager/></LocaleProvider>;
async function open(locale: 'en' | 'ar' = 'en') {
  const view = render(page(locale));
  await act(async () => {});
  return view;
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const user = () => userEvent.setup();

beforeEach(() => {
  localStorage.clear(); calls = []; posts = [];
  const held = new Set<string>();
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: {
    request: async (name: string, _: unknown, work: (lock: object | null) => Promise<unknown>) => {
      if (held.has(name)) return work(null);
      held.add(name);
      try { return await work({}); } finally { held.delete(name); }
    } } }));
  signIn();
});
afterEach(() => { vi.unstubAllGlobals(); });

it('asks for an offer only when the maker asks, then enrolls the exact reviewed quote', async () => {
  const u = user(); plan(basic); await open();
  expect(sent()).toHaveLength(0);
  posts.push(reply(f.quote, 201));
  await u.click(button('See plan options'));
  expect(sent()[0]).toMatchObject({ path: root + '/quotes', body: { locale: 'en' } });
  const box = screen.getByRole<HTMLInputElement>('checkbox');
  expect(box.checked).toBe(false);
  await u.click(box);
  posts.push(reply(f.enrollment, 201));
  const paid = summaryOf(f.website); plan(paid, f.website);
  await u.click(button('Accept and continue to payment'));
  expect(sent()[1]).toMatchObject({ path: root + '/enrollments', body: { quoteId: f.quote.quote.quoteId, accepted: true, route: 'website' } });
  expect(screen.getByRole('status').textContent).toBe('Payment confirmed. Premium is active.');
  expect(screen.queryByRole('region', { name: 'Plan offer' })).toBeNull();
});

it('does not describe an unfinished first payment as success', async () => {
  const u = user(); plan(basic); await open();
  posts.push(reply(f.quote, 201));
  await u.click(button('See plan options'));
  await u.click(screen.getByRole('checkbox'));
  const first = f.enrollment.invoice;
  const pending = { ...f.enrollment, invoice: { ...first, status: 'pending', route: null, paidAt: null, collectedMinor: 0, websiteMinor: 0,
    currentRoute: 'website', shortfallMinor: null, collection: { ...first.collection!, status: 'pending', settlementId: null } },
  receipt: { ...f.enrollment.receipt, status: 'reconcile' } };
  S.Enrollment.parse(pending);
  posts.push(reply(pending, 201));
  await u.click(button('Accept and continue to payment'));
  expect(screen.getByRole('status').textContent).toBe('The payment is still being confirmed. Do not pay again.');
  expect(document.body.textContent).not.toContain('Premium is active');
});

it('tells the maker that a refused offer charged nothing and needs a new review', async () => {
  const u = user(); plan(basic); await open();
  posts.push(reply(f.quote, 201), refuse(409, 'refresh_subscription_quote'));
  await u.click(button('See plan options'));
  await u.click(screen.getByRole('checkbox'));
  await u.click(button('Accept and continue to payment'));
  expect(screen.getByRole('alert').textContent).toBe('The terms or your plan changed. Nothing was saved. Review the current details.');
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(button('See plan options').disabled).toBe(false);
});

it('recovers an enrollment after a lost reply and a reload without a second charge', async () => {
  const u = user(); plan(basic); const view = await open();
  posts.push(reply(f.quote, 201));
  await u.click(button('See plan options'));
  await u.click(screen.getByRole('checkbox'));
  await u.click(button('Accept and continue to payment'));
  expect(screen.getByRole('alert').textContent).toContain('The result is not confirmed.');
  expect(screen.queryByRole('button', { name: 'See plan options' })).toBeNull();
  const enroll = sent()[1];

  view.unmount(); signIn(); await open();
  expect(sent()).toHaveLength(2);
  expect(screen.getByRole('alert').textContent).toContain('$19.99');
  expect(screen.queryByRole('button', { name: 'Send the same request again' })).toBeNull();
  await u.click(button('Check my plan'));
  posts.push(reply(f.enrollment));
  await u.click(button('Send the same request again'));
  expect(sent()[2]).toEqual(enroll);
  expect(screen.queryByRole('alert')).toBeNull();
});

const change = (action: S.Choice['action']) => f.changes.find(c => c.view.preview.choice.action === action)!;

it.each([
  ['future', 'Pay monthly on the website', 'Each month you will be asked to pay on this website.', '/v1/plan/renewal-preference'],
  ['cancel', 'Stop renewal', 'Premium ends when you confirm.', root + '/cancellations'],
  ['revoke', 'Stop using earnings', 'Earnings will not be used for this or later renewals.', '/v1/plan/renewal-preference'],
] as const)('previews and separately confirms %s', async (action, choose, effect, path) => {
  const u = user(); plan(f.summary, f.grace); await open();
  const { view, confirmation } = change(action);
  posts.push(reply(view, 201));
  await u.click(button(choose));
  expect(sent()[0].path).toBe('/v1/plan/renewal-preference/preview');
  const review = screen.getByRole('region', { name: 'Review this change' });
  expect(review.textContent).toContain(effect);
  expect(within(review).getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
  expect(button('Confirm change').disabled).toBe(true);
  await u.click(within(review).getByRole('checkbox'));
  posts.push(reply(confirmation, 201));
  await u.dblClick(button('Confirm change'));
  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toMatchObject({ path, body: { action, previewId: view.preview.id, accepted: true, expectedVersion: 2 } });
  const receipt = screen.getByRole('region', { name: 'Change receipt' });
  expect(receipt.textContent).toContain(confirmation.receipt.consentId);
  expect(receipt.textContent).toMatch(/Feb 1, 2027/);
});

it('asks for earnings permission in its own words, separately from website payment', async () => {
  const u = user();
  const website: S.Summary = { ...summaryOf(f.website), renewal: { ...f.website.renewal!, route: 'website' } };
  plan(website, { ...f.website, ...website }); await open();
  const base = change('future').view;
  const i = website.invoice!;
  const choice = { agreementId: website.agreement!.agreementId, action: 'future', route: 'earnings' } as const;
  const view = { owner: f.owner, asOf: website.asOf, preview: { ...base.preview, choice, route: 'earnings', expectedVersion: website.version, grace: false,
    deadlineAt: null, validUntil: i.endsAt, transition: { ...base.preview.transition, coverageEndsAt: i.endsAt, coverageAfter: i.endsAt, activeInvoice: null,
      futureRoute: 'website', methodAfter: 'earnings', canStillSettle: 'none' } } };
  S.FundingPreview.parse(view);
  posts.push(reply(view, 201));
  await u.click(button('Use earnings monthly'));
  const box = screen.getByRole('checkbox');
  expect(box.parentElement!.textContent).toContain('I allow a deduction from my eligible earnings each month');
  expect(screen.getByRole('region', { name: 'Review this change' }).textContent).toContain('$19.99');
});

it('pays one exact invoice on the website after showing its amount and deadline', async () => {
  const u = user(); plan(paying, statement(paying), f.authorized); await open();
  await u.click(button('Review website payment'));
  const review = screen.getByRole('region', { name: 'Pay this invoice' });
  expect(review.textContent).toContain('$19.99');
  expect(review.textContent).toMatch(/Feb 4, 2027.*UTC-05:00/);
  expect(sent()).toHaveLength(0);
  posts.push(reply(f.payment, 201)); plan(summaryOf(f.website), f.website);
  await u.dblClick(screen.getByRole('button', { name: /^Pay .*19\.99/ }));
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatchObject({ path: pay, body: { expectedVersion: 2, consentId: f.authorized.invoice.websiteConsent!.consentId } });
  expect(screen.getByRole('status').textContent).toBe('Payment confirmed.');
});

it.each([
  ['pending', 'The payment is still being confirmed. Do not pay again.'],
  ['review', 'The payment is still being confirmed. Do not pay again.'],
  ['failed', 'The payment was not completed. No amount was collected.'],
] as const)('reports a %s payment truthfully', async (kind, text) => {
  const u = user(); plan(paying, statement(paying), f.authorized); await open();
  await u.click(button('Review website payment'));
  posts.push(reply(f[kind], 201));
  await u.click(screen.getByRole('button', { name: /^Pay .*19\.99/ }));
  expect(screen.getByText(text)).toBeTruthy();
});

it('reads the invoice before repeating a lost payment, and can still stop renewal', async () => {
  const u = user(); plan(paying, statement(paying), f.authorized); const view = await open();
  await u.click(button('Review website payment'));
  await u.click(screen.getByRole('button', { name: /^Pay .*19\.99/ }));
  const first = sent()[0];
  view.unmount(); signIn(); await open();
  expect(button('Stop renewal').disabled).toBe(true);
  calls.length = 0;
  await u.click(button('Check my plan'));
  expect(calls.map(call => call.path)).toEqual([`${root}/invoices/${f.authorized.invoice.invoiceId}`, root, root + '/statement']);
  expect(button('Stop renewal').disabled).toBe(false);
  posts.push(reply(f.payment));
  await u.click(button('Send the same request again'));
  expect(sent()[0]).toEqual(first);
  expect(screen.getByRole('status').textContent).toBe('Payment confirmed.');
});

it('does not let an outdated preview be confirmed', async () => {
  const u = user(); plan(f.summary, f.grace); await open();
  posts.push(reply(change('revoke').view, 201));
  await u.click(button('Stop using earnings'));
  await u.click(screen.getByRole('checkbox'));
  plan(paying, statement(paying), f.authorized);
  await u.click(button('Refresh'));
  expect(screen.getByText('Your plan changed. Close this review and choose again.')).toBeTruthy();
  expect(button('Confirm change').disabled).toBe(true);
});

it('offers no renewal, payment or earnings control for a grant', async () => {
  const { invoice, agreement } = f.grant.result;
  const at = new Date(Date.parse(invoice.startsAt) + 3_600_000).toISOString();
  const granted: S.Summary = { ...f.summary, asOf: at, invoice: { ...invoice, status: 'grant' }, agreement, renewal: null, actions: [], eligibleMinor: 0,
    nextCutoffAt: null, nextRunAt: null, period: { invoiceId: invoice.invoiceId, kind: 'grant', startsAt: invoice.startsAt, endsAt: invoice.endsAt } };
  plan(granted); await open();
  expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Refresh']);
});

it('shows only the choices the server lists', async () => {
  plan({ ...f.summary, actions: [], invoice: { ...f.summary.invoice!, actions: [] } }, { ...f.grace, actions: [], invoice: { ...f.grace.invoice!, actions: [] },
    invoices: [{ ...f.grace.invoice!, actions: [] }, f.grace.invoices[1]] });
  await open();
  expect(screen.queryByRole('button', { name: /Stop|Use|Pay/ })).toBeNull();
});

it.each([
  ['signed out', { person: null }], ['restoring', { restoring: true }], ['no maker', { ownedMaker: null }],
  ['another person', { ownedMaker: { id: makerId, personId: makerId, marketId } }], ['a replaced session', { isSessionCurrent: () => false }],
])('reads and shows nothing when %s', async (_, change) => {
  plan(f.summary, f.grace); signIn(change);
  const { container } = await open();
  expect(container.textContent).toBe('');
  expect(calls).toHaveLength(0);
});

it('drops one account’s plan, review and saved request when another signs in', async () => {
  const u = user(); plan(f.summary, f.grace); const view = await open();
  posts.push(reply(change('revoke').view, 201));
  await u.click(button('Stop using earnings'));
  const next = '00000000-0000-4000-8000-000000009999';
  signIn({ person: { personId: next, grants: [] }, ownedMaker: { id: makerId, personId: next, marketId } });
  await act(async () => { view.rerender(page()); });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(view.container.textContent).not.toContain('19.99');
  expect(screen.getByRole('alert').textContent).toBe('Your plan could not be read. Refresh to try again.');
});

it('explains when subscriptions are turned off', async () => {
  plan(basic); state.summary = { outcome: 'disabled' }; await open();
  expect(screen.getByRole('alert').textContent).toBe('Plans are turned off in this environment.');
});

it('works in Arabic without untranslated text', async () => {
  const u = user(); plan(f.summary, f.grace); const { container } = await open('ar');
  posts.push(reply(change('cancel').view, 201));
  await u.click(button('إيقاف التجديد'));
  expect(screen.getByRole('region', { name: 'مراجعة هذا التغيير' })).toBeTruthy();
  expect(container.textContent!.replace(/America\/New_York|UTC|US|[0-9a-f-]{36}/g, '')).not.toMatch(/[A-Za-z]{3,}/);
});

it('recovers a lost cancellation from its own record and never starts a payment meanwhile', async () => {
  const u = user(); plan(f.summary, f.grace); const view = await open();
  posts.push(reply(change('cancel').view, 201));
  await u.click(button('Stop renewal'));
  await u.click(screen.getByRole('checkbox'));
  await u.click(button('Confirm change'));
  const lost = sent()[1];
  view.unmount(); signIn(); await open();
  expect(screen.getByRole('alert').textContent).toContain('Stop renewal');
  expect(button('Pay monthly on the website').disabled).toBe(true);
  await u.click(button('Check my plan'));
  posts.push(reply(change('cancel').confirmation));
  await u.click(button('Send the same request again'));
  expect(sent()[2]).toEqual(lost);
  expect(screen.getByRole('region', { name: 'Change receipt' })).toBeTruthy();
});

it.each(['first due', 'after a declined payment'])('lets a maker who already chose the website confirm the invoice that is %s', async when => {
  const open_ = f.authorized.invoice;
  const c = open_.websiteConsent!;
  const declined: S.Collection = { attemptId: '00000000-0000-4000-8000-000000007777', invoiceId: open_.invoiceId, number: 1, route: 'website',
    consentId: c.consentId, consentVersion: c.version, status: 'failed', settlementId: null };
  // The monthly website choice asks for payment. It never authorizes one, so this invoice has no consent yet.
  const waiting = { ...open_, websiteConsent: null, actions: ['choose-invoice' as const], collection: when === 'first due' ? null : declined };
  plan({ ...paying, invoice: waiting, actions: ['future', 'invoice', 'revoke', 'cancel'] });
  const u = user(); await open();
  expect(screen.queryByRole('button', { name: 'Review website payment' })).toBeNull();
  await u.click(button('Pay this invoice on the website'));
  expect(sent()[0]).toMatchObject({ path: '/v1/plan/renewal-preference/preview', body: { action: 'invoice', invoiceId: open_.invoiceId, route: 'website' } });
});

it('does not ask twice once this invoice has an unused website confirmation', async () => {
  plan({ ...paying, invoice: { ...paying.invoice!, actions: ['choose-invoice', 'web-payment'] }, actions: ['future', 'invoice', 'revoke', 'cancel'] });
  await open();
  expect(button('Review website payment').disabled).toBe(false);
  expect(screen.queryByRole('button', { name: 'Pay this invoice on the website' })).toBeNull();
  expect(button('Use earnings for this invoice').disabled).toBe(false);
});
