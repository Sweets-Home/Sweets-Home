import { describe, expect, it, vi } from 'vitest';
import { PaymentReview, createApiClient } from '../src';

const childId = '00000000-0000-4000-8000-000000000101';
const intentId = '00000000-0000-8000-8000-000000000102';
const makerId = '00000000-0000-4000-8000-000000000103';
const marketId = '00000000-0000-4000-8000-000000000104';
const row = { childId, clientIntentId: intentId, makerId, marketId, since: '2026-12-07T15:30:00.000Z', status: 'needs_attention', chargedMinor: 0 };
const finance = {
  unresolvedPayments: [], refundsNeedingAttention: [], deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [],
};
const call = { idempotencyKey: 'checkout-attention-test' };
const envelope = (code: string, status: number) => Response.json({ error: { code } }, { status });

function harness() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: 'https://api.test', getToken: () => 'synthetic-ops', fetchImpl: fetch });
  return { client, fetch };
}

describe('checkout attention contract', () => {
  it('preserves the typed O4 entry alongside all Finance sections and accepts legacy inboxes', () => {
    expect(PaymentReview.parse({ ...finance, checkoutAttention: [row] })).toEqual({ ...finance, checkoutAttention: [row] });
    expect(PaymentReview.parse(finance)).toEqual(finance);
  });

  it.each([{ chargedMinor: 1 }, { status: 'admitted' }, { since: 'invalid' }, { childId: 'other/path' }, { marketId: '' }])(
    'rejects malformed checkout attention instead of dropping it (%j)', (override) => {
      expect(PaymentReview.safeParse({ ...finance, checkoutAttention: [{ ...row, ...override }] }).success).toBe(false);
    },
  );

  it('rejects attention entries from a different market on the typed GET', async () => {
    const { client, fetch } = harness();
    fetch.mockResolvedValueOnce(Response.json({ ...finance, checkoutAttention: [{ ...row, marketId: 'other-market' }] }));
    await expect(client.ops.paymentReview(marketId)).rejects.toMatchObject({ code: 'checkout_attention_identity_mismatch' });
  });

  it('uses the same explicit key and body after a busy response and accepts an expired admit as rejected', async () => {
    const { client, fetch } = harness();
    fetch.mockResolvedValueOnce(envelope('checkout_attention_busy', 503))
      .mockResolvedValueOnce(Response.json({ childId, status: 'rejected' }));
    await expect(client.ops.admitCheckoutAttention(marketId, childId, call)).rejects.toMatchObject({
      status: 503, code: 'checkout_attention_busy',
    });
    await expect(client.ops.admitCheckoutAttention(marketId, childId, call)).resolves.toEqual({ childId, status: 'rejected' });
    expect(fetch.mock.calls).toEqual([
      [`https://api.test/v1/ops/payment-review/checkout-children/${childId}/admit`, expect.objectContaining({
        method: 'POST', headers: expect.objectContaining({ 'idempotency-key': call.idempotencyKey, authorization: 'Bearer synthetic-ops' }),
        body: JSON.stringify({ marketId }),
      })],
      fetch.mock.calls[0],
    ]);
  });

  it('sends the reject reason and refuses wrong-child, wrong-action and nonterminal replies', async () => {
    const { client, fetch } = harness();
    fetch.mockResolvedValueOnce(Response.json({ childId: intentId, status: 'rejected' }))
      .mockResolvedValueOnce(Response.json({ childId, status: 'admitted' }))
      .mockResolvedValueOnce(Response.json({ childId, status: 'needs_attention' }))
      .mockResolvedValueOnce(Response.json({ childId, status: 'rejected' }));
    const reject = () => client.ops.rejectCheckoutAttention(marketId, childId, 'Unable to fulfil request', call);
    await expect(reject()).rejects.toMatchObject({ code: 'checkout_attention_identity_mismatch' });
    await expect(reject()).rejects.toMatchObject({ code: 'checkout_attention_identity_mismatch' });
    await expect(reject()).rejects.toMatchObject({ name: 'ZodError' });
    await expect(reject()).resolves.toEqual({ childId, status: 'rejected' });
    expect(fetch.mock.calls[3]).toEqual([`https://api.test/v1/ops/payment-review/checkout-children/${childId}/reject`, expect.objectContaining({
      body: JSON.stringify({ marketId, reason: 'Unable to fulfil request' }),
      headers: expect.objectContaining({ 'idempotency-key': call.idempotencyKey }),
    })]);
  });
});
