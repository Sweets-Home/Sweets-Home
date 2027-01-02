import { subscriptionFixtures as f, type ApiClient, type Market } from '@sah/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AccessibilityInfo, AppState, Platform } from 'react-native';
import { deferred } from '../../../__tests__/helpers';
import { ApiProvider, useApi, type Session } from '../../api';
import { LocaleProvider } from '../../locale';
import { MakerPlan } from '../MakerPlan';
import { reviewedPlan, type PlanReview } from '../review';

const now = Date.parse(f.summary.asOf);
const initialState = AppState.currentState;
const { actorId, makerId, marketId } = f.owner;
const session = { token: 'token', personId: actorId, displayName: 'Maker' } as Session;
const market = { id: marketId, currency: 'USD', currencyExponent: 2, timezone: 'America/New_York' } as Market;
const build = { region: 'US', channel: 'app-store', program: 'sandbox', appVersion: '1.0.0' } as const;
const review: PlanReview = { distribution: build, policy: { ...build, platform: 'ios', marketId, expiresAtMs: now + 600_000,
  status: true, benefits: true, statement: true, prices: true } };
const allow = (change: Partial<PlanReview['policy']>): PlanReview => ({ ...review, policy: { ...review.policy, ...change } });
const fresh = <T extends object>(value: T) => async () => ({ ...value, asOf: new Date(Date.now()).toISOString() });
const ownedMaker = jest.fn();
const get = jest.fn();
const statement = jest.fn();
const client = { ownedMaker, subscriptions: { get, statement }, market: async () => market } as unknown as ApiClient;

let change: ReturnType<typeof useApi>['setSession'];
function Host({ review }: { review?: PlanReview | null }) {
  change = useApi().setSession;
  return <MakerPlan review={review} />;
}
const app = (value?: PlanReview | null) => <LocaleProvider initial="en">
  <ApiProvider client={client} initialSession={session} initialMarket={market}><Host review={value} /></ApiProvider>
</LocaleProvider>;
const hidden = () => expect(screen.getByTestId('locale-layout').children).toHaveLength(0);
const noReads = () => { for (const call of [ownedMaker, get, statement]) expect(call).not.toHaveBeenCalled(); };

beforeEach(() => {
  jest.useFakeTimers({ now });
  jest.replaceProperty(Platform, 'OS', 'ios');
  AppState.currentState = 'active';
  ownedMaker.mockReset().mockResolvedValue({ id: makerId, personId: actorId, marketId });
  get.mockReset().mockImplementation(fresh(f.summary));
  statement.mockReset().mockImplementation(fresh(f.grace));
  jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear().mockImplementation(() => {});
});
afterEach(() => {
  AppState.currentState = initialState;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('ships with no approval, so the app requests and shows nothing', async () => {
  expect(reviewedPlan).toBeNull();
  await render(app());
  hidden();
  noReads();
});

it('stays unapproved while the store matrix blocks any row', () => {
  const matrix = readFileSync(resolve(__dirname, '../../../../../docs/delivery/qa/p06-store/README.md'), 'utf8');
  const blocked = matrix.split('\n').some(line => /^\| Show status \|.*Blocked/.test(line));
  expect(blocked && reviewedPlan !== null).toBe(false);
});

it('binds one verified maker to both sections when a review permits them', async () => {
  await render(app(review));
  expect(screen.getByRole('header', { name: 'Your plan' })).toBeTruthy();
  expect(screen.getByRole('header', { name: 'Plan statement' })).toBeTruthy();
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  expect(get).toHaveBeenCalledWith(f.owner);
  expect(statement).toHaveBeenCalledWith(f.owner);
  expect(screen.queryByRole('link')).toBeNull();
});

it.each([['statement', { statement: false }], ['prices', { prices: false }]] as const)(
  'does not request the statement without the separate %s permission', async (_, denied) => {
    await render(app(allow(denied)));
    expect(screen.getByRole('header', { name: 'Your plan' })).toBeTruthy();
    expect(screen.queryByText(/\$/)).toBeNull();
    expect(statement).not.toHaveBeenCalled();
  });

it.each([
  ['status is not permitted', allow({ status: false })],
  ['the review expired', allow({ expiresAtMs: now })],
  ['the review is for another platform', allow({ platform: 'android' })],
  ['the review is for another version', allow({ appVersion: '2.0.0' })],
  ['the review is for another market', allow({ marketId: makerId })],
] as const)('reads nothing when %s', async (_, denied) => {
  await render(app(denied));
  hidden();
  noReads();
});

it.each([
  ['someone else', { id: makerId, personId: makerId, marketId }],
  ['another market', { id: makerId, personId: actorId, marketId: makerId }],
])('shows nothing when the maker account belongs to %s', async (_, maker) => {
  ownedMaker.mockResolvedValue(maker);
  await render(app(review));
  hidden();
  expect(get).not.toHaveBeenCalled();
});

it('shows nothing when the maker lookup or reads fail', async () => {
  ownedMaker.mockRejectedValue(new Error('offline'));
  const view = await render(app(review));
  hidden();
  await view.unmount();
  ownedMaker.mockResolvedValue({ id: makerId, personId: actorId, marketId });
  get.mockRejectedValue(new Error('offline'));
  statement.mockRejectedValue(new Error('offline'));
  await render(app(review));
  hidden();
});

it('drops both sections at sign-out and ignores the earlier account’s late replies', async () => {
  const late = deferred<typeof f.grace>();
  statement.mockReturnValueOnce(late.promise);
  await render(app(review));
  await act(() => { change(null); });
  hidden();
  await act(() => late.resolve(f.grace));
  hidden();
});

it('honours an absolute session expiry while idle', async () => {
  await render(app(review));
  await act(() => { change({ ...session, expiresAt: new Date(now + 5_000).toISOString() }); });
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  await act(() => jest.advanceTimersByTimeAsync(5_000));
  hidden();
});

it('refreshes the statement before it expires, so an opened section stays open', async () => {
  await render(app(review));
  await fireEvent.press(screen.getByRole('button', { name: 'Accepted terms' }));
  const expanded = () => screen.getByRole('button', { name: 'Accepted terms' }).props.accessibilityState;
  for (let second = 0; second < 65; second++) {
    await act(() => jest.advanceTimersByTimeAsync(1_000));
    expect(expanded()).toMatchObject({ expanded: true });
  }
  expect(statement.mock.calls.length).toBeGreaterThan(2);
});

it('removes the statement at its own limit when refreshes fail', async () => {
  await render(app(review));
  statement.mockRejectedValue(new Error('offline'));
  await act(() => jest.advanceTimersByTimeAsync(29_999));
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  await act(() => jest.advanceTimersByTimeAsync(1));
  expect(screen.queryByLabelText('Shortfall, $10.99')).toBeNull();
});

it('hides the statement in the background and needs a new read to show it again', async () => {
  let move!: (state: 'active' | 'background') => void;
  const listeners: typeof move[] = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    listeners.push(listener as typeof move);
    return { remove: jest.fn() };
  });
  move = state => { for (const listener of listeners) listener(state); };
  await render(app(review));
  await act(() => move('background'));
  hidden();
  const calls = statement.mock.calls.length;
  await act(() => move('active'));
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  expect(statement.mock.calls.length).toBe(calls + 1);
});
