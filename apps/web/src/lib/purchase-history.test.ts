import { fixtureIntent, fixtureMixed, type CheckoutResult } from '@sah/contracts';
import { expect, it, vi } from 'vitest';
import { readPurchaseHistory } from './purchase-history';

function linked() {
  const original = fixtureMixed();
  const backwards = { clientIntentId: original.clientIntentId, makerId: 'b', offerDigest: original.rejected[0].offer!.digest };
  const child = fixtureIntent({ clientIntentId: 'revised-one', revises: backwards });
  const forward = { ...backwards, clientIntentId: child.clientIntentId };
  return { original: { ...original, revisedBy: [forward, forward] }, child };
}

it('loads a linked maker revision once and checks the reverse link', async () => {
  const { original, child } = linked();
  const intent = vi.fn(async (id: string): Promise<CheckoutResult> => id === original.clientIntentId ? original : child);
  expect(await readPurchaseHistory({ intent }, original.clientIntentId, original.marketId)).toEqual([original, child]);
  expect(intent.mock.calls).toEqual([[original.clientIntentId], [child.clientIntentId]]);
});

it('rejects a fresh-view revision with a different parent or market', async () => {
  const { original, child } = linked();
  for (const wrong of [{ ...child, marketId: 'other' }, { ...child, revises: { ...child.revises!, clientIntentId: 'other' } }]) {
    const intent = vi.fn(async (id: string) => id === original.clientIntentId ? original : wrong);
    await expect(readPurchaseHistory({ intent }, original.clientIntentId, original.marketId)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
  }
});

it('keeps an already verified card when an intent lookup omits it and rejects a different card', async () => {
  const accepted = fixtureIntent({ paymentMethodRef: 'pm_fake_bank' });
  const known = { [accepted.clientIntentId]: accepted };
  const intent = vi.fn<() => Promise<CheckoutResult>>()
    .mockResolvedValueOnce({ ...accepted, paymentMethodRef: 'pm_fake_declined' })
    .mockResolvedValueOnce({ ...accepted, paymentMethodRef: undefined });
  await expect(readPurchaseHistory({ intent }, accepted.clientIntentId, accepted.marketId, known)).rejects.toMatchObject({
    code: 'checkout_identity_mismatch',
  });
  await expect(readPurchaseHistory({ intent }, accepted.clientIntentId, accepted.marketId, known)).resolves.toEqual([accepted]);
});
