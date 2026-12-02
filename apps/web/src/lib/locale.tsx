'use client';

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { createTranslator, direction, formatInstant, formatMoney, isolate, type Locale } from '@sah/i18n';

const extra = {
  en: {
    brand: 'Sweets at Home', skip: 'Skip to content', browse: 'Browse desserts', pickup: 'Market pickup',
    subtitle: 'Small-batch desserts from local makers, ready to request for pickup.',
    signIn: 'Sign in', signOut: 'Sign out', demo: 'Sandbox', draft: 'Arabic copy is draft.',
    loading: 'Loading…', unavailable: 'The sandbox is available in local development.',
    backendError: 'The configured local sandbox API could not be verified.',
    cardSetup: 'Set up a test card', cardSettingUp: 'Setting up test card…', cardReference: 'Sandbox test card {reference}',
    cardSetupError: 'The local sandbox could not set up a test card.',
    makernav: 'Maker workspace', refresh: 'Refresh', forceRelease: 'Advance sandbox clock 5 minutes',
    noOrders: 'No orders yet.', queueEmpty: 'There are no requests ready for you yet.',
    card: 'Selected test card', bank: 'Test card that needs a bank check', appearance: 'Market',
    total: 'Basket estimate', each: 'each', quantity: 'Quantity', storage: 'Storage',
    cardEnding: 'Test Visa •••• 4242', paid: 'Actual charges', cartReview: 'Review your request',
    missingMaker: 'Unidentified maker', finish: 'Continue browsing', recover: 'Recover earlier request',
    retry: 'Try again', close: 'Close', remove: 'Remove {item}', decrease: 'Decrease {item}', increase: 'Increase {item}',
    reason: 'Reason', reasonStock: 'What happens to the item after cancellation?', reasonOther: 'Other',
    reasonRequired: 'Enter a reason', failedPreview: 'Review is unavailable. Check the basket and try again.',
    storageError: "Couldn't read checkout storage on this device. Check your earlier requests before sending a new one.",
    cartChanged: 'Your basket or card changed. Review the new details.',
    testControls: 'Sandbox controls', previewNote: 'Check the maker, pickup place, ingredients and card for each request.',
    account: 'Account', declineConfirm: 'Confirm decline', codeInvalid: 'Enter the six-digit pickup code.',
    amount: 'Amount', order: 'Order', status: 'Status', backToBasket: 'Back to basket', unknown: 'Unknown',
    deposit: 'No payment is collected on this screen.', acceptedTest: 'Sandbox order placed', reviewOffer: 'Review updated offer',
  },
  ar: {
    brand: 'حلويات في المنزل', skip: 'انتقل إلى المحتوى', browse: 'تصفّح الحلويات', pickup: 'الاستلام من السوق',
    subtitle: 'حلويات منزلية بكميات صغيرة من صنّاع محليين، جاهزة للطلب والاستلام.',
    signIn: 'تسجيل الدخول', signOut: 'تسجيل الخروج', demo: 'بيئة الاختبار', draft: 'النص العربي مسوّدة.',
    loading: 'جارٍ التحميل…', unavailable: 'بيئة الاختبار متاحة للتطوير المحلي.',
    backendError: 'تعذّر التحقق من واجهة بيئة الاختبار المحلية المحددة.',
    cardSetup: 'إعداد بطاقة اختبار', cardSettingUp: 'جارٍ إعداد بطاقة الاختبار…', cardReference: 'بطاقة الاختبار {reference}',
    cardSetupError: 'تعذّر إعداد بطاقة اختبار في البيئة المحلية.',
    makernav: 'مساحة الصانع', refresh: 'تحديث', forceRelease: 'تقديم ساعة الاختبار 5 دقائق',
    noOrders: 'لا توجد طلبات بعد.', queueEmpty: 'لا توجد طلبات جاهزة لك الآن.',
    card: 'بطاقة الاختبار المحددة', bank: 'بطاقة اختبار تتطلب تحقق المصرف', appearance: 'السوق',
    total: 'تقدير السلة', each: 'للقطعة', quantity: 'الكمية', storage: 'الحفظ',
    cardEnding: 'بطاقة فيزا للاختبار •••• 4242', paid: 'المبالغ المدفوعة فعليًا', cartReview: 'راجع طلبك',
    missingMaker: 'صانع غير معروف', finish: 'متابعة التصفح', recover: 'استعادة الطلب السابق',
    retry: 'حاول مرة أخرى', close: 'إغلاق', remove: 'إزالة {item}', decrease: 'إنقاص {item}', increase: 'زيادة {item}',
    reason: 'السبب', reasonStock: 'ماذا يحدث للمنتج بعد الإلغاء؟', reasonOther: 'سبب آخر',
    reasonRequired: 'أدخل السبب', failedPreview: 'المراجعة غير متاحة. تحقّق من السلة وحاول مرة أخرى.',
    storageError: 'تعذّر الوصول إلى سجلّ الطلبات على هذا الجهاز. تحقّق من الطلبات السابقة قبل إرسال طلب جديد.',
    cartChanged: 'تغيّرت السلة أو البطاقة. راجع التفاصيل الجديدة.',
    testControls: 'أدوات الاختبار', previewNote: 'تحقّق من الصانع ومكان الاستلام والمكوّنات والبطاقة لكل طلب.',
    account: 'الحساب', declineConfirm: 'تأكيد الرفض', codeInvalid: 'أدخل رمز الاستلام المكوّن من ستة أرقام.',
    amount: 'المبلغ', order: 'الطلب', status: 'الحالة', backToBasket: 'العودة إلى السلة', unknown: 'غير معروف',
    deposit: 'لا تُحصّل أي دفعات في هذه الشاشة.', acceptedTest: 'تم تقديم طلب الاختبار', reviewOffer: 'مراجعة العرض المحدّث',
  },
} as const;

type LocalKey = keyof typeof extra.en;
type Text = string | number;
type LocaleState = {
  locale: Locale;
  dir: 'ltr' | 'rtl';
  t: (key: string, vars?: Record<string, Text>) => string;
  ui: (key: LocalKey, vars?: Record<string, Text>) => string;
  money: (minor: number, currency?: string, exponent?: number) => string;
  time: (iso: string, zone?: string) => string;
  href: (suffix?: string) => string;
};
const Context = createContext<LocaleState | null>(null);

export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  const value = useMemo<LocaleState>(() => ({
    locale, dir: direction(locale), t: createTranslator(locale),
    ui: (key, vars = {}) => extra[locale][key].replace(/\{(\w+)\}/g, (placeholder, name: string) => String(vars[name] ?? placeholder)),
    money: (minor, currency = 'USD', exponent = 2) => isolate(formatMoney(locale, minor, currency, exponent)),
    time: (iso, zone = 'America/New_York') => isolate(formatInstant(locale, iso, zone)),
    href: (suffix = '') => `/${locale}${suffix}`,
  }), [locale]);
  return <Context.Provider value={value}><div dir={value.dir}>{children}</div></Context.Provider>;
}

export function useLocale() {
  const value = useContext(Context);
  if (!value) throw new Error('LocaleProvider is required');
  return value;
}
