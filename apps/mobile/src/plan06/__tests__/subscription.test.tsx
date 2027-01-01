import { Subscriptions, subscriptionFixtures as f } from '@sah/contracts';
import { act, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, AppState, Platform } from 'react-native';
import { deferred } from '../../../__tests__/helpers';
import { LocaleProvider } from '../../locale';
import { MakerPlanStatus, type MakerPlanProps } from '../MakerPlanStatus';

const now = Date.parse(f.summary.asOf);
const initialState = AppState.currentState;
const session = { scope: Symbol(), personId: f.owner.actorId, owner: f.owner, expiresAtMs: now + 600_000 };
const distribution = { region: 'US', channel: 'app-store', program: 'sandbox', appVersion: '1.0.0' } as const;
const policy = { ...distribution, platform: 'ios', marketId: f.owner.marketId, expiresAtMs: now + 300_000,
  status: true, benefits: true } as const;
const basic: Subscriptions.Summary = {
  ...f.summary, plan: 'basic', benefits: [], period: null, agreement: null, invoice: null, renewal: null,
  actions: ['quote'], payoutCycle: null,
};
const loadSummary = jest.fn(async (_owner: Subscriptions.Maker) => f.summary);
function card(overrides: Partial<MakerPlanProps> = {}, locale: 'en' | 'ar' = 'en') {
  return <LocaleProvider initial={locale}>
    <MakerPlanStatus session={session} online distribution={distribution} policy={policy}
      loadSummary={loadSummary} {...overrides} />
  </LocaleProvider>;
}
function hidden() {
  expect(screen.getByTestId('locale-layout').children).toHaveLength(0);
}

beforeEach(() => {
  jest.useFakeTimers({ now });
  jest.replaceProperty(Platform, 'OS', 'ios');
  AppState.currentState = 'active';
  loadSummary.mockReset().mockResolvedValue(f.summary);
  jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear().mockImplementation(() => {});
});
afterEach(() => {
  AppState.currentState = initialState;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('identifies grace, its precise local deadline and only the earned benefits, even with actions in the response', async () => {
  const view = await render(card());
  expect(loadSummary).toHaveBeenCalledWith(f.owner);
  expect(screen.getByRole('header', { name: 'Your plan' })).toBeTruthy();
  expect(screen.getByLabelText('Premium · Grace period')).toBeTruthy();
  expect(screen.getByText(/Feb 4, 2027.*00:00.*UTC-05:00/)).toBeTruthy();
  expect(screen.getByRole('header', { name: 'Current benefits' })).toBeTruthy();
  expect(screen.getByText(/Marketplace commission/)).toBeTruthy();
  expect(screen.getByText(/Referral commission/)).toBeTruthy();
  expect(screen.queryByText(/Weekly payout/)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(JSON.stringify(view.toJSON())).not.toMatch(/1999|1099|19\.99|USD|\$|https?:|website|pay now|earnings|cancel|upgrade|00000000-/i);
  await view.rerender(card());
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledTimes(1);
});

it('uses Arabic headings, reading direction and scalable labels on an explicitly reviewed Android build', async () => {
  jest.replaceProperty(Platform, 'OS', 'android');
  const android = { ...distribution, channel: 'google-play' as const };
  loadSummary.mockResolvedValue({ ...f.summary, benefits: ['weekly_cycle'] });
  const view = await render(card({ distribution: android, policy: { ...policy, ...android, platform: 'android' } }, 'ar'));
  expect(screen.getByRole('header', { name: 'خطتك' })).toBeTruthy();
  const status = screen.getByLabelText('الخطة المميزة · فترة السماح');
  expect(status).toHaveStyle({ writingDirection: 'rtl' });
  expect(status.props.accessibilityLanguage).toBe('ar');
  expect(screen.getByText(/فبراير.*UTC-05:00/)).toBeTruthy();
  expect(screen.getByText(/دورة الدفعات الأسبوعية/)).toBeTruthy();
  expect(JSON.stringify(view.toJSON())).not.toMatch(/Premium|Basic|الدفع الآن|الموقع|الأرباح|١٩٫٩٩|1999|USD|https?:/);
  for (const item of screen.getAllByText(/.+/)) {
    expect(item.props.allowFontScaling).not.toBe(false);
    expect(item.props.numberOfLines).toBeUndefined();
    expect(item.props.maxFontSizeMultiplier).toBeUndefined();
    expect(item.props.adjustsFontSizeToFit).not.toBe(true);
  }
});

it('keeps the paid term after renewal stops and treats status and benefits as separate permissions', async () => {
  const { invoice, agreement } = f.enrollment;
  const paid: Subscriptions.Summary = { ...f.summary, invoice, agreement, renewal: null, actions: [],
    period: { invoiceId: invoice.invoiceId, kind: 'paid', startsAt: invoice.startsAt, endsAt: invoice.endsAt },
    asOf: new Date(now - 3600_000).toISOString() };
  jest.setSystemTime(Date.parse(paid.asOf));
  loadSummary.mockResolvedValue(paid);
  const view = await render(card({ policy: { ...policy, benefits: false } }));
  expect(screen.getByLabelText('Premium · Active')).toBeTruthy();
  expect(screen.getByText(/Feb 1, 2027/)).toBeTruthy();
  expect(screen.getByText('Renewal is off.')).toBeTruthy();
  expect(screen.queryByText('Current benefits')).toBeNull();
  await view.rerender(card({ policy: { ...policy, status: false } }));
  hidden();
});

it('identifies an active grant without implying paid or recurring access', async () => {
  const { invoice, agreement } = f.grant.result;
  loadSummary.mockResolvedValue({ ...f.summary, invoice: { ...invoice, status: 'grant' }, agreement, renewal: null,
    actions: [], period: { invoiceId: invoice.invoiceId, kind: 'grant', startsAt: invoice.startsAt, endsAt: invoice.endsAt } });
  await render(card());
  expect(screen.getByLabelText('Premium · Grant')).toBeTruthy();
  expect(screen.getByText(/Mar 1, 2027/)).toBeTruthy();
  expect(screen.queryByText(/renew|paid/i)).toBeNull();
});

it.each([
  ['Basic', basic],
  ['Plan under review', { ...basic, plan: 'review', actions: [] }],
  ['Plan under review', { ...f.summary, invoice: f.pending.invoice, actions: ['cancel'],
    renewal: { ...f.summary.renewal!, pendingReconciliation: true } }],
] as const)('omits Premium and all benefit claims on %s', async (label, reply) => {
  loadSummary.mockResolvedValue(Subscriptions.Summary.parse(reply));
  await render(card());
  expect(screen.getByLabelText(label)).toBeTruthy();
  expect(screen.queryByText(/Premium|benefits|commission|renewal|quote/i)).toBeNull();
});

const denied: [string, Partial<MakerPlanProps>][] = [
  ['missing review', { policy: null }],
  ['unidentified build', { distribution: null }],
  ['disabled status', { policy: { ...policy, status: false } }],
  ['expired review', { policy: { ...policy, expiresAtMs: now } }],
  ['different platform', { policy: { ...policy, platform: 'android' } }],
  ['different market', { policy: { ...policy, marketId: f.owner.makerId } }],
  ['different region', { distribution: { ...distribution, region: 'CA' } }],
  ['different program', { distribution: { ...distribution, program: 'standard' } }],
  ['different version', { distribution: { ...distribution, appVersion: '2.0.0' } }],
  ['different channel', { distribution: { ...distribution, channel: 'google-play' } }],
  ['unknown region', { distribution: { ...distribution, region: 'unknown' }, policy: { ...policy, region: 'unknown' } }],
  ['unknown channel', { distribution: { ...distribution, channel: 'unknown' as never },
    policy: { ...policy, channel: 'unknown' as never } }],
  ['offline', { online: false }],
  ['signed out', { session: null }],
  ['expired session', { session: { ...session, expiresAtMs: now } }],
  ['unbound actor', { session: { ...session, personId: f.owner.makerId } }],
  ['missing session scope', { session: { ...session, scope: undefined as never } }],
];
it.each(denied)('hides all subscription content and avoids the read for %s', async (_, props) => {
  await render(card(props));
  hidden();
  expect(loadSummary).not.toHaveBeenCalled();
  expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
});

it('rejects a matching unsupported platform even with a permissive review object', async () => {
  jest.replaceProperty(Platform, 'OS', 'web');
  await render(card({ policy: { ...policy, platform: 'web' as never } }));
  hidden();
  expect(loadSummary).not.toHaveBeenCalled();
});

it.each([
  ['other actor', { ...basic, owner: { ...f.owner, actorId: f.owner.makerId } }],
  ['other maker', { ...basic, owner: { ...f.owner, makerId: f.owner.actorId } }],
  ['other market', { ...basic, owner: { ...f.owner, marketId: f.owner.actorId } }],
  ['different currency', { ...basic, owner: { ...f.owner, currency: 'EUR' } }],
  ['old snapshot', { ...basic, asOf: new Date(now - 1).toISOString() }],
  ['future snapshot', { ...basic, asOf: new Date(now + 1).toISOString() }],
  ['inconsistent period', { ...f.summary, period: null }],
  ['unexpected field', { ...f.summary, prompt: 'untrusted content' }],
  ['statement in place of summary', f.grace],
  ['missing data', null],
] as const)('discards %s before rendering or announcing', async (_, reply) => {
  loadSummary.mockResolvedValue(reply as Subscriptions.Summary);
  await render(card());
  hidden();
  expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
});

it('drops data immediately on sign-out, offline reopen and failed reconnect', async () => {
  const view = await render(card());
  expect(screen.getByText('Current benefits')).toBeTruthy();
  await view.rerender(card({ session: null }));
  hidden();
  await view.rerender(card({ online: false }));
  hidden();
  loadSummary.mockRejectedValue(new Error('private server detail'));
  await view.rerender(card());
  hidden();
  expect(loadSummary).toHaveBeenCalledTimes(2);
});

it.each(['account', 'login', 'policy', 'offline'] as const)('ignores an outstanding read after a change of %s', async reason => {
  const earlier = deferred<Subscriptions.Summary>();
  loadSummary.mockReturnValueOnce(earlier.promise).mockResolvedValue(basic);
  const view = await render(card());
  const switched = { ...session, scope: Symbol(), owner: { ...f.owner, makerId: f.owner.actorId } };
  if (reason === 'account') await view.rerender(card({ session: switched }));
  if (reason === 'login') await view.rerender(card({ session: { ...session, scope: Symbol() } }));
  if (reason === 'policy') await view.rerender(card({ policy: null }));
  if (reason === 'offline') await view.rerender(card({ online: false }));
  await act(() => earlier.resolve(f.summary));
  if (reason === 'login') expect(screen.getByLabelText('Basic')).toBeTruthy();
  else hidden();
  expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalledWith(expect.stringContaining('Premium'));
});

it('requires a fresh read after backgrounding and ignores a late pre-background reply', async () => {
  let change!: (state: 'active' | 'background' | 'inactive') => void;
  const remove = jest.fn();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    change = listener;
    return { remove };
  });
  AppState.currentState = 'background';
  const view = await render(card());
  expect(loadSummary).not.toHaveBeenCalled();
  await act(() => change('active'));
  expect(screen.getByText('Current benefits')).toBeTruthy();
  await act(() => change('inactive'));
  hidden();
  const old = deferred<Subscriptions.Summary>();
  loadSummary.mockReturnValueOnce(old.promise).mockResolvedValue(basic);
  await act(() => change('active'));
  hidden();
  await act(() => { change('background'); change('active'); });
  await act(() => old.resolve(f.summary));
  expect(screen.getByLabelText('Basic')).toBeTruthy();
  expect(loadSummary).toHaveBeenCalledTimes(3);
  await view.unmount();
  expect(remove).toHaveBeenCalled();
});

it.each(['session', 'policy', 'coverage'] as const)('retires visible data at %s expiry without another render from the parent', async kind => {
  const deadline = Date.parse(f.summary.period!.endsAt);
  if (kind === 'coverage') {
    jest.setSystemTime(deadline - 1000);
    loadSummary.mockResolvedValue({ ...f.summary, asOf: new Date(deadline - 1000).toISOString() });
  }
  const expires = Date.now() + 1000;
  await render(card({ session: { ...session, expiresAtMs: kind === 'session' ? expires : deadline + 60_000 },
    policy: { ...policy, expiresAtMs: kind === 'policy' ? expires : deadline + 60_000 } }));
  expect(screen.getByText('Current benefits')).toBeTruthy();
  await act(() => jest.advanceTimersByTimeAsync(1000));
  hidden();
  if (kind !== 'coverage') expect(loadSummary).toHaveBeenCalledTimes(1);
});

it('clears expired data during a slow refresh and announces each outcome once', async () => {
  const refresh = deferred<Subscriptions.Summary>();
  loadSummary.mockResolvedValueOnce(f.summary).mockReturnValueOnce(refresh.promise);
  await render(card());
  expect(screen.getByText('Current benefits')).toBeTruthy();
  await act(() => jest.advanceTimersByTimeAsync(30_000));
  hidden();
  await act(() => refresh.resolve({ ...f.summary, asOf: new Date().toISOString() }));
  expect(screen.getByText('Current benefits')).toBeTruthy();
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledTimes(1);
  loadSummary.mockImplementation(async () => ({ ...basic, asOf: new Date().toISOString() }));
  await act(() => jest.advanceTimersByTimeAsync(30_000));
  expect(screen.getByLabelText('Basic')).toBeTruthy();
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledTimes(2);
});

it('ignores a response arriving after session expiry with no subsequent prop update', async () => {
  const earlier = deferred<Subscriptions.Summary>();
  loadSummary.mockReturnValueOnce(earlier.promise);
  await render(card({ session: { ...session, expiresAtMs: now + 1000 } }));
  await act(() => jest.advanceTimersByTimeAsync(1001));
  await act(() => earlier.resolve(f.summary));
  hidden();
  expect(AccessibilityInfo.announceForAccessibility).not.toHaveBeenCalled();
});

it('immediately removes a visible plan offline and rechecks permissions on reconnect', async () => {
  const view = await render(card());
  expect(screen.getByText('Current benefits')).toBeTruthy();
  await view.rerender(card({ online: false }));
  hidden();
  await view.rerender(card({ policy: null }));
  hidden();
  expect(loadSummary).toHaveBeenCalledTimes(1);
  await view.rerender(card({ policy: { ...policy, benefits: false } }));
  expect(screen.getByLabelText('Premium · Grace period')).toBeTruthy();
  expect(screen.queryByText('Current benefits')).toBeNull();
  expect(loadSummary).toHaveBeenCalledTimes(2);
});

it('keeps the new signed-in actor visible when the previous actor replies late', async () => {
  const earlier = deferred<Subscriptions.Summary>();
  const owner = { ...f.owner, actorId: f.owner.makerId, makerId: f.owner.actorId };
  loadSummary.mockReturnValueOnce(earlier.promise).mockResolvedValue({ ...basic, owner });
  const view = await render(card());
  await view.rerender(card({ session: { ...session, owner, personId: owner.actorId, scope: Symbol() } }));
  expect(screen.getByLabelText('Basic')).toBeTruthy();
  await act(() => earlier.resolve(f.summary));
  expect(screen.getByLabelText('Basic')).toBeTruthy();
  expect(AccessibilityInfo.announceForAccessibility).toHaveBeenCalledTimes(1);
});
