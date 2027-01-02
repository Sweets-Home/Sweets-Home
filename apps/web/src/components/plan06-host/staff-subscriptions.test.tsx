import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { subscriptionFixtures as f } from '@sah/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocaleProvider } from '../../lib/locale';
import { subscriptionScreens } from '../../lib/subscription-flag';

const api = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('../../lib/api', () => ({ useApi: () => api.value }));
vi.mock('../plan06-staff-offers/OfferDesk', () => ({ OfferDesk: (p: object) => <pre data-testid="offers">{JSON.stringify(p)}</pre> }));
vi.mock('../plan06-staff/subscription-cases', () => ({ SubscriptionCases: (p: object) => <pre data-testid="cases">{JSON.stringify(p)}</pre> }));
vi.mock('../plan06-manage/PlanManager', () => ({ PlanManager: () => <p>plan manager</p> }));
vi.mock('../OpsConsole', () => ({ OpsConsole: () => <p>console</p> }));
vi.mock('../plan05/Policy', () => ({ StaffDesk: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
vi.mock('../order', () => ({ MakerQueuePage: () => <p>queue</p> }));
vi.mock('../plan05/Trust', () => ({ MakerTrustPanel: () => null }));
vi.mock('../plan05/Share', () => ({ Share: () => null }));
import OpsPage from '../../app/[locale]/ops/page';
import MakerPage from '../../app/[locale]/maker/page';
import { StaffSubscriptions } from './StaffSubscriptions';

const { marketId, makerId } = f.owner;
type Grant = { role: string; marketId: string | null; expiresAt: string | null };
const grant = (role: string, scope: string | null = marketId, expiresAt: string | null = null): Grant => ({ role, marketId: scope, expiresAt });
function signIn(...grants: Grant[]) {
  api.value = { restoring: false, marketId, market: { id: marketId, name: 'Maryland' }, person: { personId: f.approver.actorId, grants } };
}
const ui = (locale: 'en' | 'ar' = 'en') => <LocaleProvider locale={locale}><StaffSubscriptions/></LocaleProvider>;
const options = (name: string) => [...screen.getByRole<HTMLSelectElement>('combobox', { name }).options].map(o => o.text);
const shown = (id: string) => JSON.parse(screen.getByTestId(id).textContent!).selection;
const on = { NODE_ENV: 'development', SAH_WEB_BACKEND: 'real', SAH_WEB_API_URL: 'http://127.0.0.1:4000', SAH_WEB_MARKET_ID: marketId, SAH_WEB_SUBSCRIPTIONS: 'sandbox-v1' };

beforeEach(() => signIn(grant('OWN', null), grant('FIN')));
afterEach(() => vi.unstubAllEnvs());

describe('P06-19B4 · the switch', () => {
  it.each([['no flag', { SAH_WEB_SUBSCRIPTIONS: undefined }], ['another value', { SAH_WEB_SUBSCRIPTIONS: 'true' }],
    ['a production build', { NODE_ENV: 'production' }], ['fixture mode', { SAH_WEB_BACKEND: 'fixture' }],
    ['a remote API', { SAH_WEB_API_URL: 'https://api.example.com' }]])('leaves both pages as they were with %s', (_name, change) => {
    for (const [key, value] of Object.entries({ ...on, ...change })) vi.stubEnv(key, value);
    expect(subscriptionScreens(process.env)).toBe(false);
    render(<LocaleProvider locale="en"><OpsPage/><MakerPage/></LocaleProvider>);
    expect(screen.getByText('console')).toBeTruthy();
    expect(screen.getByText('queue')).toBeTruthy();
    expect(screen.queryByText('Maker subscriptions')).toBeNull();
    expect(screen.queryByText('plan manager')).toBeNull();
  });
  it('adds the screens below the existing work when it is set', () => {
    for (const [key, value] of Object.entries(on)) vi.stubEnv(key, value);
    render(<LocaleProvider locale="en"><OpsPage/><MakerPage/></LocaleProvider>);
    expect(screen.getByRole('heading', { name: 'Maker subscriptions' })).toBeTruthy();
    expect(screen.getByText('plan manager')).toBeTruthy();
  });
});

describe('P06-19B4 · staff choices', () => {
  it('opens nothing until a full maker ID is given, and closes it when the choice changes', async () => {
    const user = userEvent.setup();
    render(ui());
    expect(options('Task')).toEqual(['Decide offers (Owner)', 'Payment exceptions (Finance)']);
    await user.type(screen.getByRole('textbox', { name: 'Maker ID' }), 'maker-1');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByRole('alert').textContent).toBe('Enter the full maker ID.');
    expect(screen.queryByTestId('offers')).toBeNull();
    await user.clear(screen.getByRole('textbox', { name: 'Maker ID' }));
    await user.type(screen.getByRole('textbox', { name: 'Maker ID' }), ` ${makerId.toUpperCase()}`);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(shown('offers')).toEqual({ role: 'OWN', marketId, makerId });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Task' }), 'FIN');
    expect(screen.queryByTestId('offers')).toBeNull();
    expect(screen.queryByTestId('cases')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(shown('cases')).toEqual({ role: 'FIN', makerId });
  });

  it('opens a market or all-market audience only for the grant that covers it', async () => {
    const user = userEvent.setup();
    const view = render(ui());
    await user.selectOptions(screen.getByRole('combobox', { name: 'Applies to' }), 'all');
    expect(screen.queryByRole('textbox')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(shown('offers')).toEqual({ role: 'OWN', marketId: null, makerId: null });
    signIn(grant('ADM'));
    view.rerender(ui());
    expect(screen.queryByTestId('offers')).toBeNull();
    expect(options('Applies to')).toEqual(['One maker', 'Maryland']);
    await user.selectOptions(screen.getByRole('combobox', { name: 'Applies to' }), 'market');
    await user.click(screen.getByRole('button', { name: 'Open' }));
    expect(shown('offers')).toEqual({ role: 'ADM', marketId, makerId: null });
  });

  it('drops an open screen when the account or market changes', async () => {
    const user = userEvent.setup();
    const view = render(ui());
    await user.type(screen.getByRole('textbox', { name: 'Maker ID' }), makerId);
    await user.click(screen.getByRole('button', { name: 'Open' }));
    api.value = { ...api.value, person: { personId: f.owner.actorId, grants: [grant('OWN', null)] } };
    view.rerender(ui());
    expect(screen.queryByTestId('offers')).toBeNull();
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Maker ID' }).value).toBe('');
  });

  it.each([['a market-only Owner', grant('OWN')], ['an expired grant', grant('FIN', null, '2020-01-01T00:00:00Z')],
    ['another market', grant('SUP', '00000000-0000-4000-8000-000000009999')], ['an unrelated role', grant('OPS')]])('shows nothing to %s', (_name, held) => {
    signIn(held);
    expect(render(ui()).container.textContent).toBe('');
  });

  it('reads in Arabic', () => {
    signIn(grant('SUP'));
    render(ui('ar'));
    expect(screen.getByRole('heading', { name: 'اشتراكات الصنّاع' })).toBeTruthy();
    expect(options('المهمة')).toEqual(['سجل الخطة (الدعم)']);
  });
});
