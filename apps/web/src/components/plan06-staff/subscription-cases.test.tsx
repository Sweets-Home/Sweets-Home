import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createApiClient, subscriptionFixtures as f, Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { recoveryStore } from '../../lib/subscription-commands';
import { SubscriptionCases, type CaseSelection } from './subscription-cases';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));

const { marketId, makerId } = f.owner;
const finding = f.exceptions.items[0] as S.Finding;
const base = `/v1/ops/markets/${marketId}/makers/${makerId}/subscription`;
const reply = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
type Call = { method: string; path: string; search: string; key: string | null; body: Record<string, unknown> | null };
let calls: Call[];
let pages: (() => Response)[];
let detail: unknown;
let posts: (() => Response)[];
const sent = () => calls.filter(call => call.method === 'POST');
const fetchImpl = (async (url: string, init: RequestInit = {}) => {
  const { pathname: path, search } = new URL(String(url));
  const method = init.method ?? 'GET';
  calls.push({ method, path, search, key: new Headers(init.headers).get('idempotency-key'), body: init.body ? JSON.parse(String(init.body)) : null });
  if (method === 'POST') { const next = posts.shift(); if (!next) throw new TypeError('offline'); return next(); }
  if (path.endsWith('subscription-exceptions')) return (pages.length > 1 ? pages.shift()! : pages[0])();
  return reply(path.endsWith('/history') ? f.support : detail)();
}) as unknown as typeof fetch;

function signIn(target: { role: string; actorId: string }, change: Record<string, unknown> = {}, mode = 'real') {
  const current = () => true;
  api.value = { mode, restoring: false, marketId, isSessionCurrent: current, storage: { scope: 'test' },
    market: { id: marketId, name: 'Maryland', timezone: 'America/New_York', currency: 'USD', currencyExponent: 2 },
    person: { personId: target.actorId, grants: [{ role: target.role, marketId, expiresAt: null }] },
    client: createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token', fetchImpl, subscriptionRecovery: recoveryStore('test') }), ...change };
}
const finance: CaseSelection = { role: 'FIN', makerId };
const ui = (selection = finance, locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><SubscriptionCases selection={selection}/></LocaleProvider>;
async function open(selection?: CaseSelection, locale?: 'en' | 'ar') {
  const view = render(ui(selection, locale));
  await act(async () => {});
  return view;
}
const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });

beforeEach(() => {
  localStorage.clear(); calls = []; posts = []; pages = [reply(f.exceptions)]; detail = f.finance;
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: {
    request: async (_: string, __: unknown, work: (lock: object) => Promise<unknown>) => work({}) } }));
  signIn(f.financeTarget);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('lists one maker’s exceptions, then opens the full evidence for the chosen invoice', async () => {
  const user = userEvent.setup(); await open();
  const list = screen.getByRole('region', { name: 'Subscription exceptions' });
  expect(within(list).getByText('Duplicate payment')).toBeTruthy();
  expect(calls[0].search).toBe(`?marketId=${marketId}&makerId=${makerId}&limit=20`);
  await user.click(button('Open evidence'));
  expect(calls[1].path).toBe(`${base}/invoices/${finding.invoiceId}`);
  expect(screen.getByRole('region', { name: 'Subscription investigation' }).textContent).toContain('$19.99');
  expect(screen.queryByRole('button', { name: /refund|pay|settle|close case/i })).toBeNull();
});

it('records one investigation step only after a choice', async () => {
  const user = userEvent.setup(); await open();
  await user.click(button('Open evidence'));
  expect(button('Record step').disabled).toBe(true);
  await user.selectOptions(screen.getByRole('combobox', { name: 'Investigation step' }), 'confirming_duplicate');
  posts.push(reply(f.explained, 201));
  await user.dblClick(button('Record step'));
  expect(sent()).toHaveLength(1);
  expect(sent()[0]).toMatchObject({ path: base + '/investigations',
    body: { invoiceId: finding.invoiceId, evidenceId: finding.evidenceId, reason: finding.reason, expectedVersion: 1, explanation: 'confirming_duplicate' } });
  expect(screen.getByRole('status').textContent).toBe('Step recorded. The exception stays open until an approved remedy resolves it.');
});

it('tells Finance when someone else updated the exception first', async () => {
  const user = userEvent.setup(); await open();
  await user.click(button('Open evidence'));
  await user.selectOptions(screen.getByRole('combobox'), 'checking_consent');
  posts.push(reply({ error: { code: 'refresh_subscription_investigation', message: '' } }, 409));
  await user.click(button('Record step'));
  expect(screen.getByRole('alert').textContent).toBe('This exception changed first. Nothing was recorded. Check the current evidence.');
});

it('repeats a lost step only after reading the same invoice again, including after a reload', async () => {
  const user = userEvent.setup(); const view = await open();
  await user.click(button('Open evidence'));
  await user.selectOptions(screen.getByRole('combobox'), 'checking_consent');
  await user.click(button('Record step'));
  const first = sent()[0];
  view.unmount(); signIn(f.financeTarget); await open();
  expect(screen.getByRole('alert').textContent).toContain('Checking consent');
  await user.click(button('Check the evidence'));
  expect(calls.at(-1)!.path).toBe(`${base}/invoices/${finding.invoiceId}`);
  posts.push(reply(f.explained));
  await user.click(button('Send the same request again'));
  expect(sent()[1]).toEqual(first);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('pages forward with the server cursor', async () => {
  const user = userEvent.setup();
  const many = Array.from({ length: 20 }, (_, n) => ({ ...finding, evidenceId: `00000000-0000-4000-8000-0000000${String(10000 + n)}` }));
  const cursor = 'a'.repeat(64);
  pages = [reply({ ...f.exceptions, items: many, nextCursor: cursor }), reply(f.exceptions)];
  await open();
  await user.click(button('Next page'));
  expect(calls[1].search).toContain('cursor=' + cursor);
  expect(screen.getAllByRole('button', { name: 'Open evidence' })).toHaveLength(1);
  expect(button('First page')).toBeTruthy();
});

it('gives Support only the dated history', async () => {
  signIn(f.supportTarget); await open({ role: 'SUP', makerId });
  expect(calls.map(call => call.path)).toEqual([base + '/history']);
  expect(screen.getByRole('region', { name: 'Subscription history' })).toBeTruthy();
  expect(screen.queryByText(/\$|Duplicate/)).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
});

it.each<[string, { role: string; actorId: string }, CaseSelection, Record<string, unknown>?]>([
  ['Support asking for Finance data', f.supportTarget, finance], ['a signed-out person', f.financeTarget, finance, { person: null }],
  ['a replaced session', f.financeTarget, finance, { isSessionCurrent: () => false }], ['another market', f.financeTarget, finance, { marketId: makerId }],
  ['an expired grant', f.financeTarget, finance, { person: { personId: f.financeTarget.actorId, grants: [{ role: 'FIN', marketId, expiresAt: '2020-01-01T00:00:00Z' }] } }],
  ['a disabled backend', f.financeTarget, finance, { mode: 'disabled' }],
])('reads nothing for %s', async (_, target, selection, change) => {
  signIn(target, change); await open(selection);
  expect(calls).toHaveLength(0);
  expect(screen.getByRole('status').textContent).toBe('Subscription details unavailable.');
});

it('clears one maker’s evidence when another maker is selected', async () => {
  const user = userEvent.setup(); const view = await open();
  await user.click(button('Open evidence'));
  const other = '00000000-0000-4000-8000-000000009999';
  pages = [reply({ ...f.exceptions, owner: { ...f.financeTarget, makerId: other }, items: [] })];
  await act(async () => { view.rerender(ui({ role: 'FIN', makerId: other })); });
  expect(screen.queryByRole('region', { name: 'Subscription investigation' })).toBeNull();
  expect(screen.getByText('No open exceptions')).toBeTruthy();
});

it('works in Arabic', async () => {
  const user = userEvent.setup(); const { container } = await open(finance, 'ar');
  await user.click(button('فتح الأدلة'));
  expect(screen.getByRole('combobox', { name: 'خطوة التحقق' })).toBeTruthy();
  expect(container.textContent!.replace(/America\/New_York|GMT|UTC|USD|US|[0-9a-f-]{36}/g, '')).not.toMatch(/[A-Za-z]{3,}/);
});
