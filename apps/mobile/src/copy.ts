import type { Locale } from '@sah/i18n';
import { useLocale } from './locale';

/**
 * Mobile-only interface copy that the shared catalog does not carry yet.
 * Arabic is draft pending the bilingual review required before live use (README D13).
 */
const copy = {
  en: {
    card: 'Card', testCardSucceeds: 'Test card that succeeds', testCardDeclines: 'Test card that declines', testCardBank: 'Test card that asks the bank',
    review: 'Review request', reviewTitle: 'Review your request', previewNote: 'These are the server’s prices. Nothing is sent until you choose Place request.',
    recover: 'Check my request', cartChanged: 'Your basket changed. Review it again.', failedPreview: 'We could not price this basket.',
    estimatedTotal: 'Estimated total', finish: 'Done', refresh: 'Refresh', order: 'Order', reviewOffer: 'Review the new offer', missingMaker: 'Unknown maker',
    loading: 'Loading', viewOrders: 'My orders',
    retryWithCard: 'Retry payment with this card', close: 'Close', noOrders: 'You have no orders yet.', orderRef: 'Order reference',
    reason: 'Reason', declineConfirm: 'Decline this request', open: 'Open', queueEmpty: 'No requests right now.',
    feeCorrection: 'Card processing fee correction', missingItemRefund: 'Missing item refund',
    lateCancelRetained: 'Retained proceeds after customer cancellation', otherAdjustment: 'Other adjustment',
    youReceive: 'You receive', cardFee: 'Card processing fee', total: 'Total',
    addTestCard: 'Add a sandbox test card', cardRegistered: 'Sandbox test card registered', replaceTestCard: 'Replace test card',
    stripeNativeRequired: 'Open the native development build to use Stripe test payments.',
    decrease: 'Decrease', increase: 'Increase',
  },
  ar: {
    card: 'البطاقة', testCardSucceeds: 'بطاقة تجريبية تنجح', testCardDeclines: 'بطاقة تجريبية تُرفض', testCardBank: 'بطاقة تجريبية تطلب تأكيد البنك',
    review: 'مراجعة الطلب', reviewTitle: 'راجع طلبك', previewNote: 'هذه أسعار الخادم. لا يُرسل شيء حتى تختار «إرسال الطلب».',
    recover: 'تحقّق من طلبي', cartChanged: 'تغيّرت سلتك. راجعها مرة أخرى.', failedPreview: 'تعذّر تسعير هذه السلة.',
    estimatedTotal: 'الإجمالي التقديري', finish: 'تم', refresh: 'تحديث', order: 'الطلب', reviewOffer: 'راجع العرض الجديد', missingMaker: 'صانع غير معروف',
    loading: 'جارٍ التحميل', viewOrders: 'طلباتي',
    retryWithCard: 'أعد محاولة الدفع بهذه البطاقة', close: 'إغلاق', noOrders: 'لا توجد لديك طلبات بعد.', orderRef: 'رقم الطلب',
    reason: 'السبب', declineConfirm: 'رفض هذا الطلب', open: 'فتح', queueEmpty: 'لا توجد طلبات الآن.',
    feeCorrection: 'تصحيح رسوم معالجة البطاقة', missingItemRefund: 'استرداد قيمة صنف مفقود',
    lateCancelRetained: 'مستحقات محفوظة بعد إلغاء العميل', otherAdjustment: 'تسوية أخرى',
    youReceive: 'تحصل على', cardFee: 'رسوم معالجة البطاقة', total: 'الإجمالي',
    addTestCard: 'أضف بطاقة اختبار تجريبية', cardRegistered: 'تم تسجيل بطاقة الاختبار التجريبية', replaceTestCard: 'استبدل بطاقة الاختبار',
    stripeNativeRequired: 'افتح إصدار التطوير على الجهاز لاستخدام مدفوعات Stripe التجريبية.',
    decrease: 'إنقاص', increase: 'زيادة',
  },
} satisfies Record<Locale, Record<string, string>>;

export type CopyKey = keyof typeof copy.en;

export function useCopy(): (key: CopyKey) => string {
  const { locale } = useLocale();
  return (key) => copy[locale][key];
}

/** Synthetic cards for the in-app fixture. */
export const sandboxCards = [
  { ref: 'pm_fake_visa', key: 'testCardSucceeds' },
  { ref: 'pm_fake_declined', key: 'testCardDeclines' },
  { ref: 'pm_fake_bank', key: 'testCardBank' },
] as const satisfies readonly { ref: string; key: CopyKey }[];
