import { ApiError, type Order } from '@sah/contracts';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { CodeEntry } from '../src/components/CodeEntry';
import { MakerCancelConfirm } from '../src/components/MakerCancelConfirm';
import { MakerQueue } from '../src/screens/MakerQueue';
import { MakerStatement } from '../src/screens/MakerStatement';
import { OrderDetail } from '../src/screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const maker = { personId: 'p-maker', token: 'fixture-test-token', displayName: 'Maker A' };

const pending: Order = {
  id: 'o1', sessionId: 's1', status: 'maker_pending', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD',
  items: [{ lineId: 'i1', listingId: 'l1', listingVersionId: 'v1', title: 'Brownie tray', quantity: 1, unitPriceMinor: 2000, netMinor: 2000, ingredients: [], allergensDeclared: ['wheat'], crossContact: [] }],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120, commissionMinor: 320, makerPayableMinor: 1680 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: '2026-12-07T15:35:00.000Z', retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 2, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['accept', 'decline'], serverNow: '2026-12-07T15:05:00.000Z',
};
const confirmed: Order = { ...pending, status: 'confirmed', paymentStatus: 'succeeded', version: 4, nextActions: ['enter_handoff_code', 'confirm_handoff', 'maker_cancel'] };

function render(ui: React.ReactElement, client = fakeClient()) {
  return renderWithProviders(ui, { client, session: maker, market: MARKET });
}

beforeEach(() => { jest.clearAllMocks(); });

describe('maker queue', () => {
  it('accepts a released request with its current version', async () => {
    const accept = jest.fn(async () => ({ operationId: 'op1', operationUrl: '/v1/operations/op1', order: { ...pending, status: 'accepted' as const, nextActions: [] } }));
    await render(<MakerQueue />, fakeClient({ makerQueue: jest.fn(async () => ({ orders: [pending] })), accept }));
    expect(await screen.findByText('New request')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(accept).toHaveBeenCalledWith('o1', 2));
  });

  it('declines only after a reason, with the current version', async () => {
    const decline = jest.fn(async () => ({ ...pending, status: 'declined' as const, nextActions: [] }));
    await render(<MakerQueue />, fakeClient({ makerQueue: jest.fn(async () => ({ orders: [pending] })), decline }));
    await fireEvent.press(await screen.findByRole('button', { name: 'Decline' }));
    const send = screen.getByRole('button', { name: 'Decline this request' });
    expect(send.props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText('Reason'), 'Oven broke');
    await fireEvent.press(screen.getByRole('button', { name: 'Decline this request' }));
    await waitFor(() => expect(decline).toHaveBeenCalledWith('o1', 2, 'Oven broke'));
  });

  it('opens a request from the queue', async () => {
    await render(<MakerQueue />, fakeClient({ makerQueue: jest.fn(async () => ({ orders: [pending] })) }));
    await fireEvent.press(await screen.findByRole('button', { name: /Open Brownie tray/ }));
    expect(router.push).toHaveBeenCalledWith({ pathname: '/maker/orders/[id]', params: { id: 'o1' } });
  });
});

describe('pickup code', () => {
  it('shows attempts left after a wrong pickup code', async () => {
    const submitCode = jest.fn(async () => { throw new ApiError(422, 'invalid_code', { remainingAttempts: 4 }); });
    await render(<CodeEntry orderId="o1" onDone={jest.fn()} />, fakeClient({ submitCode }));
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '000000');
    await fireEvent.press(screen.getByRole('button', { name: 'Complete pickup' }));
    expect(await screen.findByText('That code is not right.')).toBeTruthy();
    expect(screen.getByText('4 attempts left')).toBeTruthy();
  });

  // F-A10-02 (docs/delivery/qa/a10-recheck-2026-12-03.md): checklist row 11 expects the lock message after five wrong codes.
  it('shows the lock message and disables Complete pickup when no attempts are left', async () => {
    const submitCode = jest.fn(async () => { throw new ApiError(422, 'invalid_code', { remainingAttempts: 0 }); });
    await render(<CodeEntry orderId="o1" onDone={jest.fn()} />, fakeClient({ submitCode }));
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '000000');
    await fireEvent.press(screen.getByRole('button', { name: 'Complete pickup' }));
    expect(await screen.findByText('Too many attempts. Try again later.')).toBeTruthy();
    expect(screen.queryByText('0 attempts left')).toBeNull();
    expect(screen.getByRole('button', { name: 'Complete pickup' }).props.accessibilityState.disabled).toBe(true);
  });

  it('disables Complete pickup while locked and allows a new code to be tried', async () => {
    const submitCode = jest.fn(async () => { throw new ApiError(429, 'code_locked', { retryAt: '2026-12-07T15:20:00.000Z' }); });
    await render(<CodeEntry orderId="o1" onDone={jest.fn()} />, fakeClient({ submitCode }));
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '482913');
    await fireEvent.press(screen.getByRole('button', { name: 'Complete pickup' }));
    expect(await screen.findByText('Too many attempts. Try again later.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Complete pickup' }).props.accessibilityState.disabled).toBe(true);
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '48291');
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '482913');
    expect(screen.getByRole('button', { name: 'Complete pickup' }).props.accessibilityState.disabled).toBe(false);
    expect(screen.queryByText('Too many attempts. Try again later.')).toBeNull();
  });

  it('accepts Arabic-Indic digits as the same code', async () => {
    const submitCode = jest.fn(async () => ({ status: 'completed' as const, method: 'code', alreadyCompleted: false }));
    const onDone = jest.fn();
    await render(<CodeEntry orderId="o1" onDone={onDone} />, fakeClient({ submitCode }));
    await fireEvent.changeText(screen.getByLabelText('Customer code'), '٤٨٢٩١٣');
    await fireEvent.press(screen.getByRole('button', { name: 'Complete pickup' }));
    await waitFor(() => expect(submitCode).toHaveBeenCalledWith('o1', '482913'));
    expect(onDone).toHaveBeenCalled();
  });
});

describe('maker cancel before pickup', () => {
  it('cancels a confirmed order only after a stock choice and a confirmation', async () => {
    const makerCancel = jest.fn(async () => ({ ...confirmed, status: 'canceled' as const, cancelReason: 'maker_canceled', nextActions: [], version: 5 }));
    const onDone = jest.fn();
    await render(<MakerCancelConfirm order={confirmed} onDone={onDone} />, fakeClient({ makerCancel }));
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel this order' }));
    expect(screen.getByText('Canceling starts a full refund of ⁨$21.20⁩ to the customer. You cover the card processing fee.')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'Cancel and start the customer refund' });
    expect(confirm.props.accessibilityState.disabled).toBe(true);
    await fireEvent.press(screen.getByRole('radio', { name: 'Put the item back in stock' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel and start the customer refund' }));
    await waitFor(() => expect(makerCancel).toHaveBeenCalledWith('o1', 4, 'Canceled by maker before pickup', 'return_to_stock'));
    expect(onDone).toHaveBeenCalled();
  });

  it('offers no cancel button once the order is past handoff', async () => {
    await render(<MakerCancelConfirm order={{ ...pending, status: 'completed', nextActions: [] }} onDone={jest.fn()} />);
    expect(screen.queryByRole('button', { name: 'Cancel this order' })).toBeNull();
  });
});

describe('maker order detail', () => {
  it('shows the code entry and the cancel option for a confirmed order', async () => {
    await render(<OrderDetail orderId="o1" viewer="maker" />, fakeClient({ order: jest.fn(async () => confirmed) }));
    expect(await screen.findByLabelText('Customer code')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel this order' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull(); // the customer's free cancel is not a maker action
  });
});

describe('statement', () => {
  it('shows the statement with commission, net and earning reason', async () => {
    const statement = jest.fn(async () => ({
      currency: 'USD',
      lines: [{ sellerOrderId: 'o1', createdAt: '2026-12-07T15:00:00.000Z', orderStatus: 'completed' as const, productNetMinor: 2000, commissionMinor: 320, deliveryMinor: 0,
        makerPayableMinor: 1680, payableStatus: 'earned' as const, payableMinor: 1680, eligibleAt: '2026-12-09T15:00:00.000Z', providerRef: 'pi_fake_1', earningReason: 'verified_handoff' }],
      adjustments: [], totals: { pendingMinor: 0, earnedMinor: 1680, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 1680 },
    }));
    await render(<MakerStatement />, fakeClient({ statement }));
    expect(await screen.findByText('Pickup verified')).toBeTruthy();
    expect(screen.getAllByText('⁨$16.80⁩').length).toBeGreaterThan(0);
    expect(screen.getByText('⁨$3.20⁩')).toBeTruthy();
  });
});
