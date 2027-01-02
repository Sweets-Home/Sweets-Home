import { expect, it } from 'vitest';
import { createTranslator } from '../src';

it('distinguishes rejecting a subscription offer from its reason, final state and recovery instructions', () => {
  const en = createTranslator('en');
  const ar = createTranslator('ar');
  const keys = ['ops.subscription_offer_reject', 'ops.subscription_offer_rejection_reason',
    'ops.subscription_offer_rejected', 'ops.subscription_offer_refresh'];
  expect(keys.map(key => en(key))).toEqual(['Reject offer', 'Reason for rejection (required)', 'Offer rejected',
    'Refresh the offer before retrying the same decision.']);
  expect(keys.map(key => ar(key))).toEqual(['رفض العرض', 'سبب الرفض (مطلوب)', 'تم رفض العرض',
    'حدّث العرض قبل إعادة محاولة إرسال القرار نفسه.']);
});
