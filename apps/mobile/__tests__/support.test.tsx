import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  createApiClient, fixtureCase, fixtureGovernance, fixtureMissingItem, type CaseDetail, type Order,
} from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { Pressable, ScrollView } from 'react-native';
import { useApi } from '../src/api';
import { Home } from '../src/screens/Home';
import { MakerStatement } from '../src/screens/MakerStatement';
import { OrderDetail } from '../src/screens/OrderDetail';
import { CaseRecord } from '../src/support/CaseRecord';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

const buyer = { personId: 'buyer', token: 'buyer-test', displayName: 'Buyer' };
const maker = { personId: '00000000-0000-4000-8000-000000000011', token: 'maker-test', displayName: 'Maker' };
const { summary, intake, views, opened, acted } = fixtureCase();
const { notice } = fixtureGovernance();
const { receipt } = fixtureMissingItem();
const order: Order = {
  id: summary.orderId, sessionId: 's1', status: 'completed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
  maker: { id: '00000000-0000-4000-8000-000000000501', publicName: 'Demo Kitchen', locality: 'Maryland' }, method: 'pickup', currency: 'USD',
  items: [{ lineId: summary.lineIds[0], listingId: 'l1', listingVersionId: 'v1', title: 'Brownie tray', quantity: 4, unitPriceMinor: 1000, netMinor: 4000, ingredients: [], allergensDeclared: [], crossContact: [] }],
  totals: { netProductMinor: 4000, serviceFeeMinor: 240, deliveryMinor: 0, taxMinor: 240, totalMinor: 4480 },
  deadlines: { bufferEndsAt: '', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 3, createdAt: summary.openedAt, confirmedAt: null,
  completedAt: summary.handoffAt, nextActions: [], serverNow: summary.openedAt,
};
const orders = '/v1/orders/' + order.id;
const cases = '/v1/cases/' + summary.caseId;
const suspension = '/v1/makers/me/suspensions/' + notice.requestId;
const json = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
const button = (name: string | RegExp) => screen.queryByRole('button', { name }) ?? screen.findByRole('button', { name });
const press = async (name: string | RegExp) => fireEvent.press(await button(name));
const type = async (name: string, value: string) => fireEvent.changeText(await (screen.queryByLabelText(name) ?? screen.findByLabelText(name)), value);
const choose = async (role: 'checkbox' | 'radio', name: string | RegExp) =>
  fireEvent.press(screen.queryByRole(role, { name }) ?? await screen.findByRole(role, { name }));
// React Native exposes ScrollView through a lazy getter. Resolve its Jest
// preset dependencies during suite setup so the first OrderDetail render
// doesn't spend its interaction timeout transforming them on a cold cache.
void ScrollView;

const previous = process.env.EXPO_PUBLIC_API_URL;
beforeEach(() => { process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000'; jest.clearAllMocks(); });
afterEach(() => {
  if (previous === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = previous;
  jest.restoreAllMocks();
});

function setup(viewer: 'customer' | 'maker' = 'customer', locale: 'en' | 'ar' = 'en') {
  const writes: { path: string; key: string | null; body: object }[] = [];
  const routes: Record<string, () => Response | Promise<Response>> = {
    [orders]: () => json(order),
    [orders + '/cases']: () => json({ cases: [summary] }),
    [cases]: () => json(views[viewer]),
    [suspension]: () => json(notice),
    '/v1/makers/me': () => json({ id: order.maker.id, personId: maker.personId, marketId: MARKET.id }),
  };
  const client = createApiClient({
    baseUrl: 'http://localhost:3000', getToken: () => viewer === 'maker' ? maker.token : buyer.token,
    fetchImpl: async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === 'POST') writes.push({
        path, key: new Headers(init.headers).get('idempotency-key'), body: JSON.parse(String(init.body)),
      });
      return routes[(init?.method === 'POST' ? 'POST ' : '') + path]?.() ?? json({ error: { code: 'unexpected' } }, 404);
    },
  });
  const show = (ui = <OrderDetail orderId={order.id} viewer={viewer} />) => renderWithProviders(ui, {
    client, locale, session: viewer === 'maker' ? maker : buyer, mode: 'real', market: MARKET,
  });
  return { show, writes, routes };
}

it.each([
  { locale: 'en', viewer: 'customer', event: 'Refund obligation recorded · Staff', pending: 'Refund queued' },
  { locale: 'ar', viewer: 'maker', event: 'تم تسجيل التزام الاسترداد · الفريق', pending: 'الاسترداد في قائمة الانتظار' },
] as const)('labels the recorded obligation separately from settlement in $locale case history',
  async ({ locale, viewer, event, pending }) => {
    const view = views[viewer];
    const accepted = { version: 3, at: '2026-12-07T15:20:00.000Z', role: 'maker', action: 'accept' };
    const detail = { ...view, version: 4, status: 'verifying', deadlines: { ...summary.deadlines, objection: null },
      decision: { ...view.decision, makerResponse: 'accepted', settlement: 'due',
        owedRemedyId: '00000000-0000-4000-8000-000000000441' },
      events: [...view.events,
        viewer === 'maker' ? { ...accepted, details: { type: 'accept', expectedVersion: 2 } } : accepted,
        { version: 4, at: '2026-12-07T15:25:00.000Z', role: 'FIN', action: 'execute' }],
    };
    const client = fakeClient({ caseDetails: jest.fn().mockResolvedValue(detail) });
    await renderWithProviders(<CaseRecord order={order} viewer={viewer} caseId={summary.caseId}
      minVersion={4} onRefreshOrder={jest.fn()} />, {
      client, locale, session: viewer === 'customer' ? buyer : maker, mode: 'real', market: MARKET,
    });
    expect(await screen.findByText(pending)).toBeTruthy();
    expect(screen.getByText(event).props.accessibilityLanguage).toBe(locale);
    expect(screen.queryByText(/Refund settlement verified|تم التحقق من تسوية الاسترداد/)).toBeNull();
  });

it('does not show maker tools through a deep link to another maker', async () => {
  const { show, routes } = setup('maker');
  routes['/v1/makers/me'] = () => json({ id: notice.requestId, personId: maker.personId, marketId: MARKET.id });
  await show();
  await press('Order support');
  expect(await screen.findByText(/Unable to retrieve/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm missing items' })).toBeNull();
});

it('collects affected lines and valid opaque evidence, reuses a lost intake key and reads the returned case', async () => {
  const { show, routes, writes } = setup();
  routes[orders + '/cases'] = () => json({ cases: [] });
  routes['POST ' + orders + '/cases'] = () => {
    if (writes.length === 1) throw new Error('lost');
    return json(opened, 201);
  };
  await show();
  await press('Order support');
  await press('Report an issue');
  await choose('radio', 'Missing item');
  await choose('checkbox', /Brownie tray/);
  await type('Your statement', '  One tray was missing.  ');
  await press('Add evidence');
  await choose('radio', 'Photo');
  await type('Evidence reference', 'https://example.invalid');
  expect(await button('Send report')).toBeDisabled();
  await type('Evidence reference', 'synthetic_box');
  await press('Send report');
  await press('Retry same request');
  expect(await screen.findByText('One tray was missing.')).toBeTruthy();
  expect(writes).toEqual(Array(2).fill({ path: orders + '/cases', key: expect.any(String), body: intake }));
  expect(writes[1]).toEqual(writes[0]);
  expect(screen.queryByText(/packing record/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Object to decision' })).toBeNull();
});

it('keeps safety intake open before handoff and marks a late escalation without assigning blame', async () => {
  const { show, routes, writes } = setup('customer', 'ar');
  routes[orders] = () => json({ ...order, status: 'confirmed', completedAt: null });
  routes['POST ' + orders + '/cases'] = () => json({ ...opened, status: 'escalated', late: true });
  routes[cases] = () => json({ ...views.customer, ...opened, decision: null, pendingMinor: 0, late: true, issue: 'safety',
    status: 'escalated', handoffAt: null, deadlines: { ...summary.deadlines, objection: null }, events: [{ ...views.customer.events[0], details: undefined }] });
  await show();
  await press('دعم الطلب');
  await press('الإبلاغ عن مشكلة');
  await choose('radio', 'سلامة الغذاء أو الحساسية');
  await choose('checkbox', /Brownie tray/);
  await type('إفادتك', 'توجد مشكلة سلامة');
  await press('إرسال البلاغ');
  expect(await screen.findByText('أُحيل البلاغ إلى فريق السلامة')).toBeTruthy();
  expect(screen.getByText(/متأخر/)).toBeTruthy();
  expect(writes[0].body).toMatchObject({ issue: 'safety', lineIds: intake.lineIds });
});

it('shows the maker decision, sends a versioned objection and refreshes a joint review', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + cases + '/actions'] = () => {
    routes[cases] = () => json({ ...views.maker, ...acted, deadlines: { ...summary.deadlines, objection: null },
      decision: { ...views.maker.decision, makerResponse: 'objected' }, reviewMode: 'joint_reconsideration',
      events: [...views.maker.events, { version: 3, at: summary.openedAt, action: 'object', role: 'maker' }] });
    return json(acted);
  };
  await show();
  await press('Order support');
  await press(/Missing item/);
  expect(await screen.findByText(/Pending amount.*10\.60/)).toBeTruthy();
  expect(screen.queryByText('One tray was missing.')).toBeNull();
  await press('Object to decision');
  await type('Reason', 'Packing slip differs');
  await press('Send objection');
  expect(await screen.findByText('Joint reconsideration')).toBeTruthy();
  expect(writes[0]).toMatchObject({ path: cases + '/actions', body: { expectedVersion: 2, type: 'object', reason: 'Packing slip differs' } });
  expect(screen.queryByRole('button', { name: 'Accept decision' })).toBeNull();
});

it('requires explicit acceptance and never automatically replays it against changed terms', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + cases + '/actions'] = () => {
    routes[cases] = () => json({ ...views.maker, ...acted, deadlines: { ...summary.deadlines, objection: null },
      events: [...views.maker.events, { version: 3, at: summary.openedAt, action: 'appeal', role: 'customer' }] });
    return json({ error: { code: 'stale_case', version: 3 } }, 409);
  };
  await show();
  await press('Order support');
  await press(/Missing item/);
  await press('Accept decision');
  expect(writes).toHaveLength(0);
  await press('Confirm acceptance');
  expect(await screen.findByText(/case changed/i)).toBeTruthy();
  expect(await screen.findByText('Under review')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm acceptance' })).toBeNull();
  expect(writes.map(w => w.body)).toEqual([{ type: 'accept', expectedVersion: 2 }]);
});

it('submits a customer appeal on a reversal and distinguishes the original amount from pending', async () => {
  const { show, routes, writes } = setup('customer', 'ar');
  const reversed: CaseDetail<'customer'> = { ...views.customer, status: 'reversed', version: 3, pendingMinor: 0,
    decision: { ...views.customer.decision, reversed: true }, deadlines: { ...summary.deadlines, objection: null },
    events: [...views.customer.events, { version: 3, at: summary.openedAt, action: 'review', role: 'OWN', outcome: 'reverse' }] };
  routes[cases] = () => json(reversed);
  routes['POST ' + cases + '/actions'] = () => json({ ...acted, version: 4 });
  await show();
  await press('دعم الطلب');
  await press(/صنف مفقود/);
  expect(await screen.findByText(/المبلغ الأصلي/)).toBeTruthy();
  expect(screen.getByText(/المبلغ المعلّق/)).toBeTruthy();
  await press('استئناف القرار');
  await type('السبب', 'مراجعة السجل');
  await press('إرسال الاستئناف');
  await waitFor(() => expect(writes[0].body).toEqual({ type: 'appeal', reason: 'مراجعة السجل', expectedVersion: 3 }));
});

function SignOut() {
  const { setSession } = useApi();
  return <Pressable accessibilityRole="button" accessibilityLabel="Sign out" onPress={() => setSession(null)} />;
}
it('discards a late private response on sign out', async () => {
  const { show, routes } = setup();
  const late = deferred<Response>();
  const read = jest.fn(() => late.promise);
  routes[cases] = read;
  await show(<><SignOut /><OrderDetail orderId={order.id} /></>);
  await press('Order support');
  await press(/Missing item/);
  await waitFor(() => expect(read).toHaveBeenCalled());
  await press('Sign out');
  await act(async () => late.resolve(json(views.customer)));
  expect(screen.queryByText('One tray was missing.')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Order support' })).toBeNull();
});

it('links a completed maker statement to support and separates eligibility from bank arrival', async () => {
  const { show, routes } = setup('maker');
  routes['/v1/maker/statement'] = () => json({ currency: 'USD', adjustments: [], totals: {
    pendingMinor: 0, earnedMinor: 3360, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 3360,
  }, lines: [{ sellerOrderId: order.id, createdAt: order.createdAt, orderStatus: 'completed', productNetMinor: 4000,
    commissionMinor: 640, deliveryMinor: 0, makerPayableMinor: 3360, payableStatus: 'earned', payableMinor: 3360,
    eligibleAt: order.createdAt, providerRef: 'pi_fake_abc', earningReason: 'verified_handoff' }] });
  await show(<MakerStatement />);
  expect(await screen.findByText(/pi_fake_abc/)).toBeTruthy();
  expect(screen.getByText(/bank arrival/i)).toBeTruthy();
  await press('View order and cases');
  expect(jest.requireMock('expo-router').__router.push).toHaveBeenCalledWith({ pathname: '/maker/orders/[id]', params: { id: order.id } });
});

it('keeps one event and key across a lost partial refund and remount, without storing the token', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + orders + '/missing-items'] = () => {
    if (writes.length === 1) throw new Error('lost');
    return json(receipt);
  };
  await show();
  await press('Order support');
  await press('Confirm missing items');
  await choose('radio', /Brownie tray/);
  await type('Missing quantity', '١');
  await press('Review refund');
  expect(writes).toHaveLength(0);
  await press('Confirm refund owed');
  expect(await button('Retry same request')).toBeTruthy();
  const saved = JSON.stringify(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys()));
  expect(saved).not.toContain(maker.token);
  expect(saved).toContain(writes[0].key);
  await screen.unmount();
  await show();
  await press('Order support');
  await press('Confirm missing items');
  await press('Retry same request');
  expect(await screen.findByText(/refund owed.*11\.20/i)).toBeTruthy();
  expect(screen.getByText(/settlement is unverified/i)).toBeTruthy();
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].body).toEqual({ lineId: intake.lineIds[0], quantity: 1, eventId: expect.any(String) });
});

it('opens a maker notice by reference alongside delivery settings and refreshes after an appeal', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + notice.appealPath] = () => {
    routes[suspension] = () => json({ ...notice, status: 'pending', appeal: 'Review again', phase: 'joint_reconsideration', disagreement: true });
    return json({ requestId: notice.requestId, recorded: 'appeal' });
  };
  await show(<Home />);
  expect(await button('Delivery settings')).toBeTruthy();
  await press('Suspension notices');
  await type('Notice reference', notice.requestId);
  await press('View notice');
  expect(await screen.findByText(notice.reason)).toBeTruthy();
  expect(screen.getByText(/open orders/i)).toBeTruthy();
  await type('Your appeal', 'Review again');
  await press('Send appeal');
  expect(await screen.findByText('Joint reconsideration')).toBeTruthy();
  expect(screen.getByText(/disagree/i)).toBeTruthy();
  expect(writes[0]).toMatchObject({ path: notice.appealPath, body: { statement: 'Review again' } });
  expect(screen.queryByRole('button', { name: 'Send appeal' })).toBeNull();
});

it('sends a maker statement with record evidence and no private customer details', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + cases + '/actions'] = () => {
    routes[cases] = () => json({ ...views.maker, version: 3,
      events: [...views.maker.events, { version: 3, at: summary.openedAt, action: 'statement', role: 'maker', details: writes[0].body }] });
    return json({ ...opened, status: 'awaiting_maker', version: 3 });
  };
  await show();
  await press('Order support');
  await press(/Missing item/);
  await press('Add a statement');
  await type('Your statement', 'Check the kitchen log.');
  await press('Add evidence');
  await choose('radio', 'Record');
  await type('Evidence reference', 'log_07');
  await press('Send statement');
  expect(await screen.findByText('Check the kitchen log.')).toBeTruthy();
  expect(writes[0].body).toEqual({ type: 'statement', statement: 'Check the kitchen log.', expectedVersion: 2,
    evidence: [{ kind: 'record', reference: 'log_07' }] });
  expect(screen.queryByText(/One tray was missing/)).toBeNull();
});

it.each(['staff', 'another order'] as const)('rejects case details from %s without exposing their statements', async source => {
  const { show, routes } = setup();
  routes[cases] = () => json(source === 'staff' ? views.staff : { ...views.customer, orderId: fixtureMissingItem().orderId });
  await show();
  await press('Order support');
  await press(/Missing item/);
  expect(await screen.findByText(/Unable to retrieve/)).toBeTruthy();
  expect(screen.queryByText('One tray was missing.')).toBeNull();
  expect(screen.queryByText(/packing record/)).toBeNull();
});

it('shows a verified linked settlement distinctly from a case decision and never offers maker-only actions to a buyer', async () => {
  const { show, routes } = setup();
  routes[cases] = () => json({ ...views.customer, status: 'closed', pendingMinor: 0, deadlines: { ...summary.deadlines, objection: null },
    decision: { outcome: 'owed', amountMinor: 1120, reversed: false, owedRemedyId: receipt.owedRemedyId, settlement: 'settled' },
    events: [views.customer.events[0], { ...views.customer.events[1], outcome: 'owed' }] });
  await show();
  await press('Order support');
  expect(screen.queryByRole('button', { name: 'Confirm missing items' })).toBeNull();
  await press(/Missing item/);
  expect(await screen.findByText('Refund settlement verified')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Add a statement' })).toBeNull();
  expect(await button('Appeal decision')).toBeTruthy();
});

it('sends whole-line confirmation without a price, amount, quantity or event ID', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + orders + '/missing-items'] = () => json(fixtureMissingItem().wholeReceipt);
  await show();
  await press('Order support');
  await press('Confirm missing items');
  await choose('radio', /Brownie tray/);
  await type('Missing quantity', '5');
  expect(await button('Review refund')).toBeDisabled();
  await type('Missing quantity', '4');
  await press('Review refund');
  await press('Confirm refund owed');
  expect(await screen.findByText(/refund owed.*44\.80/i)).toBeTruthy();
  expect(writes.map(w => w.body)).toEqual([{ lineId: intake.lineIds[0] }]);
});

it('does not send a refund when native storage fails', async () => {
  const { show, writes } = setup('maker');
  await show();
  await press('Order support');
  await press('Confirm missing items');
  await choose('radio', /Brownie tray/);
  await type('Missing quantity', '2');
  await press('Review refund');
  jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('unavailable'));
  await press('Confirm refund owed');
  expect(await screen.findByText(/Could not verify the result/)).toBeTruthy();
  expect(writes).toEqual([]);
});

it('allows an Arabic response to a proposal before any suspension takes effect', async () => {
  const { show, routes, writes } = setup('maker', 'ar');
  const pending = { ...notice, status: 'pending', effect: 'unchanged', response: null, appealBy: null };
  routes[suspension] = () => json(pending);
  routes['POST ' + notice.responsePath] = () => {
    routes[suspension] = () => json({ ...pending, response: 'مراجعة تجريبية' });
    return json({ requestId: notice.requestId, recorded: 'response' });
  };
  await show(<Home />);
  await press('إشعارات الإيقاف');
  await type('مرجع الإشعار', notice.requestId);
  await press('عرض الإشعار');
  expect(await screen.findByText(/لا يقيّد هذا الإشعار/)).toBeTruthy();
  await type('ردّك', 'مراجعة تجريبية');
  await press('إرسال الرد');
  expect(await screen.findByText(/مراجعة تجريبية/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'إرسال الاستئناف' })).toBeNull();
  expect(writes[0]).toMatchObject({ path: notice.responsePath, body: { statement: 'مراجعة تجريبية' } });
});

it('reports a suspension deadline refusal after refreshing the unchanged notice', async () => {
  const { show, routes, writes } = setup('maker');
  routes['POST ' + notice.appealPath] = () => json({ error: { code: 'appeal_closed' } }, 409);
  await show(<Home />);
  await press('Suspension notices');
  await type('Notice reference', notice.requestId);
  await press('View notice');
  await type('Your appeal', 'Review again');
  await press('Send appeal');
  expect(await screen.findByText(/not recorded.*deadline/i)).toBeTruthy();
  expect(writes).toHaveLength(1);
});

it('keeps objections available during review until the maker responds', async () => {
  const { show, routes } = setup('maker');
  routes[cases] = () => json({ ...views.maker, ...acted, deadlines: { ...summary.deadlines, objection: null },
    events: [...views.maker.events, { version: 3, at: summary.openedAt, action: 'appeal', role: 'customer' }] });
  await show();
  await press('Order support');
  await press(/Missing item/);
  expect(await button('Object to decision')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Accept decision' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Appeal decision' })).toBeNull();
});

describe('missing-item corrections after a definitive refusal', () => {
  const route = 'POST ' + orders + '/missing-items';
  const second = { ...order.items[0], lineId: fixtureMissingItem().partial.lineId, title: 'Cookie box', quantity: 1 };
  async function openRefund() {
    await press('Order support');
    await press('Confirm missing items');
  }
  async function confirm(quantity: string, title = /Brownie tray/) {
    await choose('radio', title);
    await type('Missing quantity', quantity);
    await press('Review refund');
    await press('Confirm refund owed');
  }

  it('allows a lower quantity with a fresh key and event after exceeds_refundable and remount', async () => {
    const { show, routes, writes } = setup('maker');
    routes[route] = () => writes.length === 1
      ? json({ error: { code: 'exceeds_refundable', refundableMinor: 1200 } }, 409) : json(receipt);
    await show();
    await openRefund();
    await confirm('2');
    await screen.unmount();
    await show();
    await openRefund();
    await confirm('1');
    expect(await screen.findByText(/refund owed.*11\.20/i)).toBeTruthy();
    expect(writes).toHaveLength(2);
    expect(writes[1].key).not.toBe(writes[0].key);
    expect(writes[1].body).toEqual({ lineId: intake.lineIds[0], quantity: 1, eventId: expect.any(String) });
    expect(writes[1].body).not.toMatchObject({ eventId: (writes[0].body as { eventId: string }).eventId });
  });

  it('permits a whole line on another item after partial_refund_fake_only', async () => {
    const { show, routes, writes } = setup('maker');
    routes[orders] = () => json({ ...order, items: [...order.items, second] });
    routes[route] = () => writes.length === 1
      ? json({ error: { code: 'partial_refund_fake_only' } }, 409) : json(fixtureMissingItem().wholeReceipt);
    await show();
    await openRefund();
    await confirm('2');
    expect(await screen.findByText(/Partial refunds are unavailable/)).toBeTruthy();
    await confirm('1', /Cookie box/);
    expect(await screen.findByText(/refund owed.*44\.80/i)).toBeTruthy();
    expect(writes[1].body).toEqual({ lineId: second.lineId });
    expect(writes[1].key).not.toBe(writes[0].key);
  });

  it('preserves the previous receipt after a lost reply, remount and definitive refusal of a second event', async () => {
    const { show, routes, writes } = setup('maker');
    routes[route] = () => {
      if (writes.length === 1) return json(receipt);
      if (writes.length === 2) throw new Error('lost');
      return json({ error: { code: 'exceeds_refundable' } }, 409);
    };
    await show();
    await openRefund();
    await confirm('1');
    await press('Confirm another missing item');
    await confirm('2');
    expect(await button('Retry same request')).toBeTruthy();
    await screen.unmount();
    await show();
    await openRefund();
    await press('Retry same request');
    expect(await screen.findByText(new RegExp(receipt.refundId))).toBeTruthy();
    expect(await button('Confirm another missing item')).toBeTruthy();
    expect(writes[2]).toEqual(writes[1]);
  });

  it.each([401, 403, 503])('keeps a lost response bound to the original key and event after a %s retry', async status => {
    const { show, routes, writes } = setup('maker');
    routes[route] = () => {
      if (writes.length === 1) throw new Error('lost accepted reply');
      if (writes.length === 2) return json({ error: { code: status === 401 ? 'unauthenticated' : 'exceeds_refundable' } }, status);
      return json(receipt);
    };
    await show();
    await openRefund();
    await confirm('1');
    await press('Retry same request');
    await screen.unmount();
    await show();
    await openRefund();
    await press('Retry same request');
    expect(await screen.findByText(/refund owed.*11\.20/i)).toBeTruthy();
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
  });

  it.each([400, 422])('preserves the refund event after a lost reply and invalid_request HTTP %i before lookup', async status => {
    const { show, routes, writes } = setup('maker');
    routes[route] = () => {
      if (writes.length === 1) throw new Error('lost accepted reply');
      if (writes.length === 2) return json({ error: { code: 'invalid_request' } }, status);
      return json(receipt);
    };
    await show();
    await openRefund();
    await confirm('1');
    await press('Retry same request');
    await waitFor(() => expect(writes).toHaveLength(2));
    await screen.unmount();
    await show();
    await openRefund();
    expect(await button('Retry same request')).toBeTruthy();
    expect(screen.queryByRole('radio', { name: /Brownie tray/ })).toBeNull();
    await press('Retry same request');
    expect(await screen.findByText(new RegExp(receipt.refundId))).toBeTruthy();
    expect(writes[0].key).toEqual(expect.any(String));
    expect(writes[0].body).toEqual({ lineId: intake.lineIds[0], quantity: 1, eventId: expect.any(String) });
    expect(writes).toEqual([writes[0], writes[0], writes[0]]);
  });

  it('refreshes a remount after an in-flight refusal without automatically repeating the request', async () => {
    const { show, routes, writes } = setup('maker');
    const result = deferred<Response>();
    routes[route] = () => result.promise;
    await show();
    await openRefund();
    await confirm('2');
    await waitFor(() => expect(writes).toHaveLength(1));
    await screen.unmount();
    await show();
    await openRefund();
    await act(async () => result.resolve(json({ error: { code: 'exceeds_refundable' } }, 409)));
    expect(await screen.findByRole('radio', { name: /Brownie tray/ })).toBeTruthy();
    expect(writes).toHaveLength(1);
  });
});

it.each([200, 409])('does not overwrite a newer saved claim after a late HTTP %s response', async status => {
  const { show, routes, writes } = setup('maker');
  const result = deferred<Response>();
  routes['POST ' + orders + '/missing-items'] = () => result.promise;
  await show();
  await press('Order support');
  await press('Confirm missing items');
  await choose('radio', /Brownie tray/);
  await type('Missing quantity', '1');
  await press('Review refund');
  await press('Confirm refund owed');
  await waitFor(() => expect(writes).toHaveLength(1));
  const scope = (await AsyncStorage.getAllKeys()).find(key => key.includes('sah.missing.v1'))!;
  const replacement = JSON.stringify({ scope, key: '00000000-0000-4000-8000-000000000981',
    claim: { lineId: intake.lineIds[0], quantity: 2, eventId: '00000000-0000-4000-8000-000000000982' } });
  await AsyncStorage.setItem(scope, replacement);
  await act(async () => result.resolve(status === 200 ? json(receipt) : json({ error: { code: 'exceeds_refundable' } }, 409)));
  expect(await screen.findByText(/Another screen updated/)).toBeTruthy();
  expect(await AsyncStorage.getItem(scope)).toBe(replacement);
  expect(writes).toHaveLength(1);
});
