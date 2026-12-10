import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tx } from '../../src/db/pool';
import type { OrderRow } from '../../src/modules/orders/repo';
import type { AttemptRow } from '../../src/modules/payments/attempts';
import { onDefiniteFailure } from '../../src/modules/payments/failure';
import { PAYMENT_POLICY } from '../../src/policy';

const effects = vi.hoisted(() => ({ update: vi.fn(), audit: vi.fn(), job: vi.fn(), notify: vi.fn(),
  settle: vi.fn(), close: vi.fn(), query: vi.fn() }));
vi.mock('../../src/modules/orders/repo', () => ({ updateOrder: effects.update, makerPersonId: vi.fn() }));
vi.mock('../../src/platform/audit', () => ({ recordAudit: effects.audit }));
vi.mock('../../src/platform/jobs', () => ({ enqueueJob: effects.job }));
vi.mock('../../src/platform/notifications', () => ({ notify: effects.notify }));
vi.mock('../../src/platform/operations', () => ({ settleOperation: effects.settle }));
vi.mock('../../src/modules/orders/lifecycle', () => ({ releaseAndClose: effects.close }));

const opened = new Date('2026-12-09T20:00:00.000Z');
const deadline = new Date(opened.getTime() + PAYMENT_POLICY.retryWindowMs);
const tx = { query: effects.query } as unknown as Tx;
function fixture(until: Date | null = deadline) {
  const order = { id: 'order-fixture', marketId: 'market-fixture', customerId: 'buyer-fixture', status: 'accepted',
    paymentStatus: 'action_required', paymentOperationId: 'operation-fixture', cancelRequestedAt: null,
    retryDeadlineAt: until } as OrderRow;
  const attempt = { id: 'attempt-fixture', operationId: order.paymentOperationId, attemptNo: 1,
    providerObjectId: 'pi_fixture', status: 'action_required' } as AttemptRow;
  effects.update.mockImplementation(async (_tx, _id, fields) => ({ ...order,
    paymentStatus: fields.payment_status ?? order.paymentStatus,
    retryDeadlineAt: fields.retry_deadline_at ?? order.retryDeadlineAt }));
  return { order, attempt };
}
beforeEach(() => { vi.clearAllMocks(); effects.query.mockResolvedValue({ rows: [], rowCount: 0 }); });

describe('QA-PAYMENT-02 original verification deadline', () => {
  it.each(['canceled', 'failed'] as const)('preserves the first deadline after bank authentication is %s', async status => {
    const { order, attempt } = fixture();
    const now = new Date(opened.getTime() + 90_000);
    await onDefiniteFailure(tx, order, attempt, { status, failureCode: 'authentication_failed' }, now);
    expect(effects.update).toHaveBeenCalledWith(tx, order.id, { payment_status: 'definite_failure', retry_deadline_at: deadline });
    expect(effects.job).toHaveBeenCalledWith(tx, expect.objectContaining({ kind: 'order.retry_expiry', dueAt: deadline }));
    expect(effects.notify).toHaveBeenCalledWith(tx, expect.objectContaining({ kind: 'payment.failed_retry_available',
      payload: { orderId: order.id, retryUntil: deadline.toISOString() } }));
    expect(effects.settle).toHaveBeenCalledWith(tx, expect.objectContaining({ operationId: attempt.operationId,
      result: expect.objectContaining({ status: 'retry_available', retryUntil: deadline.toISOString() }) }));
    expect(effects.query).toHaveBeenCalledOnce();
    expect(effects.query.mock.calls[0][1][0]).toBe(attempt.id);
    expect(effects.close).not.toHaveBeenCalled();
    expect(attempt.providerObjectId).toBe('pi_fixture');
  });

  it('opens the initial five-minute window on the first failure without a deadline', async () => {
    const { order, attempt } = fixture(null);
    await onDefiniteFailure(tx, order, attempt, { status: 'failed', failureCode: 'card_declined' }, opened);
    expect(effects.update).toHaveBeenCalledWith(tx, order.id, { payment_status: 'definite_failure', retry_deadline_at: deadline });
    expect(effects.job).toHaveBeenCalledWith(tx, expect.objectContaining({ dueAt: deadline }));
  });

  it.each([0, 1])('does not reopen a window at or after the cutoff (+%sms)', async offset => {
    const { order, attempt } = fixture();
    const now = new Date(deadline.getTime() + offset);
    await onDefiniteFailure(tx, order, attempt, { status: 'canceled', failureCode: null }, now);
    expect(effects.update).toHaveBeenCalledWith(tx, order.id, { payment_status: 'definite_failure' });
    expect(effects.close).toHaveBeenCalledWith({ tx, now }, expect.objectContaining({ retryDeadlineAt: deadline }),
      { status: 'canceled', reason: 'payment_retry_expired', actorId: null });
    expect(effects.job).not.toHaveBeenCalled();
    expect(effects.notify).not.toHaveBeenCalledWith(tx, expect.objectContaining({ kind: 'payment.failed_retry_available' }));
  });

  it('does not advertise another window after a customer cancellation request', async () => {
    const { order, attempt } = fixture();
    order.cancelRequestedAt = opened;
    await onDefiniteFailure(tx, order, attempt, { status: 'failed', failureCode: null }, opened);
    expect(effects.update).toHaveBeenCalledWith(tx, order.id, { payment_status: 'definite_failure' });
    expect(effects.close).toHaveBeenCalledWith({ tx, now: opened }, expect.anything(),
      { status: 'canceled', reason: 'customer_free_cancel', actorId: null });
    expect(effects.job).not.toHaveBeenCalled();
  });
});
