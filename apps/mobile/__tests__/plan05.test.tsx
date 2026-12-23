import { useState } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiError, fixtureEconomics, fixtureMakerTrust, fixtureReferral, fixtureReviews,
  fixtureTrustDiscovery, MakerEconomics, MakerTrust, OrderReview, PublicReviews, TrustDiscovery, prepareReviewAttempt,
  type Order, type ReviewAttempt } from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Share } from 'react-native';
import { redirectSystemPath } from '../app/+native-intent';
import { useApi } from '../src/api';
import { Action } from '../src/components/CheckoutReview';
import { InviteAccount, ShareStore, approvedLink, clearInvitation, qrModules } from '../src/screens/plan05/Share';
import { Review } from '../src/screens/plan05/Review';
import { Discovery, PublicRatings, Trust } from '../src/screens/plan05/Trust';
import { Economics } from '../src/screens/plan05/Economics';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const session = { personId: id(21), token: 'synthetic-session', displayName: 'Synthetic' };
const referral = fixtureReferral(), reviews = fixtureReviews(), money = fixtureEconomics();
const address = 'http://localhost:3200/en/r/' + referral.token;
const open = (path = address, initial = true) => redirectSystemPath({ path, initial });
const press = async (name: string) => fireEvent.press(await screen.findByRole('button', { name }));
const discovery = TrustDiscovery.parse(fixtureTrustDiscovery().fresh);
const options = { session, market: MARKET };
const row = { id: reviews.orderId, maker: discovery.listings[1].maker, status: 'completed', totals: {} } as Order;
const absent = () => Promise.reject(new ApiError(404, 'review_not_found'));
function Switch() {
  const { setSession } = useApi();
  return <Action label="Change account" onPress={() => setSession({ ...session, personId: id(22) })} />;
}
beforeEach(() => { jest.clearAllMocks(); clearInvitation(); });
afterEach(() => { jest.restoreAllMocks(); });

test('cold and warm referral paths consume only a pinned exact URL and never carry the token into navigation', () => {
  expect(open()).toBe('/discover');
  expect(open(address.replace('/en/', '/ar/'), false)).toBe('/discover');
  for (const path of [address + '?next=/ops', address + '#x', address + '/', address + '\n',
    address.replace('localhost:', 'bad@localhost:'), address.replace('localhost', 'localhost.example'),
    address.replace('/en/', '/en/../en/'), address.replace('3200','3000'), address.replace('/r/', '/%72/'),
    'https://example.test/en/r/' + referral.token, '//localhost:3200/en/r/' + referral.token]) {
    expect(approvedLink(path)).toBeNull();
    expect(open(path)).not.toContain(referral.token);
  }
  expect(open('/orders/' + referral.token)).toBe('/discover');
  const result = '/checkout-result?intent=' + id(31);
  expect(open(result)).toBe(result);
  expect(open('online-cook-portal://orders/o1', false)).toBe('online-cook-portal://orders/o1');
  expect(open('online-cook-portal://safepay?private=ignored', false)).toBeNull();
});

test.each([true, false])('verifies a store before sending context once, with signup=%s', async signup => {
  open();
  const result = { ...session, expiresAt: '2099-01-01T00:00:00Z' };
  const auth = jest.fn(async () => result);
  const resolveReferral = jest.fn(async () => referral.resolved);
  const client = fakeClient({ accountSignup: auth, accountLogin: auth, resolveReferral, getTrustDiscovery: async () => discovery });
  await renderWithProviders(<InviteAccount signup={signup} />, { client, market: MARKET });
  expect(await screen.findByText(discovery.listings[1].maker.publicName)).toBeTruthy();
  expect(resolveReferral).toHaveBeenCalledWith({ linkToken: referral.token });
  if (signup) await fireEvent.changeText(screen.getByLabelText('Name'), 'Test Buyer');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press(signup ? 'Create account' : 'Sign in');
  await waitFor(() => expect(auth).toHaveBeenCalledWith(expect.objectContaining({ referralContextId: referral.resolved.contextId })));
  expect(auth).toHaveBeenCalledTimes(1);
  expect(router.replace).toHaveBeenCalledWith('/discover?maker=' + referral.resolved.makerId);
  expect(JSON.stringify(router.replace.mock.calls)).not.toContain(referral.token);
  expect(await AsyncStorage.getAllKeys()).toEqual([]);
}, 30_000);

test('another scan offers the first context to the server and cancel clears it before ordinary signup', async () => {
  open();
  const resolveReferral = jest.fn(async () => referral.resolved);
  const accountSignup = jest.fn(async () => ({ ...session, expiresAt: '2099-01-01T00:00:00Z' }));
  await renderWithProviders(<InviteAccount signup />, { client: fakeClient({ getTrustDiscovery: async () => discovery,
    resolveReferral, accountSignup }), market: MARKET });
  await screen.findByText(discovery.listings[1].maker.publicName);
  const second = 'c'.repeat(43);
  await act(() => { open(address.replace(referral.token, second), false); });
  await waitFor(() => expect(resolveReferral).toHaveBeenLastCalledWith({ linkToken: second, contextId: referral.resolved.contextId }));
  await press('Continue without link');
  await fireEvent.changeText(screen.getByLabelText('Name'), 'Test Buyer');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press('Create account');
  expect(accountSignup).toHaveBeenCalledWith(expect.not.objectContaining({ referralContextId: expect.anything() }));
});

test('only shares the approved, previewed address and draws a quiet zone around the same QR', async () => {
  const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: Share.sharedAction, activityType: undefined });
  const client = fakeClient({ listReferralLinks: async () => ({ links: [{ ...referral.list.links[0],
    status: 'active', purpose: 'storefront', shareUrl: address }] }), getTrustDiscovery: async () => discovery });
  await renderWithProviders(<ShareStore makerId={referral.resolved.makerId} />, { ...options, client });
  expect(await screen.findByText(discovery.listings[1].maker.publicName)).toBeTruthy();
  await screen.findByRole('image', { name: 'Scan this code to open the store' });
  const qr = qrModules(address);
  expect(qr).toHaveLength(41);
  expect(qr[3].some(Boolean)).toBe(false);
  expect(qr[4].slice(4, 11).every(Boolean)).toBe(true);
  // Independent toqr 0.1.1 level L reference, one hexadecimal string per 33-module row.
  const encoded = qr.slice(4, 37).map(r => r.slice(4, 37).reduce((n, dark) => n * 2 + Number(dark), 0).toString(16));
  expect(encoded.join(',')).toBe('1fc46667f,1048bbb41,17521125d,17496645d,17496675d,1047bba41,1fd55557f,12eec00,1df1998c4,1a3b9994d,567444e1,159deedaa,1f6699b61,a0e99845,14784452b,1a2eedda,15fd99b43,33399945,1cb4445b,f95eef72,66f99943,30699945,15d444457,b9aeedd2,175999bf0,1999b17,1fd04475b,105eeef13,175d999f3,174999aba,1754445bb,105eeed82,1fd199953');
  expect(qrModules(address.replace('/en/', '/ar/'))).not.toEqual(qr);
  await press('Share my store');
  expect(share).toHaveBeenCalledWith({ message: address });
});

test('private pending review survives lost reply and restart without storing text or repeating a write', async () => {
  const submitReview = jest.fn(async () => { throw new ApiError(0, 'network_error'); });
  const recoverReview = jest.fn(async (_a: ReviewAttempt) => ({ state: 'confirmed' as const, review: OrderReview.parse(reviews.buyer.recovered) }));
  const client = fakeClient({ order: async () => row, getOrderReview: absent, submitReview, recoverReview });
  const view = await renderWithProviders(<Review orderId={row.id} />, { ...options, client });
  await press('5 stars');
  await fireEvent.changeText(screen.getByLabelText('Packaging (optional)'), 'Box intact');
  await press('Submit review');
  await screen.findByText('Check your saved review before trying again.');
  const [key] = await AsyncStorage.getAllKeys();
  expect(key).toContain(session.personId);
  expect(key).toContain(row.id);
  const entry = (await AsyncStorage.getItem(key))!;
  expect(entry).not.toMatch(/Box intact|synthetic-session/);
  expect(submitReview).toHaveBeenCalledWith(row.id, { stars: 5, packaging: 'Box intact' },
    { idempotencyKey: JSON.parse(entry).idempotencyKey });
  await view.unmount();
  await renderWithProviders(<Review orderId={row.id} />, { ...options, client });
  await screen.findByText('Verified purchase');
  expect(await screen.findByText('Box intact')).toBeTruthy();
  expect(recoverReview).toHaveBeenCalledWith(JSON.parse(entry));
  expect(submitReview).toHaveBeenCalledTimes(1);
  expect(await AsyncStorage.getItem(key)).toBeNull();
});

test('account change removes a private receipt and ignores a stale account read', async () => {
  const read = deferred<ReturnType<typeof OrderReview.parse>>();
  const getOrderReview = jest.fn().mockImplementationOnce(() => read.promise).mockImplementation(absent);
  await renderWithProviders(<><Review orderId={row.id} /><Switch /></>, { ...options,
    client: fakeClient({ order: async () => row, getOrderReview }) });
  await waitFor(() => expect(getOrderReview).toHaveBeenCalledTimes(1));
  await press('Change account');
  await act(() => read.resolve(OrderReview.parse(reviews.buyer.recovered)));
  expect(screen.queryByText('Box intact')).toBeNull();
});

test('a completed maker projection never offers a purchaser review', async () => {
  const getOrderReview = jest.fn(absent);
  await renderWithProviders(<Review orderId={row.id} />, { ...options,
    client: fakeClient({ order: async () => ({ ...row, totals: { ...row.totals, commissionMinor: 10 } }), getOrderReview }) });
  await screen.findByText('Only the buyer can review a completed order.');
  expect(getOrderReview).not.toHaveBeenCalled();
});

test('discovery announces a verified recommendation and keeps public one-star feedback readable', async () => {
  const client = fakeClient({ getTrustDiscovery: async () => discovery,
    getMakerReviews: async () => PublicReviews.parse(reviews.publicView.afterHide),
    getPublicTrust: async () => ({ recommended: false, verifiedReviewCount: 1 }) });
  const view = await renderWithProviders(<Discovery />, { client });
  expect(await screen.findByRole('button', { name: /Recommended.*10/ })).toBeTruthy();
  await view.unmount();
  await renderWithProviders(<PublicRatings makerId={reviews.makerId} />, { client });
  expect(await screen.findByText('Too sweet for me')).toBeTruthy();
});

test('maker trust separates measured zero from no observation and offline refresh', async () => {
  const getMakerTrust = jest.fn().mockRejectedValueOnce(new ApiError(0, 'network_error'))
    .mockResolvedValueOnce(MakerTrust.parse(fixtureMakerTrust().owner.low));
  await renderWithProviders(<Trust />, { ...options, client: fakeClient({ getMakerTrust }) });
  await press('Try again');
  await screen.findByText('Cook Success Rate');
  expect(await screen.findByText(/0%/)).toBeTruthy();
  expect(await screen.findByText(/4.7/)).toBeTruthy();
});

test('Arabic statement keeps values isolated, scalable and distinct from projected proceeds', async () => {
  const getMakerEconomics = jest.fn(async () => MakerEconomics.parse(money.closed));
  await renderWithProviders(<Economics makerId={money.scope.makerId} initialWeek={money.closed.week} />, { ...options,
    client: fakeClient({ getMakerEconomics }), locale: 'ar' });
  await screen.findByText('التقدم الأسبوعي');
  const rate = await screen.findByText(/\u2068.*16%.*\u2069/);
  expect(rate.props.allowFontScaling).not.toBe(false);
  expect(rate.props.numberOfLines).toBeUndefined();
  expect(await screen.findByText(/الدفعة القادمة/)).toBeTruthy();
  expect(getMakerEconomics).toHaveBeenCalledWith(money.closed.week, expect.objectContaining(money.scope));
});

test('a revoked link cannot be sent after preview', async () => {
  const share = jest.spyOn(Share, 'share');
  const listReferralLinks = jest.fn().mockResolvedValueOnce({ links: [{ ...referral.list.links[0], shareUrl: address }] })
    .mockResolvedValue({ links: [] });
  const client = fakeClient({ listReferralLinks, getTrustDiscovery: async () => discovery });
  await renderWithProviders(<ShareStore makerId={referral.resolved.makerId} />, { ...options, client });
  await press('Share my store');
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(share).not.toHaveBeenCalled();
  expect(screen.queryByText(address)).toBeNull();
});

test('warm installed link resolves for existing account without starting signup or losing access to other stores', async () => {
  const resolveReferral = jest.fn(async () => referral.signedIn);
  const client = fakeClient({ getTrustDiscovery: async () => discovery, resolveReferral,
    getPublicTrust: async () => ({ recommended: false, verifiedReviewCount: null }),
    getMakerReviews: async () => PublicReviews.parse(reviews.publicView.empty) });
  await renderWithProviders(<Discovery />, { ...options, client });
  await act(() => { expect(open(address.replace('http:', 'online-cook-portal:'), false)).toBe('/discover'); });
  await screen.findByText('No reviews yet');
  expect(resolveReferral).toHaveBeenCalledWith({ linkToken: referral.token });
  expect(screen.queryByText(discovery.listings[0].title)).toBeNull();
  expect(screen.queryByText('Create account')).toBeNull();
  await press('Browse all stores');
  await screen.findByText(discovery.listings[0].title);
});

test('approved destination cannot carry through a cancelled signup when returning later', async () => {
  open();
  const client = fakeClient({ getTrustDiscovery: async () => discovery, resolveReferral: async () => referral.resolved });
  function Cancel() {
    const [show, toggle] = useState(true);
    return <>{show && <InviteAccount signup />}<Action label="Leave" onPress={() => toggle(!show)} /></>;
  }
  await renderWithProviders(<Cancel />, { client, market: MARKET });
  await screen.findByText(discovery.listings[1].maker.publicName);
  await press('Leave');
  await press('Leave');
  await screen.findByLabelText('Name');
  expect(screen.queryByText(discovery.listings[1].maker.publicName)).toBeNull();
  expect(screen.queryByText('Continue without link')).toBeNull();
});

test('an unverified session change cannot disclose the prior account review', async () => {
  const stored = prepareReviewAttempt(session.personId, row.id, { stars: 4 }, 'fixture-review-action');
  const key = 'sah.mobile.checkout:v1:fixture:review:' + id(22) + ':' + row.id;
  await AsyncStorage.setItem(key, JSON.stringify(stored));
  const recoverReview = jest.fn();
  const client = fakeClient({ recoverReview, order: async () => row });
  await renderWithProviders(<Review orderId={row.id} />, { ...options, client, session: { ...session, personId: id(22) } });
  await screen.findByRole('alert');
  expect(recoverReview).not.toHaveBeenCalled();
  expect(screen.queryByText('Submit review')).toBeNull();
});

test('explicit recovery accepts the original draft and key only, and never issues a new submission', async () => {
  const stored = prepareReviewAttempt(session.personId, row.id, { stars: 4 }, 'fixture-review-action');
  const key = 'sah.mobile.checkout:v1:fixture:review:' + session.personId + ':' + row.id;
  await AsyncStorage.setItem(key, JSON.stringify(stored));
  const review = OrderReview.parse({ ...reviews.buyer.recovered, stars: 4, packaging: null });
  const submitReview = jest.fn();
  const recoverReview = jest.fn().mockResolvedValueOnce({ state: 'retryable', review: null })
    .mockResolvedValue({ state: 'confirmed', review });
  const resumeReview = jest.fn(async () => ({ state: 'confirmed' as const, review }));
  const client = fakeClient({ order: async () => row, recoverReview, resumeReview, submitReview });
  await renderWithProviders(<Review orderId={row.id} />, { ...options, client });
  await press('2 stars');
  await press('Submit review');
  expect(resumeReview).not.toHaveBeenCalled();
  await press('4 stars');
  await press('Submit review');
  await screen.findByText('Verified purchase');
  expect(resumeReview).toHaveBeenCalledWith(stored, { stars: 4 });
  expect(resumeReview).toHaveBeenCalledTimes(1);
  expect(submitReview).not.toHaveBeenCalled();
  expect(await AsyncStorage.getItem(key)).toBeNull();
});

test('an edit preserves the review identity and version in the pre-send record', async () => {
  const before = OrderReview.parse(reviews.buyer.recovered);
  const after = OrderReview.parse({ ...reviews.buyer.edited, taste: null, packaging: 'Box intact' });
  const editReview = jest.fn(async () => ({ ...reviews.edit.response.body, verified: true as const }));
  const recoverReview = jest.fn(async (_a: ReviewAttempt) => ({ state: 'confirmed' as const, review: after }));
  const client = fakeClient({ order: async () => row, getOrderReview: async () => before, editReview, recoverReview });
  await renderWithProviders(<Review orderId={row.id} />, { ...options, client });
  await press('Edit review');
  await press('4 stars');
  await press('Save changes');
  await waitFor(() => expect(recoverReview).toHaveBeenCalledTimes(1));
  expect(recoverReview.mock.calls[0][0]).toMatchObject({ reviewId: before.reviewId, expectedVersion: 1, actorId: session.personId });
  expect(editReview).toHaveBeenCalledWith(row.id, { expectedVersion: 1, stars: 4, packaging: 'Box intact' },
    { idempotencyKey: recoverReview.mock.calls[0][0].idempotencyKey });
});

test('provisional benefits and pending debits are clearly distinguished from posted adjustments', async () => {
  const getMakerEconomics = jest.fn().mockResolvedValueOnce(MakerEconomics.parse(money.pending));
  const sale = money.closed.orders[0];
  const adjustment = { ...sale.corrections[0], state: 'planned', makerDeltaMinor: -100 };
  getMakerEconomics.mockResolvedValueOnce(MakerEconomics.parse({ ...money.closed, orders: [{ ...sale,
    correctedCommissionMinor: 1600, postedAdjustmentMinor: 0, corrections: [adjustment] }], adjustments: [] }));
  await renderWithProviders(<Economics makerId={money.scope.makerId} initialWeek={money.closed.week} />, {
    ...options, client: fakeClient({ getMakerEconomics }) });
  await screen.findByText('Provisional progress');
  await press('Refresh');
  await screen.findByText(/Pending adjustment.*-/);
  expect(screen.queryByText(/Next payout/)).toBeNull();
});

test('unavailable store keeps only relevant in-stock alternatives from the server', async () => {
  const data = TrustDiscovery.parse({ ...discovery, listings: [], alternatives: [discovery.listings[0]] });
  const getTrustDiscovery = jest.fn(async () => data);
  await renderWithProviders(<Discovery requestedMaker={referral.resolved.makerId} />, { ...options,
    client: fakeClient({ getTrustDiscovery }) });
  await screen.findByText('Available from other stores');
  expect(getTrustDiscovery).toHaveBeenCalledWith(MARKET.id, expect.objectContaining({ alternatives: true }));
  expect(screen.getByText(discovery.listings[0].title)).toBeTruthy();
});

test('a qualifying acquired order displays its separate rate and the plan for the benefit week', async () => {
  const sale = { ...money.pending.orders[0], source: 'acquired', originalBps: 800, originalCommissionMinor: 800,
    correctedCommissionMinor: 800, estimateBps: 800, estimateCommissionMinor: 800 };
  const getMakerEconomics = jest.fn(async () => MakerEconomics.parse({ ...money.closed, acquired: 1, marketplace: 1,
    orders: [sale], adjustments: [] }));
  await renderWithProviders(<Economics makerId={money.scope.makerId} initialWeek={money.closed.week} />, {
    ...options, client: fakeClient({ getMakerEconomics }) });
  await screen.findByText(/Acquired customer.*Premium/);
  expect(screen.getByText(/Original commission.*8%/)).toBeTruthy();
  expect(screen.getByText(/Benefit plan.*Premium/)).toBeTruthy();
  expect(screen.getByText('Highest tier reached')).toBeTruthy();
  expect(screen.getByText(/Best applicable rate.*8%/)).toBeTruthy();
  expect(screen.queryByText(/Next payout/)).toBeNull();
});

test('a failed second scan does not reset the first valid signup context before another resolution', async () => {
  const resolveReferral = jest.fn().mockResolvedValueOnce(referral.resolved)
    .mockRejectedValueOnce(new ApiError(404, 'referral_link_invalid')).mockResolvedValue(referral.resolved);
  const client = fakeClient({ getTrustDiscovery: async () => discovery, resolveReferral });
  open();
  await renderWithProviders(<InviteAccount />, { client, market: MARKET });
  await screen.findByText(discovery.listings[1].maker.publicName);
  await act(() => { open(address.replace(referral.token, 'b'.repeat(43)), false); });
  await waitFor(() => expect(resolveReferral).toHaveBeenCalledTimes(2));
  await act(() => { open(address.replace(referral.token, 'c'.repeat(43)), false); });
  await waitFor(() => expect(resolveReferral).toHaveBeenCalledTimes(3));
  expect(resolveReferral).toHaveBeenLastCalledWith({ linkToken: 'c'.repeat(43), contextId: referral.resolved.contextId });
});


test('retry rejected for privacy must unlock editing with new key', async () => {
  const key = 'sah.mobile.checkout:v1:fixture:review:' + session.personId + ':' + row.id;
  const body = { stars: 4, taste: 'Synthetic pickup detail' };
  const original = prepareReviewAttempt(session.personId, row.id, body, 'original-synthetic-attempt');
  await AsyncStorage.setItem(key, JSON.stringify(original));
  const resumeReview = jest.fn(async () => { throw new ApiError(422, 'invalid_request'); });
  const submitReview = jest.fn().mockResolvedValue(reviews.submit.response.body);
  const recoverReview = jest.fn().mockResolvedValueOnce({ state: 'retryable', review: null })
    .mockResolvedValue({ state: 'confirmed', review: OrderReview.parse(reviews.buyer.recovered) });
  const client = fakeClient({ order: async () => row, submitReview, recoverReview, resumeReview });
  await renderWithProviders(<Review orderId={row.id}/>, { ...options, client });
  await press('4 stars');
  await fireEvent.changeText(screen.getByLabelText('Taste (optional)'), body.taste);
  await press('Submit review');
  await waitFor(() => expect(resumeReview).toHaveBeenCalledTimes(1));
  expect(await AsyncStorage.getItem(key)).toBeNull();
  expect(screen.getByLabelText('Taste (optional)').props.value).toBe(body.taste);
  await fireEvent.changeText(screen.getByLabelText('Taste (optional)'), '');
  await fireEvent.changeText(screen.getByLabelText('Packaging (optional)'), 'Box intact');
  await press('5 stars');
  await press('Submit review');
  await screen.findByText('Verified purchase');
  expect(submitReview).toHaveBeenCalledWith(row.id, reviews.submit.body, { idempotencyKey: expect.any(String) });
  expect(submitReview.mock.calls[0][2].idempotencyKey).not.toBe(original.idempotencyKey);
  expect(resumeReview).toHaveBeenCalledTimes(1);
});

test('guest browsing outside the referred shop preserves first attribution', async () => {
  open();
  const accountSignup = jest.fn().mockResolvedValue({...session,expiresAt:'2099-01-01T00:00:00Z'});
  const client = fakeClient({getTrustDiscovery:async () => discovery, resolveReferral:async () => referral.resolved,
    getPublicTrust: async () => ({ recommended:false, verifiedReviewCount: 0 }), getMakerReviews: async () => PublicReviews.parse(reviews.publicView.empty), accountSignup});
  function Navigate() {
    const [show,go] = useState(false);
    return show ? <InviteAccount signup/> : <><Discovery/><Action label="Next" onPress={() => go(true)}/></>;
  }
  await renderWithProviders(<Navigate/>, {client,market:MARKET});
  await screen.findByText('No reviews yet');
  await press('Browse all stores');
  await screen.findByText(discovery.listings[0].title);
  await press('Next');
  await fireEvent.changeText(await screen.findByLabelText('Name'), 'Synthetic buyer');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press('Create account');
  expect(accountSignup).toHaveBeenCalledTimes(1);
  expect(accountSignup.mock.calls[0][0].referralContextId).toBe(referral.resolved.contextId);
});

test('local timestamp for settlement crossing market midnight', async () => {
  const sale = money.closed.orders[0];
  const line = {...sale.corrections[0], state: 'allocated', batchId:id(385), scheduledAt:'2026-12-15T02:15:00.000Z', runAt:'2026-12-15T02:30:00.000Z'};
  const wire=MakerEconomics.parse({...money.closed,orders:[{...sale, corrections:[line]}]});
  await renderWithProviders(<Economics makerId={money.scope.makerId} initialWeek={money.closed.week} />, {
    ...options,client:fakeClient({getMakerEconomics: async() => wire})});
  const run=await screen.findByText(/Scheduled run/);
  expect(JSON.stringify(run.props.children)).toMatch(/2026-12-14.*21:30.*America\/New_York/);
  expect(await screen.findByText(/As of.*2026-12-14.*10:00.*America\/New_York/)).toBeTruthy();
});

test('Arabic trust history shows both local dates across daylight saving and the next expiry', async () => {
  const value = MakerTrust.parse({ ...fixtureMakerTrust().owner.recommended, windowStartsAt: '2026-09-08T02:30:00Z',
    asOf: '2026-12-07T02:30:00Z', nextExpiryAt: '2026-12-10T02:30:00Z' });
  await renderWithProviders(<Trust />, { ...options, locale: 'ar', client: fakeClient({ getMakerTrust: async () => value }) });
  await screen.findByText('نسبة نجاح الطاهي');
  expect(screen.getByText(/2026-09-07.*22:30.*2026-12-06.*21:30.*America\/New_York/)).toBeTruthy();
  expect(screen.getByText(/2026-12-09.*21:30/)).toBeTruthy();
});

test.each([true, false])('an uncertain signup requires login after leaving and returning, linked=%s', async linked => {
  if (linked) open();
  const accountSignup = jest.fn().mockRejectedValue(new ApiError(0, 'network_error'));
  const accountLogin = jest.fn().mockResolvedValue({ ...session, expiresAt: '2099-01-01T00:00:00Z' });
  const client = fakeClient({ accountSignup, accountLogin, getTrustDiscovery: async () => discovery,
    resolveReferral: async () => referral.resolved });
  function Routes() {
    const [show, toggle] = useState(true);
    return <>{show && <InviteAccount signup />}<Action label="Leave" onPress={() => toggle(!show)} /></>;
  }
  await renderWithProviders(<Routes />, { client, market: MARKET });
  await fireEvent.changeText(await screen.findByLabelText('Name'), 'Synthetic buyer');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press('Create account');
  expect((await screen.findByRole('alert')).props.children).toMatch(/sign in|signing in/i);
  expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
  await press('Leave');
  await press('Leave');
  await screen.findByRole('button', { name: 'Sign in' });
  expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press('Sign in');
  expect(accountSignup).toHaveBeenCalledTimes(1);
  expect(accountLogin).toHaveBeenCalledTimes(1);
  expect(await AsyncStorage.getAllKeys()).toEqual([]);
});

test('leaving during registration also prevents a concurrent attempt after returning', async () => {
  open();
  const request = deferred<void>();
  const accountSignup = jest.fn(async () => { await request.promise; throw new ApiError(503, 'network_error'); });
  function Routes() {
    const [show, toggle] = useState(true);
    return <>{show && <InviteAccount signup />}<Action label="Leave" onPress={() => toggle(!show)} /></>;
  }
  const client = fakeClient({ accountSignup, getTrustDiscovery: async () => discovery,
    resolveReferral: async () => referral.resolved });
  await renderWithProviders(<Routes />, { client, market: MARKET });
  await fireEvent.changeText(await screen.findByLabelText('Name'), 'Synthetic buyer');
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), 'synthetic-pass-123');
  await press('Create account');
  await press('Leave');
  await press('Leave');
  const offered = !!screen.queryByRole('button', { name: 'Create account' });
  await act(() => request.resolve());
  expect(offered).toBe(false);
  await screen.findByRole('button', { name: 'Sign in' });
  expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
  expect(accountSignup).toHaveBeenCalledTimes(1);
});

test.each([
  { width: 1440 / 3.75, scale: 3.75 },
  { width: 1080 / 2.625, scale: 2.625 },
  { width: 900 / 2.75, scale: 2.75 },
  { width: 360, scale: 1.25 },
  { width: 320, scale: 1 },
  { width: 390, scale: 3 },
])('QR stays centred with integral, contiguous physical runs at $scale scale', async ({ width, scale }) => {
  const { Dimensions } = jest.requireActual<typeof import('react-native')>('react-native');
  jest.spyOn(Dimensions, 'get').mockReturnValue({ width, scale, height: 832, fontScale: 1 });
  const client = fakeClient({ listReferralLinks: async () => ({ links: [{ ...referral.list.links[0],
    status: 'active', purpose: 'storefront', shareUrl: address }] }), getTrustDiscovery: async () => discovery });
  await renderWithProviders(<ShareStore makerId={referral.resolved.makerId} />, { ...options, client, locale: 'ar' });
  const code = await screen.findByRole('image');
  const frame = code.props.style;
  expect(frame).toMatchObject({ alignSelf: 'center', direction: 'ltr', backgroundColor: 'white' });
  expect(frame.width).toBe(frame.height);
  expect(frame.width).toBeLessThanOrEqual(width - 74);
  const matrix = qrModules(address);
  const pixels = frame.width * scale / matrix.length;
  const unit = Math.round(pixels);
  expect(unit).toBeGreaterThan(0);
  expect(pixels).toBeCloseTo(unit, 8);

  // Native layout may round each origin and extent separately. Exercise
  // fractional scroll offsets and check every run, including the finder bars.
  const bars = code.children.map(child => {
    if (typeof child === 'string') throw new Error('Unexpected QR text');
    return child.props.style;
  });
  expect(bars.length).toBeGreaterThan(0);
  const actual = matrix.map(row => row.map(() => false));
  const integral = (n: number) => Math.abs(n - Math.round(n)) < 1e-7;
  for (const bar of bars) {
    const [x, y, length, height] = [bar.start, bar.top, bar.width, bar.height].map(dip => dip * scale / unit);
    if (![x, y, length, height].every(integral) || Math.round(height) !== 1) throw new Error('Off-grid QR run');
    for (const offset of [0, 0.125, 0.625, 0.875]) {
      const edge = Math.round(offset + bar.top * scale);
      const bottom = edge + Math.round(bar.height * scale);
      if (edge !== Math.round(offset) + Math.round(y) * unit || bottom !== edge + unit) throw new Error('QR seam');
    }
    for (let i = 0; i < Math.round(length); i++) actual[Math.round(y)][Math.round(x) + i] = true;
  }
  expect(actual).toEqual(matrix);
  expect(actual.every((row, y) => row.every((on, x) => !on || (x >= 4 && y >= 4 && x < 37 && y < 37)))).toBe(true);
});
