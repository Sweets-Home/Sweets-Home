import { describe, expect, it } from 'vitest';
import { chargeStatus, formatRemaining, Order, presentOrder, remainingMs, totalChargedMinor } from '../src';

const base: Order = {
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['cancel'], serverNow: '2026-12-07T15:00:00.000Z',
};

describe('presentOrder', () => {
  it('shows the free-cancel buffer countdown to the customer', () => {
    expect(presentOrder(base, 'customer')).toEqual({
      titleKey: 'order.title.submitted', detailKey: 'order.detail.free_cancel_buffer', tone: 'waiting',
      countdown: { untilIso: '2026-12-07T15:05:00.000Z', labelKey: 'countdown.free_cancel_buffer' }, actions: ['cancel'], announceKey: 'order.title.submitted',
    });
  });

  it('distinguishes verifying, failed-with-retry and cancellation-requested payment states', () => {
    expect(presentOrder({ ...base, status: 'accepted', paymentStatus: 'unknown', nextActions: ['cancel'] }, 'customer').titleKey).toBe('order.title.payment_verifying');
    const failed = presentOrder({ ...base, status: 'accepted', paymentStatus: 'definite_failure', deadlines: { ...base.deadlines, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'retry_payment'] }, 'customer');
    expect(failed).toMatchObject({ titleKey: 'order.title.payment_failed', tone: 'action', countdown: { labelKey: 'countdown.retry_payment', untilIso: '2026-12-07T15:10:00.000Z' } });
    expect(presentOrder({ ...base, status: 'accepted', paymentStatus: 'processing', cancellationRequested: true, nextActions: [] }, 'customer').titleKey).toBe('order.title.cancel_requested');
  });

  it('gives the maker an action-toned request with the reply deadline', () => {
    const p = presentOrder({ ...base, status: 'maker_pending', deadlines: { ...base.deadlines, responseDeadlineAt: '2026-12-07T15:35:00.000Z' }, nextActions: ['accept', 'decline'] }, 'maker');
    expect(p).toMatchObject({ titleKey: 'order.title.new_request', tone: 'action', countdown: { untilIso: '2026-12-07T15:35:00.000Z' } });
  });

  it('explains a cancellation by its reason', () => {
    expect(presentOrder({ ...base, status: 'canceled', cancelReason: 'maker_canceled', nextActions: [] }, 'customer').detailKey).toBe('order.cancel_reason.maker_canceled');
  });

  it('asks the customer to confirm with the bank, with the window countdown', () => {
    const p = presentOrder({ ...base, status: 'accepted', paymentStatus: 'action_required', deadlines: { ...base.deadlines, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'complete_payment_action'] }, 'customer');
    expect(p).toMatchObject({ titleKey: 'order.title.payment_action_required', tone: 'action', countdown: { labelKey: 'countdown.payment_action' }, actions: ['cancel', 'complete_payment_action'] });
  });

  it('tells the maker whether the customer must retry or verify the existing payment', () => {
    const cutoff = '2026-12-07T15:10:00.000Z';
    const accepted = { ...base, status: 'accepted' as const, deadlines: { ...base.deadlines, retryDeadlineAt: cutoff }, nextActions: [] };
    expect(presentOrder({ ...accepted, paymentStatus: 'definite_failure' }, 'maker')).toMatchObject({
      detailKey: 'order.detail.waiting_customer_retry', countdown: { untilIso: cutoff, labelKey: 'countdown.retry_payment' },
    });
    expect(presentOrder({ ...accepted, paymentStatus: 'action_required' }, 'maker')).toMatchObject({
      detailKey: 'order.detail.waiting_customer_bank_verification', countdown: { untilIso: cutoff, labelKey: 'countdown.payment_action' }, actions: [],
    });
  });
});

const capturedCancellation: Order = {
  ...base, status: 'canceled', paymentStatus: 'succeeded', cancellationRequested: true, cancelReason: 'customer_free_cancel',
  payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi', amountMinor: 2120 }], refunds: [] },
  nextActions: [],
};

type Refund = Order['payment']['refunds'][number];
const refund = (amountMinor: number, status: Refund['status']): Refund => ({
  amountMinor, status, reason: 'canceled_during_payment', settledAt: status === 'settled' ? base.serverNow : null,
});

describe.each(['customer', 'maker'] as const)('cancellation payment presentation for the %s', (viewer) => {
  it.each(['due', 'processing', 'failed'] as const)('keeps a captured cancellation requested while the refund is %s', (status) => {
    const order = { ...capturedCancellation, payment: { ...capturedCancellation.payment, refunds: [refund(2120, status)] } };
    expect(presentOrder(order, viewer)).toEqual({
      titleKey: 'order.title.cancel_requested', detailKey: 'order.detail.cancel_refund_pending', tone: 'waiting',
      countdown: null, actions: [], announceKey: 'order.title.cancel_requested',
    });
    expect(chargeStatus(order)).toEqual({ key: 'charge.charged', amountMinor: 2120 });
  });

  it('keeps a partly settled return pending even without a customer cancellation flag', () => {
    const order = { ...capturedCancellation, cancellationRequested: false, cancelReason: 'payment_return_required',
      payment: { ...capturedCancellation.payment, refunds: [refund(900, 'settled'), refund(1220, 'processing')] } };
    expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.cancel_requested', detailKey: 'order.detail.cancel_refund_pending' });
    expect(chargeStatus(order)).toEqual({ key: 'charge.charged', amountMinor: 1220 });
  });

  it('reports a full refund when settled amounts cover the actual capture', () => {
    const order = { ...capturedCancellation, payment: {
      attempts: [{ ...capturedCancellation.payment.attempts[0], amountMinor: 1900 }],
      refunds: [refund(900, 'settled'), refund(1000, 'settled')],
    } };
    expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.canceled', detailKey: 'order.detail.cancel_refunded' });
    expect(chargeStatus(order)).toEqual({ key: 'charge.refunded', amountMinor: 1900 });
  });

  it('retains the unpaid free-cancellation message even if a cancellation was requested', () => {
    const order = { ...capturedCancellation, paymentStatus: 'definite_failure' as const, payment: {
      attempts: [{ ...capturedCancellation.payment.attempts[0], status: 'definite_failure', failureCode: 'payment_not_dispatched', providerRef: null }], refunds: [],
    } };
    expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.canceled', detailKey: 'order.cancel_reason.customer_free_cancel' });
    expect(chargeStatus(order)).toEqual({ key: 'charge.none', amountMinor: null });
  });

  it('acknowledges a capture when the canceled order has no pending return evidence', () => {
    const order = { ...capturedCancellation, cancellationRequested: false };
    expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.canceled', detailKey: 'order.detail.cancel_payment_captured' });
    expect(chargeStatus(order)).toEqual({ key: 'charge.charged', amountMinor: 2120 });
  });

  it('keeps the in-flight cancellation message for an accepted order with an unknown payment', () => {
    const order: Order = { ...base, status: 'accepted', paymentStatus: 'unknown', cancellationRequested: true, nextActions: [] };
    expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.cancel_requested', detailKey: 'order.detail.cancel_requested', actions: [] });
  });

  it.each(['confirmed', 'completed'] as const)('keeps the ordinary %s heading with a partial adjustment', (status) => {
    const order = { ...capturedCancellation, status, cancellationRequested: false, cancelReason: null,
      payment: { ...capturedCancellation.payment, refunds: [{ ...refund(300, 'settled'), reason: 'adjustment' }] } };
    const titleKey = status === 'completed' ? 'order.title.completed' : viewer === 'customer' ? 'order.title.confirmed' : 'order.title.confirmed_maker';
    expect(presentOrder(order, viewer).titleKey).toBe(titleKey);
    expect(chargeStatus(order)).toEqual({ key: 'charge.charged', amountMinor: 1820 });
  });
});

describe('chargeStatus', () => {
  it('says "not charged yet" before acceptance, "charged" once paid, and "not charged" when closed unpaid', () => {
    expect(chargeStatus(base)).toEqual({ key: 'charge.not_yet', amountMinor: null });
    expect(chargeStatus({ ...base, status: 'confirmed', payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi', amountMinor: 2120 }], refunds: [] } }))
      .toEqual({ key: 'charge.charged', amountMinor: 2120 });
    expect(chargeStatus({ ...base, status: 'declined' })).toEqual({ key: 'charge.none', amountMinor: null });
  });

  it('uses the successful attempt and settled refund amounts, independently from the quoted order total', () => {
    const paid: Order = {
      ...base, status: 'confirmed', payment: {
        attempts: [
          { attemptNo: 1, status: 'failed', failureCode: 'declined', providerRef: 'failed', amountMinor: 2120 },
          { attemptNo: 2, status: 'succeeded', failureCode: null, providerRef: 'paid', amountMinor: 1900 },
        ],
        refunds: [
          { amountMinor: 300, status: 'settled', reason: 'adjustment', settledAt: base.createdAt },
          { amountMinor: 100, status: 'processing', reason: 'adjustment', settledAt: null },
        ],
      },
    };
    expect(chargeStatus(paid)).toEqual({ key: 'charge.charged', amountMinor: 1600 });
    expect(chargeStatus({ ...paid, payment: { ...paid.payment, refunds: [{ amountMinor: 1900, status: 'settled', reason: 'refund', settledAt: base.createdAt }] } }))
      .toEqual({ key: 'charge.refunded', amountMinor: 1900 });
  });

  it('totals only what was charged when one maker accepts and the other declines', () => {
    const paid = { ...base, status: 'confirmed' as const, payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi', amountMinor: 2120 }], refunds: [] } };
    expect(totalChargedMinor([paid, { ...base, id: 'o2', status: 'declined', totals: { ...base.totals, totalMinor: 1590 } }])).toBe(2120);
  });

  const retryExpired = Order.parse({ ...base, status: 'canceled', cancelReason: 'payment_retry_expired', paymentStatus: 'processing',
    deadlines: { ...base.deadlines, retryDeadlineAt: '2026-12-07T15:10:00.000Z' },
    serverNow: '2026-12-07T15:10:00.000Z', nextActions: [], payment: { attempts: [
      { attemptNo: 1, status: 'definite_failure', failureCode: 'card_declined', providerRef: 'pi_first', amountMinor: 2120 },
      { attemptNo: 2, status: 'processing', failureCode: null, providerRef: 'pi_retry', amountMinor: 2120 },
    ], refunds: [] },
  });

  it.each([
    ['processing', 'pi_retry', null], ['unknown', null, null], ['action_required', 'pi_retry', 'authentication_required'],
  ] as const)('keeps an expired retry %s under verification even for a redacted provider reference', (status, providerRef, failureCode) => {
    const [first, second] = retryExpired.payment.attempts;
    for (const viewer of ['customer', 'maker'] as const) {
      const order = { ...retryExpired, paymentStatus: status, payment: { attempts: [first, {
        ...second, status, failureCode, providerRef: viewer === 'customer' ? providerRef : null,
      }], refunds: [] } };
      expect(chargeStatus(order)).toEqual({ key: 'charge.verifying', amountMinor: null });
      expect(presentOrder(order, viewer)).toMatchObject({ titleKey: 'order.title.canceled',
        detailKey: 'order.detail.closed_payment_verifying', countdown: null, actions: [],
      });
    }
  });

  it('reports proven unpaid outcomes after an unsent or definitively failed retry', () => {
    const [first, second] = retryExpired.payment.attempts;
    for (const attempts of [[first], [first, { ...second, status: 'suppressed', providerRef: null }],
      [first, { ...second, status: 'definite_failure', failureCode: 'card_declined' }]]) {
      expect(chargeStatus({ ...retryExpired, payment: { attempts, refunds: [] } })).toEqual({ key: 'charge.none', amountMinor: null });
    }
  });

  it('keeps an accepted payment with no capture distinct from a held request and excludes it from net totals', () => {
    const awaiting: Order = { ...base, status: 'accepted', paymentStatus: 'processing' };
    const partial = { ...capturedCancellation, payment: { ...capturedCancellation.payment, refunds: [refund(300, 'settled'), refund(400, 'due')] } };
    expect(chargeStatus(awaiting)).toEqual({ key: 'charge.verifying', amountMinor: null });
    expect(totalChargedMinor([awaiting, retryExpired, partial])).toBe(1820);
  });
});

describe('countdown math', () => {
  it('counts from server time, not the device clock', () => {
    // Device clock is 2 hours off; server said 15:04:00 when we fetched at device time T.
    const fetchedAt = Date.parse('2026-12-07T17:00:00.000Z');
    const ms = remainingMs('2026-12-07T15:05:00.000Z', '2026-12-07T15:04:00.000Z', fetchedAt, fetchedAt + 1_000);
    expect(ms).toBe(59_000);
    expect(formatRemaining(ms)).toBe('0:59');
    expect(formatRemaining(-1000)).toBe('0:00');
    expect(remainingMs('2026-12-07T15:05:00.000Z', '2026-12-07T15:04:00.000Z', fetchedAt, fetchedAt - 1000)).toBe(60_000);
    expect(remainingMs('2026-12-07T15:05:00.000Z', '2026-12-07T15:06:00.000Z', fetchedAt, fetchedAt)).toBe(0);
  });
});
