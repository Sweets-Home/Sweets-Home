import { Subscriptions, subscriptionFixtures as f } from '@sah/contracts';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { AccessibilityInfo } from 'react-native';
import { LocaleProvider } from '../../locale';
import { MakerPlanStatement, type MakerPlanStatementProps } from '../MakerPlanStatement';

const now = Date.parse('2027-02-02T05:01:00.000Z');
const timezone = 'America/New_York';
const session = { scope: Symbol(), personId: f.owner.actorId, owner: f.owner, expiresAtMs: now + 600_000 };
const allowed = { statement: true, prices: true };
const reading = (statement: unknown, scope = session.scope) => ({ scope, statement, validUntilMs: now + 30_000 });

function panel(statement: unknown, overrides: Partial<MakerPlanStatementProps> = {}, locale: 'en' | 'ar' = 'en') {
  return <LocaleProvider initial={locale}>
    <MakerPlanStatement session={session} timezone={timezone} online allowed={allowed}
      read={reading(statement)} {...overrides} />
  </LocaleProvider>;
}
function hidden() {
  expect(screen.getByTestId('locale-layout').children).toHaveLength(0);
}
const announce = () => AccessibilityInfo.announceForAccessibility as jest.Mock;

beforeEach(() => {
  jest.useFakeTimers({ now });
  jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockClear().mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('shows the F9 shortfall, one exact deadline and nothing collected', async () => {
  const view = await render(panel(f.grace));
  expect(screen.getByRole('header', { name: 'Plan statement' })).toBeTruthy();
  expect(screen.getByLabelText('Amount billed, $19.99')).toBeTruthy();
  expect(screen.getByLabelText('Collected, $0.00')).toBeTruthy();
  expect(screen.getByLabelText('Eligible earnings for this invoice, $9.00')).toBeTruthy();
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  expect(screen.getAllByLabelText(/^Grace deadline, Feb 4, 2027 · 00:00 \(UTC-05:00\)$/)).toHaveLength(1);
  expect(screen.queryByLabelText(/Deducted from earnings/)).toBeNull();
  // The read stays informational whatever actions the server lists.
  expect(screen.queryByRole('link')).toBeNull();
  expect(JSON.stringify(view.toJSON())).not.toMatch(/https?:|pay now|upgrade|subscribe|visit|cancel renewal|choose/i);
});

it('separates a signed earnings deduction from its remaining balance and payout', async () => {
  await render(panel(f.earnings));
  expect(screen.getByLabelText('Deducted from earnings, minus $19.99')).toBeTruthy();
  expect(screen.getByText(/-\$19\.99/)).toBeTruthy();
  expect(screen.getByLabelText('Balance after deduction, $2.01')).toBeTruthy();
  expect(screen.getByLabelText('Next payout, $2.01')).toBeTruthy();
  expect(screen.getByLabelText('Available earnings now, $0.00')).toBeTruthy();
  expect(screen.queryByLabelText(/^Paid online/)).toBeNull();
  expect(screen.getByText('Bank arrival is not confirmed.')).toBeTruthy();
});

it('never presents an online payment as money taken from earnings', async () => {
  await render(panel(f.website));
  expect(screen.getByLabelText('Paid online, $19.99')).toBeTruthy();
  expect(screen.getByLabelText('Next payout, $22.00')).toBeTruthy();
  expect(screen.queryByLabelText(/Deducted from earnings|Balance after deduction/)).toBeNull();
  expect(screen.getByLabelText(/^Original grace deadline, /)).toBeTruthy();
  expect(screen.queryByLabelText(/^Grace deadline, /)).toBeNull();
});

it('uses the same invoice reference as the shared record and keeps history closed until asked', async () => {
  await render(panel(f.earnings));
  expect(screen.getByText(new RegExp(f.earnings.invoice!.invoiceId))).toBeTruthy();
  const first = f.earnings.invoices[1].invoiceId;
  expect(screen.queryByText(new RegExp(first))).toBeNull();
  const toggle = screen.getByRole('button', { name: 'Earlier invoices and activity' });
  expect(toggle.props.accessibilityState).toMatchObject({ expanded: false });
  await fireEvent.press(toggle);
  expect(screen.getByRole('button', { name: 'Earlier invoices and activity' }).props.accessibilityState)
    .toMatchObject({ expanded: true });
  expect(screen.getAllByText(new RegExp(first)).length).toBeGreaterThan(0);
  expect(screen.getByText(/Invoice issued/)).toBeTruthy();
});

it('shows the accepted price schedule with its local dates', async () => {
  await render(panel(f.grace));
  await fireEvent.press(screen.getByRole('button', { name: 'Accepted terms' }));
  expect(screen.getByLabelText('Jan 1, 2027 · 00:00 (UTC-05:00), $19.99')).toBeTruthy();
  expect(screen.getByLabelText('Apr 1, 2027 · 00:00 (UTC-04:00), $29.99')).toBeTruthy();
  expect(screen.getByText('The last price is the regular monthly price.')).toBeTruthy();
});

it('closes opened history when another account takes over', async () => {
  const view = await render(panel(f.earnings));
  await fireEvent.press(screen.getByRole('button', { name: 'Earlier invoices and activity' }));
  const scope = Symbol();
  await view.rerender(panel(f.earnings, { session: { ...session, scope }, read: reading(f.earnings, scope) }));
  expect(screen.getByRole('button', { name: 'Earlier invoices and activity' }).props.accessibilityState)
    .toMatchObject({ expanded: false });
});

it('renders Arabic in reading order with scalable, unclipped text', async () => {
  const view = await render(panel(f.earnings, {}, 'ar'));
  expect(screen.getByRole('header', { name: 'كشف الخطة' })).toBeTruthy();
  expect(screen.getByLabelText(/^خُصم من الأرباح، سالب .*19\.99|^خُصم من الأرباح، سالب .*١٩٫٩٩/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'الفواتير السابقة والنشاط' }));
  await fireEvent.press(screen.getByRole('button', { name: 'الشروط المقبولة' }));
  expect(JSON.stringify(view.toJSON())).not.toMatch(/Invoice|Deducted|Payout|Shortfall|undefined|null,"|NaN/);
  for (const item of screen.getAllByText(/.+/)) {
    expect(item).toHaveStyle({ writingDirection: 'rtl' });
    expect(item.props.allowFontScaling).not.toBe(false);
    expect(item.props.numberOfLines).toBeUndefined();
    expect(item.props.maxFontSizeMultiplier).toBeUndefined();
    expect(item.props.adjustsFontSizeToFit).not.toBe(true);
  }
});

it('announces each invoice outcome once, across refreshes and language changes', async () => {
  const view = await render(panel(f.grace));
  await view.rerender(panel(f.grace, { read: { ...reading(f.grace), validUntilMs: now + 60_000 } }));
  expect(announce()).toHaveBeenCalledTimes(1);
  expect(announce()).toHaveBeenLastCalledWith('Latest invoice: Grace period');
  await view.rerender(panel(null));
  await view.rerender(panel(f.grace));
  expect(announce()).toHaveBeenCalledTimes(1);
  await view.rerender(panel(f.earnings));
  expect(announce()).toHaveBeenCalledTimes(2);
  expect(announce()).toHaveBeenLastCalledWith('Latest invoice: Paid');
});

const review: Subscriptions.Statement = { ...f.grace, plan: 'review', actions: [], period: null, benefits: [],
  eligibleMinor: null, renewal: { ...f.grace.renewal!, pendingReconciliation: true },
  invoice: { ...f.grace.invoice!, review: true, eligibleMinor: null, shortfallMinor: null, actions: [] },
  invoices: [{ ...f.grace.invoice!, review: true, eligibleMinor: null, shortfallMinor: null, actions: [] }, f.grace.invoices[1]] };

it('says an unresolved amount is unconfirmed instead of showing zero', async () => {
  await render(panel(Subscriptions.Statement.parse(review)));
  expect(screen.getByText('Under review')).toBeTruthy();
  expect(screen.getByLabelText('Shortfall, Not confirmed')).toBeTruthy();
  expect(screen.getByLabelText('Available earnings now, Not confirmed')).toBeTruthy();
  expect(screen.getByText('The next renewal depends on a payment review.')).toBeTruthy();
});

const basic: Subscriptions.Statement = { ...f.grace, plan: 'basic', benefits: [], period: null, agreement: null, invoice: null,
  renewal: null, actions: ['quote'], payoutCycle: null, agreements: [], invoices: [], deductions: [], timeline: [] };

it('tells a maker on Basic there are no plan invoices without offering a plan', async () => {
  const view = await render(panel(Subscriptions.Statement.parse(basic)));
  expect(screen.getByText('No plan invoices.')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(JSON.stringify(view.toJSON())).not.toMatch(/Premium|19\.99|29\.99|offer/i);
});

const denied: [string, Partial<MakerPlanStatementProps>][] = [
  ['no statement permission', { allowed: { statement: false, prices: true } }],
  ['no price permission', { allowed: { statement: true, prices: false } }],
  ['missing permissions', { allowed: null }],
  ['a truthy but unreviewed permission', { allowed: { statement: 'yes' as never, prices: true } }],
  ['offline', { online: false }],
  ['signed out', { session: null }],
  ['expired session', { session: { ...session, expiresAtMs: now } }],
  ['invalid session expiry', { session: { ...session, expiresAtMs: NaN } }],
  ['a person who is not the owner', { session: { ...session, personId: f.owner.makerId } }],
  ['another maker', { session: { ...session, owner: { ...f.owner, makerId: f.owner.actorId } } }],
  ['another market', { session: { ...session, owner: { ...f.owner, marketId: f.owner.actorId } } }],
  ['a read from an earlier session', { read: reading(f.grace, Symbol()) }],
  ['an outdated read', { read: { ...reading(f.grace), validUntilMs: now } }],
  ['a different market clock', { timezone: 'Europe/London' }],
  ['an unknown market clock', { timezone: '' }],
  ['no read', { read: null }],
];
it.each(denied)('hides everything and stays silent for %s', async (_, props) => {
  await render(panel(f.grace, props));
  hidden();
  expect(announce()).not.toHaveBeenCalled();
});

it.each([
  ['a mismatched total', { ...f.earnings, deductions: [{ ...f.earnings.deductions[0], amountMinor: -1998 }] }],
  ['an unexpected field', { ...f.grace, prompt: 'untrusted' }],
  ['a summary in place of a statement', f.summary],
  ['missing data', null],
] as const)('hides %s', async (_, reply) => {
  await render(panel(reply));
  hidden();
});

it('removes the previous account in the same render that switches it', async () => {
  const view = await render(panel(f.grace));
  await view.rerender(panel(f.grace, { session: { ...session, scope: Symbol() } }));
  hidden();
  await view.rerender(panel(f.grace, { online: false }));
  hidden();
});

it('hides at the earliest of read, session and grace limits without another render', async () => {
  const deadline = Date.parse(f.grace.period!.endsAt);
  jest.setSystemTime(deadline - 5_000);
  const late = { session: { ...session, expiresAtMs: deadline + 600_000 },
    read: { ...reading(f.grace), validUntilMs: deadline + 20_000 } };
  await render(panel(f.grace, late));
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  await act(async () => { jest.advanceTimersByTime(5_000); });
  hidden();
});

it('still expires when the limit is further away than one native timer can hold', async () => {
  const far = 2 ** 31 + 60_000;
  jest.setSystemTime(Date.parse(f.grace.period!.endsAt) - far);
  const wide = { session: { ...session, expiresAtMs: now + 2 * far }, read: { ...reading(f.grace), validUntilMs: now + 2 * far } };
  await render(panel(f.grace, wide));
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  await act(async () => { jest.advanceTimersByTime(2 ** 31 - 1); });
  expect(screen.getByLabelText('Shortfall, $10.99')).toBeTruthy();
  await act(async () => { jest.advanceTimersByTime(60_001); });
  hidden();
});

const latest = (invoice: Subscriptions.InvoiceLine, rest: Partial<Subscriptions.Statement> = {}) => Subscriptions.Statement.parse({
  ...f.grace, invoice, invoices: [invoice, f.grace.invoices[1]], actions: [], eligibleMinor: null, ...rest });

it('does not call an unresolved payment paid or collected', async () => {
  await render(panel(latest(f.pending.invoice, { renewal: { ...f.grace.renewal!, pendingReconciliation: true } })));
  expect(screen.getByText('Payment not confirmed')).toBeTruthy();
  expect(screen.getByLabelText('Collected, $0.00')).toBeTruthy();
  expect(screen.queryByLabelText(/^Paid online|^Paid on|^Deducted/)).toBeNull();
});

it('reports a failed attempt while the same invoice stays open', async () => {
  const { invoice } = f.failed;
  await render(panel(latest(invoice, { eligibleMinor: invoice.currentRoute === 'earnings' ? invoice.eligibleMinor : null })));
  expect(screen.getByText('The last payment attempt failed.')).toBeTruthy();
  expect(screen.getByText('Grace period')).toBeTruthy();
});

it('describes a grant without a price schedule, renewal or tax', async () => {
  const { invoice, agreement } = f.grant.result;
  const granted = { ...invoice, status: 'grant' as const };
  const starts = Date.parse(invoice.startsAt);
  jest.setSystemTime(starts + 3_600_000);
  const statement = Subscriptions.Statement.parse({ ...f.grace, asOf: new Date(starts + 3_600_000).toISOString(),
    invoice: granted, invoices: [granted], agreement, agreements: [agreement], renewal: null, actions: [], deductions: [],
    timeline: [], nextCutoffAt: null, nextRunAt: null,
    period: { invoiceId: granted.invoiceId, kind: 'grant', startsAt: granted.startsAt, endsAt: granted.endsAt } });
  await render(panel(statement, { session: { ...session, expiresAtMs: starts + 7_200_000 },
    read: { ...reading(statement), validUntilMs: starts + 3_660_000 } }));
  expect(screen.getByText('Free grant')).toBeTruthy();
  expect(screen.getByLabelText('Amount billed, $0.00')).toBeTruthy();
  expect(screen.getByText('No renewal is scheduled.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Accepted terms' }));
  expect(screen.getByText('This grant ends without a charge.')).toBeTruthy();
  expect(screen.queryByLabelText(/Tax included|\$19\.99|\$29\.99/)).toBeNull();
});
