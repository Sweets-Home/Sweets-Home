/** Method-specific mobile wording; the sandbox's existing pickup copy is unchanged. */
const copy: Record<string, { en: string; ar: string }> = {
  'order.title.completed': { en: 'Delivered', ar: 'تم التوصيل' },
  'order.title.confirmed_maker': { en: 'Confirmed: arrange delivery', ar: 'تم التأكيد: رتّب التوصيل' },
  'order.detail.show_code_at_pickup': { en: 'Show this code to the maker when your delivery arrives.', ar: 'أظهر هذا الرمز للطباخ عند وصول التوصيل.' },
  'order.detail.enter_code': { en: "Enter the customer's delivery code at handoff.", ar: 'أدخل رمز التوصيل الخاص بالعميل عند التسليم.' },
  'action.start_delivery': { en: 'Start delivery — leaving now', ar: 'بدء التوصيل — أغادر الآن' },
  'order.detail.cancel_payment_captured': { en: 'Products and their service fee are retained. Any delivery refund is listed below.', ar: 'تُحتفظ بقيمة المنتجات ورسوم خدمتها. يظهر أي رد لرسوم التوصيل أدناه.' },
  'action.show_handoff_code': { en: 'Show delivery code', ar: 'عرض رمز التوصيل' },
  'action.enter_handoff_code': { en: 'Enter delivery code', ar: 'إدخال رمز التوصيل' },
  'action.confirm_handoff': { en: 'Confirm delivery handoff', ar: 'تأكيد تسليم الطلب' },
  'handoff.code_label': { en: 'Delivery code', ar: 'رمز التوصيل' },
  'handoff.enter_code': { en: 'Customer delivery code', ar: 'رمز التوصيل الخاص بالعميل' },
  'handoff.submit': { en: 'Complete delivery', ar: 'إتمام التوصيل' },
  'maker_cancel.title': { en: 'Cancel this order before delivery handoff?', ar: 'هل تريد إلغاء الطلب قبل تسليمه؟' },
  'statement.pending': { en: 'Awaiting handoff', ar: 'في انتظار التسليم' },
  'statement.earning_reason.awaiting_handoff': { en: 'Awaiting handoff', ar: 'في انتظار التسليم' },
  'statement.earning_reason.verified_handoff': { en: 'Handoff verified', ar: 'تم التحقق من التسليم' },
};
export function deliveryText(delivery: boolean, key: string, locale: 'en' | 'ar', fallback: string): string {
  return delivery ? copy[key]?.[locale] ?? fallback : fallback;
}
