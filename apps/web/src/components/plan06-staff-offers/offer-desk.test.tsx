import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createApiClient, subscriptionFixtures as f, Subscriptions as S } from '@sah/contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { recoveryStore } from '../../lib/subscription-commands';
import { OfferDesk, type OfferSelection } from './OfferDesk';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));

const { marketId, makerId } = f.owner;
const item = f.ownerCatalog.items[0];
const otherMarket = '00000000-0000-4000-8000-000000009999';
const reply = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const refuse = (status: number, code: string) => reply({ error: { code, message: code }, code }, status);
type Call = { method: string; url: string; key: string | null; body: Record<string, unknown> | null };
let catalog: () => Response;
let posts: (() => Response)[];
let calls: Call[];
const sent = () => calls.filter(call => call.method === 'POST');
const reads = () => calls.filter(call => call.method === 'GET');

const fetchImpl = (async (url: string, init: RequestInit = {}) => {
  const method = init.method ?? 'GET';
  calls.push({ method, url: String(url), key: new Headers(init.headers).get('idempotency-key'), body: init.body ? JSON.parse(String(init.body)) : null });
  if (method === 'GET') return catalog();
  const next = posts.shift();
  if (!next) throw new TypeError('offline');
  return next();
}) as unknown as typeof fetch;

type Grant = { role: string; marketId: string | null; expiresAt: string | null };
function signIn(target: S.CatalogTarget, grant: Partial<Grant> = {}) {
  const current = () => true;
  api.value = {
    restoring: false, marketId, isSessionCurrent: current, storage: { scope: 'test' },
    market: { id: marketId, name: 'Maryland', timezone: 'America/New_York', currency: 'USD', currencyExponent: 2 },
    person: { personId: target.actorId, grants: [{ role: target.role, marketId: target.role === 'OWN' ? null : marketId, expiresAt: null, ...grant }] },
    client: createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token', fetchImpl, subscriptionRecovery: recoveryStore('test') }),
  };
}
const owner: OfferSelection = { role: 'OWN', marketId, makerId: null };
const admin: OfferSelection = { role: 'ADM', marketId, makerId: null };
const desk = (selection: OfferSelection, locale: 'en' | 'ar' = 'en') =>
  <LocaleProvider locale={locale}><OfferDesk selection={selection}/></LocaleProvider>;
async function open(selection: OfferSelection, locale: 'en' | 'ar' = 'en') {
  const view = render(desk(selection, locale));
  await act(async () => {});
  return view;
}
const button = (name: string | RegExp) => screen.getByRole<HTMLButtonElement>('button', { name });
const ownerOf = (items: S.Offer[]) => ({ ...f.ownerCatalog, items });

beforeEach(() => {
  localStorage.clear();
  calls = []; posts = []; catalog = reply(f.ownerCatalog);
  const held = new Set<string>();
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: {
    request: async (name: string, _: unknown, work: (lock: object | null) => Promise<unknown>) => {
      if (held.has(name)) return work(null);
      held.add(name);
      try { return await work({}); } finally { held.delete(name); }
    } } }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('shows the exact scope, stage, prices and local dates before any decision', async () => {
  signIn(f.approver);
  await open(owner);
  const offer = screen.getByRole('article', { name: 'Version 1' });
  for (const text of ['Waiting for approval', 'Maryland', '$19.99', '$29.99', 'Jan 1, 2027']) expect(screen.getByRole('region', { name: 'Subscription offers' }).textContent).toContain(text);
  expect(within(offer).getAllByText(/GMT-5/).length).toBeGreaterThan(0);
  expect(button('Review approval').disabled).toBe(false);
  expect(screen.queryByRole('button', { name: /Publish|Retire/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'New offer' })).toBeNull();
  expect(new URL(reads()[0].url).search).toBe(`?role=OWN&marketId=${marketId}&makerId=null`);
});

it('approves only after the impact is shown and a reason is given', async () => {
  const user = userEvent.setup();
  signIn(f.approver);
  await open(owner);
  await user.click(button('Review approval'));
  const panel = screen.getByRole('region', { name: 'Review approval' });
  expect(document.activeElement).toBe(within(panel).getByRole('heading', { name: 'Review approval' }));
  expect(panel.textContent).toContain('All makers in Maryland');
  expect(panel.textContent).toContain('Approval alone does not show this offer to makers.');
  expect(button('Approve').disabled).toBe(true);
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), '   ');
  expect(button('Approve').disabled).toBe(true);
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Dates checked');
  posts.push(reply(f.approval));
  catalog = reply(ownerOf([{ ...item, stage: 'approved', approvedBy: f.approver.actorId, actions: ['publish'] }]));
  await user.click(button('Approve'));
  expect(sent()).toHaveLength(1);
  expect(sent()[0].body).toMatchObject({ action: 'approve', reason: 'Dates checked', expectedVersion: 1, marketId, makerId: null });
  expect(screen.getByRole('status').textContent).toBe('Offer approved.');
  expect(button('Review publication')).toBeTruthy();
});

it('rejects with a reason and leaves no action behind', async () => {
  const user = userEvent.setup();
  signIn(f.approver);
  await open(owner);
  await user.click(button('Reject offer'));
  await user.type(screen.getByRole('textbox', { name: 'Reason for rejection (required)' }), 'Correct the dates');
  posts.push(reply(f.rejection)); catalog = reply(f.rejectedCatalog);
  await user.click(within(screen.getByRole('region', { name: 'Reject offer' })).getByRole('button', { name: 'Reject offer' }));
  expect(sent()[0].body).toMatchObject({ action: 'reject', reason: 'Correct the dates' });
  expect(screen.getByRole('status').textContent).toBe('Offer rejected');
  expect(screen.getByText('Rejected')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /approval|Reject/ })).toBeNull();
});

it('offers no decision on your own draft and says another Owner must decide', async () => {
  signIn({ ...f.approver, actorId: item.authorId });
  catalog = reply({ owner: { ...f.approver, actorId: item.authorId }, asOf: f.ownerCatalog.asOf, items: [{ ...item, actions: [] }] });
  await open(owner);
  expect(screen.getByText('You wrote this version. A different Owner must decide.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /approval|Reject/ })).toBeNull();
});

it('blocks a decision when the offer changed after the review opened', async () => {
  const user = userEvent.setup();
  signIn(f.approver);
  await open(owner);
  await user.click(button('Review approval'));
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Looks right');
  catalog = reply(f.rejectedCatalog);
  await user.click(button('Refresh'));
  expect(screen.getByText('This offer changed. Close this review and check the current version.')).toBeTruthy();
  expect(button('Approve').disabled).toBe(true);
  expect(sent()).toHaveLength(0);
});

it('keeps the same decision after a lost reply and repeats it only after a fresh read', async () => {
  const user = userEvent.setup();
  signIn(f.approver);
  const view = await open(owner);
  await user.click(button('Review approval'));
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Dates checked');
  await user.dblClick(button('Approve'));
  expect(sent()).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toContain('The result is not confirmed.');
  expect(button('Review approval').disabled).toBe(true);

  view.unmount();
  signIn(f.approver);
  await open(owner);
  expect(screen.getByRole('alert').textContent).toContain('Dates checked');
  expect(screen.queryByRole('button', { name: 'Send the same request again' })).toBeNull();
  await user.click(button('Check the saved result'));
  posts.push(reply(f.approval));
  await user.click(button('Send the same request again'));
  expect(sent()).toHaveLength(2);
  expect(sent()[1]).toEqual(sent()[0]);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('Offer approved.');
});

async function fillPaid(user: ReturnType<typeof userEvent.setup>) {
  await user.click(button('New offer'));
  for (const [label, value] of [['Offer opens', '2027-01-01T00:00'], ['Offer closes', '2027-02-01T00:00'],
    ['Makers qualify from', '2027-01-01T00:00'], ['Makers qualify until', '2027-02-01T00:00']]) {
    await user.type(screen.getByLabelText(label), value);
  }
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Maryland sandbox');
  await user.click(button('Preview impact'));
}

it('previews a paid draft, then saves exactly the previewed terms in market time', async () => {
  const user = userEvent.setup();
  signIn(f.admin); catalog = reply(f.catalog);
  await open(admin);
  await fillPaid(user);
  const preview = screen.getByRole('region', { name: 'Draft preview' });
  expect(preview.textContent).toContain('Saving a draft changes nothing for makers.');
  expect(preview.textContent).toContain('$19.99');
  expect(sent()).toHaveLength(0);
  posts.push(() => reply({ owner: f.admin, receipt: { ...f.draftReceipt.receipt, offerRef: sent()[0].body!.offerRef } }, 201)());
  await user.click(button('Save draft'));
  expect(sent()[0].body).toMatchObject({ action: 'draft', expectedVersion: 0, marketId, makerId: null, terms: f.draft.terms });
  expect(screen.getByRole('status').textContent).toBe('Draft saved. A different Owner must approve it.');
  expect(screen.queryByRole('region', { name: 'Draft preview' })).toBeNull();
});

it('keeps every draft field after a refused save and cannot save twice', async () => {
  const user = userEvent.setup();
  signIn(f.admin); catalog = reply(f.catalog);
  await open(admin);
  await fillPaid(user);
  posts.push(refuse(409, 'offer_version_changed'));
  await user.dblClick(button('Save draft'));
  expect(sent()).toHaveLength(1);
  expect(screen.getByRole('alert').textContent).toBe('The offer changed before this was saved. Nothing was saved. Check the current version.');
  await user.click(button('Edit draft'));
  expect(screen.getByLabelText<HTMLInputElement>('Offer closes').value).toBe('2027-02-01T00:00');
  expect(screen.getByRole<HTMLTextAreaElement>('textbox', { name: /Reason/ }).value).toBe('Maryland sandbox');
});

it('explains unusable dates without sending them', async () => {
  const user = userEvent.setup();
  signIn(f.admin); catalog = reply(f.catalog);
  await open(admin);
  await user.click(button('New offer'));
  for (const label of ['Offer opens', 'Offer closes', 'Makers qualify from', 'Makers qualify until']) {
    await user.type(screen.getByLabelText(label), label === 'Offer opens' ? '2027-03-14T02:30' : '2027-04-01T00:00');
  }
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'x');
  await user.click(button('Preview impact'));
  expect(screen.getByRole('alert').textContent).toContain('does not exist in market time');
  await user.clear(screen.getByLabelText('Offer opens'));
  await user.type(screen.getByLabelText('Offer opens'), '2027-05-01T00:00');
  await user.click(button('Preview impact'));
  expect(screen.getByRole('alert').textContent).toContain('The offer must open before it closes');
  expect(screen.queryByRole('region', { name: 'Draft preview' })).toBeNull();
});

it('drafts a dated grant for one maker and computes its end from whole months', async () => {
  const user = userEvent.setup();
  const target = { ...f.admin, makerId };
  signIn(f.admin); catalog = reply({ owner: target, asOf: f.catalog.asOf, items: [] });
  await open({ ...admin, makerId });
  await user.click(button('New offer'));
  await user.click(screen.getByRole('radio', { name: 'Free grant' }));
  for (const [label, value] of [['Offer opens', '2027-01-01T00:00'], ['Offer closes', '2027-02-01T00:00'],
    ['Makers qualify from', '2027-01-01T00:00'], ['Makers qualify until', '2027-02-01T00:00'], ['Grant starts', '2027-02-01T00:00']]) {
    await user.type(screen.getByLabelText(label), value);
  }
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Maryland sandbox');
  await user.click(button('Preview impact'));
  const preview = screen.getByRole('region', { name: 'Draft preview' });
  expect(preview.textContent).toContain('This grant ends without a charge.');
  expect(preview.textContent).toContain(makerId);
  await user.click(button('Save draft'));
  expect(sent()[0].body).toMatchObject({ makerId, terms: f.grantDraft.terms });
});

it('has no grant choice outside one maker', async () => {
  const user = userEvent.setup();
  signIn(f.admin); catalog = reply(f.catalog);
  await open(admin);
  await user.click(button('New offer'));
  expect(screen.queryByRole('radio', { name: 'Free grant' })).toBeNull();
});

it('compares a correction with the version it replaces', async () => {
  const user = userEvent.setup();
  signIn(f.admin);
  const rejected = { ...f.rejectedCatalog.items[0] };
  catalog = reply({ owner: f.admin, asOf: f.catalog.asOf, items: [rejected] });
  await open(admin);
  await user.click(button('Correct this offer'));
  await user.clear(screen.getByLabelText('Offer closes'));
  await user.type(screen.getByLabelText('Offer closes'), '2027-01-20T00:00');
  await user.type(screen.getByRole('textbox', { name: /Reason/ }), 'Shorter window');
  await user.click(button('Preview impact'));
  const row = within(screen.getByRole('region', { name: 'Draft preview' })).getByRole('row', { name: /Offer closes/ });
  expect(row.textContent).toMatch(/Feb 1, 2027.*Jan 20, 2027/);
  catalog = reply({ owner: f.admin, asOf: f.catalog.asOf, items: [rejected, { ...item, offerId: otherMarket, version: 2, actions: [] }] });
  await user.click(button('Refresh'));
  expect(button('Save draft').disabled).toBe(true);
  expect(screen.getByText('This offer changed. Close this review and check the current version.')).toBeTruthy();
});

it('does not correct a live offer before it is retired', async () => {
  signIn(f.admin);
  vi.useFakeTimers({ now: Date.parse('2027-01-10T00:00:00.000Z'), toFake: ['Date'] });
  catalog = reply({ owner: f.admin, asOf: f.catalog.asOf, items: [{ ...item, stage: 'published', approvedBy: f.approver.actorId, actions: [] }] });
  await open(admin);
  expect(screen.getByText('Live')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Correct this offer' })).toBeNull();
  expect(screen.getByText('An Owner must retire this offer before it can be corrected.')).toBeTruthy();
});

it.each([
  ['publish', 'Review publication', 'Publish', 'Makers who already accepted keep their terms.', 'approved'],
  ['retire', 'Review retirement', 'Retire', 'Makers can no longer accept it.', 'published'],
] as const)('states the effect of %s before it is sent', async (action, review, confirm, effect, stage) => {
  const user = userEvent.setup();
  signIn(f.approver);
  catalog = reply(ownerOf([{ ...item, stage, approvedBy: f.approver.actorId, actions: [action] }]));
  await open(owner);
  await user.click(button(review));
  expect(screen.getByRole('region', { name: review }).textContent).toContain(effect);
  expect(button(confirm).disabled).toBe(true);
});

it.each<[string, OfferSelection, S.CatalogTarget, Partial<Grant>, Record<string, unknown>?]>([
  ['an Owner limited to one market', owner, f.approver, { marketId }],
  ['an administrator of another market', admin, f.admin, { marketId: otherMarket }],
  ['a market outside this session', { ...admin, marketId: otherMarket }, f.admin, { marketId: null }],
  ['defaults without all-market access', { role: 'ADM', marketId: null, makerId: null }, f.admin, {}],
  ['a maker without a market', { role: 'ADM', marketId: null, makerId }, f.admin, { marketId: null }],
  ['an expired grant', admin, f.admin, { expiresAt: '2020-01-01T00:00:00.000Z' }],
  ['a role the person does not hold', owner, f.admin, {}],
  ['a signed-out person', owner, f.approver, {}, { person: null }],
  ['a replaced session', owner, f.approver, {}, { isSessionCurrent: () => false }],
])('reads nothing for %s', async (_, selection, target, grant, change) => {
  signIn(target, grant);
  Object.assign(api.value, change);
  await open(selection);
  expect(screen.getByRole('status').textContent).toBe('Subscription offers are not available for this account.');
  expect(calls).toHaveLength(0);
});

it('hides offers when the grant expires while the page is idle', async () => {
  vi.useFakeTimers({ now: Date.parse('2027-01-02T00:00:00.000Z') });
  signIn(f.approver, { expiresAt: '2027-01-02T00:00:10.000Z' });
  render(desk(owner));
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(screen.getByRole('article', { name: 'Version 1' })).toBeTruthy();
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
  expect(screen.queryByRole('article')).toBeNull();
});

it('shows no offer from a response for a different market', async () => {
  signIn(f.approver);
  catalog = reply({ ...f.ownerCatalog, owner: { ...f.approver, marketId: otherMarket }, items: [{ ...item, marketId: otherMarket }] });
  await open(owner);
  expect(screen.queryByRole('article')).toBeNull();
  expect(screen.getByRole('alert').textContent).toBe('Offers could not be read. Refresh to try again.');
});

it('explains that the service is not enabled', async () => {
  signIn(f.approver); catalog = reply({ outcome: 'disabled' });
  await open(owner);
  expect(screen.getByRole('alert').textContent).toBe('Subscription offers are turned off in this environment.');
});

it('works in Arabic without untranslated text', async () => {
  const user = userEvent.setup();
  signIn(f.approver);
  const { container } = await open(owner, 'ar');
  await user.click(button('مراجعة الموافقة'));
  expect(container.firstElementChild!.getAttribute('dir')).toBe('rtl');
  expect(container.textContent).toContain('19.99');
  expect(container.textContent!.replace(/Maryland|GMT[-+\d]*|US|[0-9a-f-]{36}/g, '')).not.toMatch(/[A-Za-z]{3,}/);
});
