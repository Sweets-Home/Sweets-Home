import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ApiError, fixtureEconomics, fixtureMakerTrust, fixtureReferral, fixtureReviews, fixtureTierPolicy, fixtureTrustDiscovery } from '@sah/contracts';
import { LocaleProvider } from '../../lib/locale';
import { AccountEntry, ReferralLanding, Share, makeQR } from './Share';
import { MakerTrustPanel, Storefront } from './Trust';
import { PublicReviewList, ReviewEditor } from './Reviews';
import { MakerEconomicsPanel } from './Economics';
import { StaffDesk } from './Policy';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown>, replace: vi.fn() }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: api.replace }) }));
const f = fixtureEconomics(), p = fixtureTierPolicy(), r = fixtureReviews(), referral = fixtureReferral();
const id = (suffix: number) => '00000000-0000-4000-8000-' + String(suffix).padStart(12, '0');
const market = fixtureTrustDiscovery().legacy.market;
const person = (role = '', expiresAt: string | null = null, area: string | null = market.id) => ({
  personId: id(21), grants: role ? [{ role, marketId: area, expiresAt }] : [],
});
const discovery = async () => fixtureTrustDiscovery().fresh;
function session(client: object, user: object | null = person(), makerId?: string) {
  api.value = { mode: 'real', market, marketId: market.id, restoring: false, client: { getTrustDiscovery: discovery, ...client },
    person: user, ownedMaker: makerId && { id: makerId, marketId: market.id, personId: (user as any).personId },
    storage: { scope: 'pilot', sessionKey: 'pilot:session' }, isSessionCurrent: () => true };
}
const view = (ui: React.ReactNode, locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}>{ui}</LocaleProvider>;
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const enter = (name: string | RegExp, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });
beforeEach(() => { sessionStorage.clear(); vi.clearAllMocks(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });
const owner = { ...person(), personId: id(11) };

it('keeps zero, no sample and exact recommendation distinct across maker changes', async () => {
  const metrics = fixtureMakerTrust().owner;
  session({ getMakerTrust: async () => metrics.recommended }, owner, id(501));
  const page = render(view(<MakerTrustPanel/>));
  await screen.findByText('Recommended');
  expect(screen.getByText('95%')).toBeTruthy();
  session({ getMakerTrust: async () => metrics.empty }, { ...owner, personId: id(12) }, id(502));
  page.rerender(view(<MakerTrustPanel/>));
  expect(screen.queryByText('95%')).toBeNull();
  await screen.findByText('Insufficient history');
  expect(screen.queryByText('0%')).toBeNull();
  session({ getMakerTrust: async () => metrics.low }, owner, id(501));
  page.rerender(view(<MakerTrustPanel/>));
  await screen.findByText('0%');
});

it('offers the public store and keeps comments as text in Arabic', async () => {
  const data = structuredClone(r.publicView.published);
  data.reviews[0].taste = '<img src=x onerror=alert(1)>';
  session({ getMakerReviews: async () => data }, null);
  const page = render(view(<PublicReviewList makerId={r.makerId}/>, 'ar'));
  await screen.findByText(data.reviews[0].taste!);
  expect(page.container.querySelector('img')).toBeNull();
  expect(page.container.querySelector('[dir=rtl]')).toBeTruthy();
  page.unmount();
  render(view(<Storefront/>));
  await screen.findByText('Recommended');
  expect(screen.getByText('Ghorayeba box')).toBeTruthy();
});

it('renders a locally generated QR only on demand and never sends the link elsewhere', async () => {
  const { list } = referral;
  const url = location.origin + '/en/r/' + referral.token;
  session({ listReferralLinks: async () => ({ links: [{ ...list.links[0], shareUrl: url }] }) }, owner, id(501));
  const page = render(view(<Share/>));
  const trigger = await screen.findByRole('button', { name: 'Show QR code' });
  expect(page.container.querySelector('img,svg')).toBeNull();
  fireEvent.click(trigger);
  expect(screen.getByRole('img', { name: /store QR code/i }).tagName.toLowerCase()).toBe('svg');
  expect(page.container.textContent?.includes(referral.token)).toBe(false);
  const matrix = makeQR(url);
  expect(matrix?.length).toBe(41);
  expect(matrix?.[0].slice(0, 7).every(Boolean)).toBe(true);
  expect(makeQR('a'.repeat(135))).toBeNull();
});

it.each([true, false])('uses a referral only for the guest account flow, signup=%s', async (signup) => {
  const exchange = vi.fn(async () => referral.resolved);
  const auth = vi.fn(async () => ({ personId: id(21), token: 'synthetic', displayName: 'Synthetic' }));
  const adopted = vi.fn();
  session({ resolveReferral: exchange, accountSignup: auth, accountLogin: auth }, null);
  const landing = render(view(<ReferralLanding token={referral.token}/>));
  await waitFor(() => expect(api.replace).toHaveBeenCalled());
  expect(JSON.stringify(sessionStorage).includes(referral.token)).toBe(false);
  expect(exchange).toHaveBeenCalledTimes(1);
  landing.unmount();
  render(view(<AccountEntry store={referral.resolved.makerId} navigate={adopted}/>));
  await screen.findByText('Maker A Sweets (sandbox)');
  if (signup) { click('Create account'); enter('Display name', 'Synthetic'); }
  enter('Email', 'synthetic@example.test');
  enter('Password', 'synthetic-only');
  click(signup ? 'Create my account' : 'Sign in');
  await waitFor(() => expect(adopted).toHaveBeenCalledTimes(1));
  expect(auth).toHaveBeenCalledWith(expect.objectContaining({ referralContextId: referral.resolved.contextId }));
  expect(JSON.stringify(sessionStorage).includes(referral.resolved.contextId)).toBe(false);
  expect(JSON.parse(sessionStorage.getItem('pilot:session')!)).toEqual({ personId: id(21), token: 'synthetic' });
});

it('checks a lost receipt before another command and restores it after 401', async () => {
  const resume = vi.fn(async () => { throw new ApiError(401, 'unauthenticated'); });
  const recover = vi.fn(async () => ({ state: 'confirmed', review: r.buyer.recovered }));
  session({ resumeReview: resume, recoverReview: recover });
  const element = <ReviewEditor orderId={r.orderId} original={null}/>;
  const page = render(view(element));
  fireEvent.click(screen.getByRole('radio', { name: '5 stars' }));
  enter('Packaging', 'Box intact');
  click('Submit review');
  await screen.findByRole('button', { name: 'Check review status' });
  expect(screen.queryByRole('button', { name: 'Submit review' })).toBeNull();
  expect(JSON.stringify(sessionStorage).includes('Box intact')).toBe(false);
  page.unmount();
  render(view(element));
  click('Check review status');
  await screen.findByText('Box intact');
  expect(resume).toHaveBeenCalledTimes(1);
  expect(recover).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('status')).toBeTruthy();
});

it('converges on one current review when a second tab finds it posted', async () => {
  let existing = false;
  let writes = 0;
  const resume = vi.fn(async () => {
    if (!existing) { existing = true; writes++; }
    return { state: 'confirmed', review: r.buyer.recovered };
  });
  session({ resumeReview: resume });
  const first = render(view(<ReviewEditor orderId={r.orderId} original={null}/>));
  const second = render(view(<ReviewEditor orderId={r.orderId} original={null}/>));
  for (const tab of [first, second]) {
    const controls = within(tab.container);
    fireEvent.click(controls.getByRole('radio', { name: '5 stars' }));
    fireEvent.click(controls.getByRole('button', { name: 'Submit review' }));
  }
  await waitFor(() => expect(screen.getAllByText('Box intact')).toHaveLength(2));
  expect(writes).toBe(1);
});

it('binds weekly amounts to the owner and distinguishes a pending negative adjustment', async () => {
  const row = f.closed.orders[0];
  const debit = { ...row.corrections[0], makerDeltaMinor: -400, state: 'planned' };
  const load = vi.fn(async () => ({ ...f.closed, orders: [{ ...row, postedAdjustmentMinor: 0, corrections: [debit] }] }));
  session({ getMakerEconomics: load, getMakerTierPolicy: async () => p.maker }, owner, id(501));
  const page = render(view(<MakerEconomicsPanel/>));
  await screen.findByText('Highest tier reached');
  expect(load).toHaveBeenCalledWith(expect.any(String), expect.objectContaining(f.scope));
  expect(page.container.textContent).toContain('Pending debit');
  expect(page.container.textContent).not.toContain('synthetic-capture');
});

it('hides denied topics and retires scoped controls at expiry', async () => {
  session({}, person('SUP'));
  const page = render(view(<StaffDesk/>));
  expect(page.container.textContent).toBe('');
  session({}, person('FIN', null, id(222)));
  page.rerender(view(<StaffDesk/>));
  expect(page.container.textContent).toBe('');
  vi.useFakeTimers();
  session({}, person('OPS', new Date(Date.now() + 1000).toISOString()));
  page.rerender(view(<StaffDesk/>));
  expect(screen.getByText('Review history')).toBeTruthy();
  expect(screen.queryByText('Change thresholds')).toBeNull();
  act(() => vi.advanceTimersByTime(1001));
  expect(screen.queryByText('Review history')).toBeNull();
});

it('requires preview and explicit confirmation and reloads after a stale policy', async () => {
  const user = person('ADM');
  const history = vi.fn(async () => p.history);
  const publish = vi.fn(async () => { throw new ApiError(409, 'tier_policy_changed'); });
  session({ listTierPolicies: history, publishTierPolicy: publish, me: async () => user }, user);
  render(view(<StaffDesk/>));
  await screen.findByText('Change thresholds');
  await waitFor(() => expect(history).toHaveBeenCalledWith(p.scope));
  enter('First threshold', '4'); enter('Second threshold', '6'); enter('Reason', 'Next pilot week');
  click('Preview change');
  const confirm = await screen.findByRole('button', { name: 'Publish change' });
  expect(confirm.hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: /I confirm/ }));
  fireEvent.click(confirm);
  await waitFor(() => expect(publish).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(history).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Publish change')).toBeNull();
  expect(screen.getByRole('alert')).toBe(document.activeElement);
});


it('ignores a late login after a different account took over', async () => {
  let finish!: (result: unknown) => void;
  const response = new Promise(resolve => { finish = resolve; });
  const navigate = vi.fn();
  const auth = vi.fn(() => response);
  session({ accountLogin: auth, personas: async () => ({ personas: [] }) }, null);
  const page = render(view(<AccountEntry navigate={navigate}/>));
  enter('Email', 'synthetic@example.test'); enter('Password', 'synthetic-only'); click('Sign in');
  await waitFor(() => expect(auth).toHaveBeenCalled());
  session({ personas: async () => ({ personas: [] }) }, person());
  page.rerender(view(<AccountEntry navigate={navigate}/>));
  await act(async () => { finish({ personId: id(22), token: 'synthetic' }); await response; });
  expect(navigate).not.toHaveBeenCalled();
  expect(sessionStorage.getItem('pilot:session')).toBeNull();
});

it('unlocks a draft after an explicit validation rejection and saves corrected text', async () => {
  const resume = vi.fn().mockRejectedValueOnce(new ApiError(422, 'invalid_request'))
    .mockResolvedValueOnce({ state: 'confirmed', review: r.buyer.recovered });
  session({ resumeReview: resume });
  render(view(<ReviewEditor orderId={id(934)} original={null}/>));
  fireEvent.click(screen.getByRole('radio', { name: '5 stars' }));
  enter('Packaging', 'Synthetic pickup wording'); click('Submit review');
  await screen.findByRole('alert');
  expect((screen.getByLabelText('Packaging') as HTMLTextAreaElement).value).toBe('Synthetic pickup wording');
  enter('Packaging', 'Box intact'); click('Submit review');
  await screen.findByText('Box intact');
  expect(resume).toHaveBeenCalledTimes(2);
  expect(resume.mock.calls[0][0].idempotencyKey).not.toBe(resume.mock.calls[1][0].idempotencyKey);
});

it('protects written moderation evidence and refreshes after a missing receipt', async () => {
  const ops = person('OPS');
  const history = vi.fn(async () => r.sandbox.history);
  const moderate = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
  session({ getReviewHistory: history, moderateReview: moderate, me: async () => ops }, ops);
  const page = render(view(<StaffDesk/>));
  enter('Review ID', r.sandbox.history.reviewId); click('Check review status');
  await screen.findByText(r.sandbox.hide.body.note);
  enter('Decision', 'reinstate'); enter('Written explanation', 'No violation found');
  click('Save decision');
  await screen.findByRole('alert');
  expect(moderate).toHaveBeenCalledWith(r.sandbox.history.reviewId, {
    action: 'reinstate', expectedVersion: 3, reasonCode: 'cleared', note: 'No violation found',
  }, expect.objectContaining({ idempotencyKey: expect.any(String) }));
  expect(screen.queryByText('Save decision')).toBeNull();
  click('Check review status');
  await screen.findByText(r.sandbox.hide.body.note);
  expect(history).toHaveBeenCalledTimes(2);
  session({}, person('FIN')); page.rerender(view(<StaffDesk/>));
  expect(screen.queryByText(r.sandbox.hide.body.note)).toBeNull();
  expect(screen.queryByText('Review history')).toBeNull();
});

it('allows a Finance recheck only on the latest open discrepancy with a reason', async () => {
  const fin = person('FIN');
  const item = { issue: 'unreconciled_totals', reference: f.finance.orderId, actorId: null, evidenceRef: null,
    status: 'open', reason: 'Verify', recordedAt: f.closed.asOf };
  const reviews = [{ ...item, version: 1, id: f.replay.reviewId, action: 'investigate' }];
  const trace = vi.fn(async () => ({ ...f.finance, reviews, requiresReview: true }));
  const recheck = vi.fn(async () => {
    reviews.push({ ...item, version: 2, id: f.replay.response.reviewId, action: 'recheck_requested' });
    return f.replay.response;
  });
  session({ getEconomicsTrace: trace, recheckEconomics: recheck, me: async () => fin }, fin);
  render(view(<StaffDesk/>));
  enter('Order ID', f.finance.orderId); click('Check order status');
  await screen.findByText('Recheck');
  enter('Reason', f.replay.body.reason); click('Recheck');
  await screen.findByText('Recheck requested');
  expect(recheck).toHaveBeenCalledWith(f.replay.reviewId, f.replay.body, expect.objectContaining({ idempotencyKey: expect.any(String) }));
  expect(trace).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: 'Recheck' })).toBeNull();
});

it('never renders foreign-market Finance evidence', async () => {
  session({ getEconomicsTrace: async () => ({...f.finance, marketId: id(222)}) }, person('FIN'));
  const page = render(view(<StaffDesk/>));
  enter('Order ID', f.finance.orderId); click('Check order status');
  await screen.findByRole('alert');
  expect(page.container.textContent).not.toContain('synthetic-capture');
});

it('does not dispatch after the server revokes a scoped administrator grant', async () => {
  const publish = vi.fn();
  session({ listTierPolicies: async () => p.history, publishTierPolicy: publish,
    me: async () => person('ADM', null, id(222)) }, person('ADM'));
  render(view(<StaffDesk/>));
  await screen.findByLabelText('First threshold');
  expect(screen.queryByText('Load scope')).toBeNull();
  enter('First threshold', '٤'); enter('Second threshold', '٦'); enter('Reason', 'تغيير تجريبي');
  click('Preview change');
  await screen.findByText('Publish change');
  fireEvent.click(screen.getByRole('checkbox', { name: /I confirm/ })); click('Publish change');
  await screen.findByRole('alert');
  expect(publish).not.toHaveBeenCalled();
});

it.each(['en','ar'] as const)('shows complete market-local dates for weeks and notices in %s', async locale => {
  session({ getMakerEconomics: async () => f.closed, getMakerTierPolicy: async () => p.maker }, owner, id(501));
  const page = render(view(<MakerEconomicsPanel/>, locale));
  await screen.findByText(locale === 'en' ? 'Highest tier reached' : 'وصلت إلى أعلى شريحة');
  for (const iso of [f.closed.startsAt, f.closed.endsAt, p.notice.effectiveAt]) {
    const expected = new Intl.DateTimeFormat(locale, { year: 'numeric', month: 'short', day: 'numeric',
      timeZone: f.closed.timezone }).format(new Date(iso));
    expect(page.container.textContent).toContain(expected);
  }
});

it('discards a confirmed preview when a platform administrator changes the selected scope', async () => {
  const admin = person('ADM', null, null);
  const history = vi.fn(async (scope: typeof p.scope) => ({...p.history, ...scope}));
  const publish = vi.fn();
  session({ listTierPolicies: history, publishTierPolicy: publish, me: async () => admin }, admin);
  render(view(<StaffDesk/>));
  await screen.findByLabelText('First threshold');
  enter('Reason', 'Future scope change'); enter('Second threshold', '8'); click('Preview change');
  await screen.findByText('Publish change');
  fireEvent.click(screen.getByRole('checkbox', { name: /I confirm/ }));
  enter('Scope', 'global');
  expect(screen.queryByRole('button', { name: 'Publish change' })).toBeNull();
  click('Load scope');
  await waitFor(() => expect(history).toHaveBeenLastCalledWith({ scope: 'global', scopeId: 'global' }));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(publish).not.toHaveBeenCalled();
});

it('limits the policy-only view to its topic and gives administrators a route from discovery', async () => {
  session({ listTierPolicies: async () => p.history }, person('ADM'));
  const page = render(view(<><Storefront/><StaffDesk><p>Other staff tools</p></StaffDesk></>));
  await screen.findByText('Recommended');
  expect(page.container.textContent).not.toContain('Other staff tools');
  expect(screen.getByRole('link', { name: 'Change thresholds' }).getAttribute('href')).toBe('/en/ops');
});

it('resolves a lost report receipt by resuming the exact original command', async () => {
  const report = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error')).mockResolvedValueOnce(r.report.response.body);
  session({ getMakerReviews: async () => r.publicView.published, reportReview: report });
  render(view(<PublicReviewList makerId={r.makerId}/>));
  const form = (await screen.findAllByText('Report this review'))[0].closest('details')!;
  form.open = true;
  const controls = within(form);
  fireEvent.change(controls.getByLabelText('Reason'), { target: { value: 'privacy' } });
  fireEvent.click(controls.getByRole('button', {name: 'Send report'}));
  await screen.findByRole('alert');
  click('Resume original report');
  await screen.findByText(/Report received/);
  expect(report.mock.calls[1]).toEqual(report.mock.calls[0]);
});

it('finishes the first guest exchange before a second link can claim the same signup', async () => {
  let finish!: (result: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const later = { ...referral.resolved, makerId: id(502) };
  const resolve = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce(later);
  session({ resolveReferral: resolve }, null);
  const page = render(view(<ReferralLanding token={referral.token}/>));
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  page.rerender(view(<ReferralLanding token={'c'.repeat(43)}/>));
  await act(async () => { await Promise.resolve(); });
  const overlapping = resolve.mock.calls.length;
  await act(async () => { finish(referral.resolved); await pending; });
  expect(overlapping).toBe(1);
  await waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
  expect(resolve.mock.calls[1][0].contextId).toBe(referral.resolved.contextId);
  expect(api.replace.mock.calls).toEqual([['/en?store=' + id(502)]]);
});

it('offers login recovery after an uncertain signup response without repeating registration', async () => {
  const signup = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
  session({ accountSignup: signup, personas: async () => ({personas: []}) }, null);
  render(view(<AccountEntry/>));
  click('Create account'); enter('Display name', 'Synthetic');
  enter('Email', 'synthetic@example.test'); enter('Password', 'synthetic-only');
  click('Create my account');
  await screen.findByRole('alert');
  expect(screen.queryByText('Create my account')).toBeNull();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  expect(signup).toHaveBeenCalledTimes(1);
});

it.each([undefined, 1])('keeps the requested economics version across cursor pages, version=%s', async version => {
  const load = vi.fn(async (_week: string, options: { version?: number; cursor?: string }) => {
    if (options.cursor && options.version !== version) throw new ApiError(404, 'economics_cursor_not_found');
    return { ...f.closed, nextCursor: options.cursor ? null : f.closed.nextCursor };
  });
  session({ getMakerEconomics: load, getMakerTierPolicy: async () => p.maker }, owner, id(501));
  render(view(<MakerEconomicsPanel/>));
  await screen.findByText('Highest tier reached');
  enter('Week starting Monday', f.closed.week);
  if (version) enter('Version (blank for latest)', String(version));
  click('View week');
  await screen.findByRole('button', { name: 'Next sales' });
  click('Next sales');
  await waitFor(() => expect(load.mock.calls.at(-1)?.[1].cursor).toBe(f.closed.nextCursor));
  expect(load.mock.calls.at(-1)?.[1].version).toBe(version);
  await screen.findByRole('button', { name: 'First page' });
  click('First page');
  await screen.findByRole('button', { name: 'Next sales' });
  expect(load.mock.calls.at(-1)?.[1].version).toBe(version);
  expect(load.mock.calls.at(-1)?.[1].cursor).toBeUndefined();
});

it.each([true, false])('closes an expired review window after one definitive conflict, editing=%s', async editing => {
  const resume = vi.fn(async () => { throw new ApiError(409, editing ? 'review_edit_closed' : 'review_submission_closed'); });
  session({ resumeReview: resume });
  render(view(<ReviewEditor orderId={id(editing ? 8591 : 8592)}
    original={editing ? { ...r.buyer.recovered, state: 'published', verified: true } : null}/>));
  if (editing) click('Edit review');
  fireEvent.click(screen.getByRole('radio', { name: '2 stars' }));
  click(editing ? 'Save changes' : 'Submit review');
  expect((await screen.findByRole('alert')).textContent).toMatch(/period has ended/);
  expect(screen.queryByRole('button', {name: /Submit review|Edit review|Check review status|Retry same review|Save changes/})).toBeNull();
  if (editing) expect(screen.getByText('Box intact')).toBeTruthy();
  expect(sessionStorage.length).toBe(0);
  expect(resume).toHaveBeenCalledTimes(1);
});

it('closes a previously uncertain submission if its retry is now outside the window', async () => {
  const resume = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error'))
    .mockRejectedValueOnce(new ApiError(409, 'review_submission_closed'));
  session({ resumeReview: resume, recoverReview: async () => ({ state: 'retryable', review: null }) });
  render(view(<ReviewEditor orderId={id(8593)} original={null}/>));
  fireEvent.click(screen.getByRole('radio', { name: '3 stars' }));
  click('Submit review');
  await screen.findByRole('alert');
  click('Check review status');
  await screen.findByRole('button', { name: 'Retry same review' });
  click('Retry same review');
  expect((await screen.findByRole('alert')).textContent).toMatch(/period has ended/);
  expect(sessionStorage.length).toBe(0);
  expect(resume.mock.calls[0][0].idempotencyKey).toBe(resume.mock.calls[1][0].idempotencyKey);
  expect(screen.queryByRole('button')).toBeNull();
});

it('previews the prior counts at each market midnight, excluding later and out-of-order publications', async () => {
  const old = { ...p.history.policies[0], effectiveAt: '2024-01-01T05:00:00.000Z' };
  const newer = { ...old, policyId: id(1802), version: 2, effectiveAt: '2025-01-06T05:00:00.000Z', thresholds: [3, 7] };
  const exception = { ...old, policyId: id(1803), version: 3, immediateException: true,
    effectiveAt: '2030-01-07T06:00:00.000Z', thresholds: [5, 9] };
  const later = { ...old, policyId: id(1804), version: 4, effectiveAt: '2030-01-14T05:00:00.000Z', thresholds: [8, 11] };
  const markets = [p.history.markets[0], { marketId: id(103), name: 'Pacific pilot', timezone: 'America/Los_Angeles' }];
  const history = { scope: 'global', scopeId: 'global', markets, currentVersion: 4, policies: [later, exception, newer, old] };
  session({ listTierPolicies: async (scope: typeof p.scope) => scope.scope === 'local_area' ? p.history : history },
    person('ADM', null, null));
  render(view(<StaffDesk/>));
  enter('Scope', 'global'); click('Load scope');
  await screen.findByLabelText('First threshold');
  enter('Effective from', '2030-01-07');
  enter('First threshold', '4'); enter('Second threshold', '6'); enter('Reason', 'Intermediate week');
  click('Preview change');
  const preview = (await screen.findByRole('button', { name: 'Publish change' })).closest('article')!;
  expect(preview.textContent).toContain('4 / 6');
  expect(preview.textContent).not.toContain('8 / 11');
  const rows = within(preview).getAllByRole('listitem');
  expect(rows[0].textContent).toContain('3 / 7');
  expect(rows[1].textContent).toContain('5 / 9');
});

it('uses market-local scheduled starts before a single exceptional instant', async () => {
  const old = { ...p.history.policies[0], effectiveAt: '2024-01-01T05:00:00.000Z' };
  const scheduled = { ...old, policyId: id(1812), version: 2, timezone: 'UTC',
    effectiveAt: '2030-01-07T00:00:00.000Z', thresholds: [8, 11] };
  const markets = [p.history.markets[0], { marketId: id(103), name: 'Pacific pilot', timezone: 'America/Los_Angeles' }];
  const history = { scope: 'global', scopeId: 'global', markets, currentVersion: 2, policies: [scheduled, old] };
  session({ listTierPolicies: async (scope: typeof p.scope) => scope.scope === 'local_area' ? p.history : history },
    person('ADM', null, null));
  render(view(<StaffDesk/>));
  enter('Scope', 'global'); click('Load scope');
  await screen.findByLabelText('First threshold');
  enter('Activation', 'instant'); enter('Effective from (UTC)', '2030-01-07T06:00');
  enter('First threshold', '4'); enter('Second threshold', '6'); enter('Reason', 'Immediate exception');
  click('Preview change');
  const preview = (await screen.findByRole('button', { name: 'Publish change' })).closest('article')!;
  const rows = within(preview).getAllByRole('listitem');
  expect(rows[0].textContent).toContain('8 / 11');
  expect(rows[1].textContent).toContain('3 / 5');
});

it('requires the sign-in check after an unknown signup even across navigation and login transport failure', async () => {
  const signup = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
  const login = vi.fn().mockRejectedValueOnce(new ApiError(0, 'network_error')).mockRejectedValueOnce(new ApiError(401, 'unauthenticated'));
  session({ accountSignup: signup, accountLogin: login, personas: async () => ({ personas: [] }) }, null);
  const page = render(view(<AccountEntry/>));
  const credentials = () => { enter('Email', 'synthetic@example.test'); enter('Password', 'synthetic-only'); };
  click('Create account'); enter('Display name', 'Synthetic'); credentials(); click('Create my account');
  await screen.findByRole('alert');
  expect(screen.queryByText('Create account')).toBeNull();
  expect(JSON.stringify(sessionStorage)).not.toMatch(/synthetic|example.test/i);
  page.unmount();
  render(view(<AccountEntry/>));
  expect(screen.queryByText('Create account')).toBeNull();
  credentials(); click('Sign in');
  await screen.findByRole('alert');
  expect(screen.queryByText('Create account')).toBeNull();
  click('Sign in');
  await screen.findByRole('button', { name: 'Create account' });
  expect(signup).toHaveBeenCalledTimes(1);
  expect(login).toHaveBeenCalledTimes(2);
  expect(sessionStorage.length).toBe(0);
});
