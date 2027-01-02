import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Subscriptions, subscriptionFixtures as f } from '@sah/contracts';
import { LocaleProvider } from '../../lib/locale';
import { OfferReview } from './OfferReview';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));

const { makerId, marketId, actorId } = f.owner;
const session = vi.fn(() => true);
const other = '00000000-0000-4000-8000-000000009999';
const signedIn = () => ({ restoring: false, person: { personId: actorId }, ownedMaker: { id: makerId, personId: actorId, marketId },
  market: { id: marketId, timezone: 'America/New_York', currency: 'USD', currencyExponent: 2 }, marketId, isSessionCurrent: session });
const start = Date.parse('2030-06-01T12:00:00.000Z'); // The device clock is deliberately far from the server clock.
const onAccept = vi.fn(async (_view: Subscriptions.QuoteView, _decision: Subscriptions.Accept) => {});

beforeEach(() => {
  vi.useFakeTimers({ now: start, shouldAdvanceTime: true });
  session.mockReturnValue(true);
  onAccept.mockReset().mockResolvedValue(undefined);
  api.value = signedIn();
});
afterEach(() => { vi.useRealTimers(); });

function review(view: unknown = f.quote, locale: 'en' | 'ar' = 'en', read = {}) {
  return <LocaleProvider locale={locale}>
    <OfferReview read={{ view, startedAtMs: start, isSessionCurrent: session, ...read }} onAccept={onAccept}/>
  </LocaleProvider>;
}
const user = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
const box = () => screen.getByRole<HTMLInputElement>('checkbox');
const button = () => screen.getByRole<HTMLButtonElement>('button');
const value = (label: string) => screen.getByText(label).nextElementSibling!.textContent;

it('shows free Basic beside the price now, the whole schedule and the exact dates', () => {
  render(review());
  const basic = within(screen.getByRole('region', { name: 'Basic' }));
  expect(basic.getByText('Free')).toBeTruthy();
  expect(value('Price now')).toContain('$19.99');
  expect(value('Paid coverage')).toMatch(/Jan 1, 2027.*00:00.*UTC-05:00.*Feb 1, 2027.*00:00.*UTC-05:00/);
  const schedule = within(screen.getByRole('list', { name: 'Monthly prices if you choose to renew' })).getAllByRole('listitem');
  expect(schedule.map(item => item.textContent)).toEqual([
    expect.stringMatching(/Feb 1, 2027.*UTC-05:00.*\$19\.99/), expect.stringMatching(/Mar 1, 2027.*UTC-05:00.*\$19\.99/),
    expect.stringMatching(/Apr 1, 2027.*UTC-04:00.*\$29\.99/)]);
  expect(screen.getByText(/does not renew unless you choose/)).toBeTruthy();
});

it('preselects nothing and needs an explicit choice before the button works', async () => {
  const u = user();
  render(review());
  expect(box().checked).toBe(false);
  expect(button().disabled).toBe(true);
  await u.click(box());
  await u.click(button());
  expect(onAccept).toHaveBeenCalledExactlyOnceWith(f.quote, { accepted: true, route: 'website' });
});

it('works from the keyboard and sends one decision for repeated activation', async () => {
  const u = user();
  let finish = () => {};
  onAccept.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  render(review());
  await u.tab();
  expect(document.activeElement).toBe(box());
  await u.keyboard(' ');
  await u.tab();
  expect(document.activeElement).toBe(button());
  await u.dblClick(button());
  await u.keyboard('{Enter}');
  expect(onAccept).toHaveBeenCalledTimes(1);
  await act(async () => finish());
  expect(screen.getByRole('status').textContent).toBe('Your choice was sent. Check your plan for the confirmed result.');
  expect(screen.queryByRole('button')).toBeNull();
});

it('does not claim success or allow a second try after a lost reply', async () => {
  const u = user();
  onAccept.mockRejectedValue(new Error('provider reference 123'));
  const view = render(review());
  await u.click(box());
  await u.click(button());
  const text = (await screen.findByRole('alert')).textContent!;
  expect(text).toBe('The result is not confirmed. Check your plan before you try again.');
  expect(view.container.textContent).not.toContain('123');
  expect(screen.queryByRole('button')).toBeNull();
  view.rerender(review({ ...f.quote }));
  expect(screen.queryByRole('button')).toBeNull();
});

it('accepts a dated grant without a charge, schedule or renewal', async () => {
  const u = user();
  render(review(f.grant.view));
  expect(value('Price now')).toContain('$0.00');
  expect(value('Free access')).toMatch(/Feb 1, 2027.*Mar 1, 2027/);
  expect(screen.getByText('Free access ends on the date shown. You are not charged.')).toBeTruthy();
  expect(screen.queryByRole('list', { name: /Monthly prices/ })).toBeNull();
  await u.click(box());
  await u.click(button());
  expect(onAccept).toHaveBeenCalledExactlyOnceWith(f.grant.view, { accepted: true, route: 'grant' });
});

it('uses the regular price alone when no introductory price applies', () => {
  const { container } = render(review(f.reactivation.view));
  expect(value('Price now')).toContain('$29.99');
  expect(container.textContent).not.toContain('19.99');
});

it('closes the offer by elapsed server time, whatever the device clock says', async () => {
  const u = user();
  render(review());
  await u.click(box());
  const life = Date.parse(f.quote.quote.expiresAt) - Date.parse(f.quote.asOf);
  await act(async () => { vi.setSystemTime(start); vi.advanceTimersByTime(life); });
  expect(screen.getByRole('status').textContent).toBe('This offer review has expired. Ask for a new one.');
  expect(screen.queryByRole('button')).toBeNull();
  expect(onAccept).not.toHaveBeenCalled();
});

it('needs a new offer review when the language changes, because consent is given in one language', async () => {
  const u = user();
  const view = render(review());
  await u.click(box());
  view.rerender(review(f.quote, 'ar'));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('status').textContent).toBe('اطلب مراجعة جديدة للعرض بهذه اللغة.');
  view.rerender(review());
  expect(box().checked).toBe(false);
});

it('clears the choice when the offer changes', async () => {
  const u = user();
  const view = render(review());
  await u.click(box());
  view.rerender(review(f.reactivation.view));
  expect(box().checked).toBe(false);
});

it('renders Arabic terms and consent', () => {
  const view = { ...f.quote, quote: { ...f.quote.quote, locale: 'ar' } };
  const { container } = render(review(view, 'ar'));
  expect(screen.getByRole('region', { name: 'الخطة الأساسية' })).toBeTruthy();
  expect(container.querySelector('section')?.dir).toBe('rtl');
  expect(container.textContent).not.toMatch(/Premium|Basic|Price|undefined/);
  expect(box().checked).toBe(false);
});

it('says when there is no Premium offer and keeps Basic', () => {
  const quote = { ...f.quote.quote, premium: null };
  render(review({ ...f.quote, quote }));
  expect(screen.getByRole('region', { name: 'Basic' })).toBeTruthy();
  expect(screen.getByText('No Premium offer is available now.')).toBeTruthy();
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it.each([
  ['signed out', { person: null }], ['restoring', { restoring: true }], ['no maker', { ownedMaker: null }],
  ['another person', { person: { personId: other } }], ['another market', { marketId: other }],
  ['another maker', { ownedMaker: { id: other, personId: actorId, marketId } }],
  ['a new session', { isSessionCurrent: () => true }],
])('shows nothing for %s', (_, change) => {
  api.value = { ...signedIn(), ...change };
  const { container } = render(review());
  expect(container.textContent).toBe('');
});

it.each([
  ['a changed total', { ...f.quote, quote: { ...f.quote.quote, premium: { ...f.quote.quote.premium!, dueNow: { amountMinor: 1, taxMinor: 0, totalMinor: 1 } } } }],
  ['an extra field', { ...f.quote, prompt: 'x' }], ['a missing offer', null],
])('does not show or accept %s', (_, view) => {
  render(review(view));
  expect(screen.getByRole('status').textContent).toBe('This offer could not be shown.');
  expect(screen.queryByRole('checkbox')).toBeNull();
});

it('rechecks the session at the moment of acceptance', async () => {
  const u = user();
  render(review());
  await u.click(box());
  session.mockReturnValue(false);
  await u.click(button());
  expect(onAccept).not.toHaveBeenCalled();
});

it('keeps an unconfirmed result closed across a language change and a newer offer', async () => {
  const u = user();
  onAccept.mockRejectedValue(new Error('lost'));
  const view = render(review());
  await u.click(box());
  await u.click(button());
  await screen.findByRole('alert');
  view.rerender(review(f.quote, 'ar'));
  view.rerender(review());
  expect(screen.queryByRole('checkbox')).toBeNull();
  view.rerender(review(f.reactivation.view));
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getByRole('alert')).toBeTruthy();
});

it('sends one decision when two submits arrive before the page updates', async () => {
  const u = user();
  const { container } = render(review());
  await u.click(box());
  const form = container.querySelector('form')!;
  await act(async () => { fireEvent.submit(form); fireEvent.submit(form); });
  expect(onAccept).toHaveBeenCalledTimes(1);
});

it('says that a paid month starts at payment, and that a grant keeps its dates', () => {
  const view = render(review());
  expect(screen.getByText('Your month starts when you pay, so these times may be a little later. The dates and prices will not change without a new review.')).toBeTruthy();
  view.rerender(review({ ...f.quote, quote: { ...f.quote.quote, locale: 'ar' } }, 'ar'));
  expect(screen.getByText(/يبدأ شهرك عند الدفع/)).toBeTruthy();
  const terms = { ...f.quote.quote.premium! };
  view.unmount();
  const grant = Subscriptions.QuoteView.parse({ ...f.quote, quote: { ...f.quote.quote, premium: { ...terms, kind: 'grant', scope: 'maker', offerClosesAt: '2027-01-20T05:00:00.000Z',
    dueNow: { amountMinor: 0, taxMinor: 0, totalMinor: 0 }, anchor: { ...terms.anchor, startsAt: '2027-02-01T05:00:00.000Z', anchorLocal: '2027-02-01T00:00:00.000' },
    coverage: { startsAt: '2027-02-01T05:00:00.000Z', endsAt: '2027-03-01T05:00:00.000Z' }, introEndsAt: null, nextRenewal: null,
    firstFullPriceRenewal: null, schedule: [], frequency: null, initialFunding: null, renewalOptions: [] } } });
  render(review(grant));
  expect(screen.getByText(/You are not charged/)).toBeTruthy();
  expect(screen.queryByText(/starts when you pay/)).toBeNull();
});
