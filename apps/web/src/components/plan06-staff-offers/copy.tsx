import { ApiError, type Subscriptions as S } from '@sah/contracts';
import type { ReactNode } from 'react';
import { useLocale } from '../../lib/locale';

export type Market = { id: string; name: string; timezone: string };
type Action = S.Decision['action'];

/** Arabic is draft pending the bilingual review. */
export function useOfferCopy(market: Market) {
  const { locale, money, t } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  const format = new Intl.DateTimeFormat(locale, {
    calendar: 'gregory', timeZone: market.timezone, year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'shortOffset',
  });
  const when = (iso: string): ReactNode => <time dateTime={iso}>{format.format(new Date(iso))}</time>;
  const amount = (minor: number) => <bdi dir="ltr">{money(minor, 'USD', 2)}</bdi>;
  const months = (n: number) => n.toLocaleString(locale, { useGrouping: false });
  return {
    say, t, when,
    stage: { draft: say('Waiting for approval', 'بانتظار الموافقة'), approved: say('Approved, not published', 'تمت الموافقة ولم يُنشر'),
      rejected: say('Rejected', 'مرفوض'), published: say('Published', 'منشور'), retired: say('Retired', 'متوقف') },
    live: say('Live', 'متاح الآن'),
    audience: (o: { marketId: string | null; makerId: string | null }) =>
      o.makerId ? <>{say('One maker in', 'صانع واحد في')} {market.name}: <bdi>{o.makerId}</bdi></>
        : o.marketId ? say(`All makers in ${market.name}`, `جميع الصنّاع في ${market.name}`)
          : say('Default for every market', 'الإعداد الافتراضي لكل الأسواق'),
    terms: (terms: S.OfferTerms): [string, ReactNode][] => [
      [say('Offer type', 'نوع العرض'), terms.kind === 'paid' ? say('Paid plan', 'خطة مدفوعة') : say('Free grant', 'منحة مجانية')],
      ...(terms.kind === 'paid' ? [
        [say('Introductory price', 'السعر التمهيدي'), <>{amount(terms.introMinor)} × {months(terms.introMonths)}</>],
        [say('Regular monthly price', 'السعر الشهري العادي'), amount(terms.regularMinor)],
      ] as [string, ReactNode][] : [
        [say('Price', 'السعر'), amount(0)],
        [say('Grant starts', 'تبدأ المنحة'), when(terms.grantStartsAt)],
        [say('Grant ends', 'تنتهي المنحة'), when(terms.grantEndsAt)],
      ] as [string, ReactNode][]),
      [say('Offer opens', 'يُفتح العرض'), when(terms.opensAt)],
      [say('Offer closes', 'يُغلق العرض'), when(terms.endsAt)],
      [say('Makers qualify from', 'يتأهل الصنّاع من'), when(terms.qualifiesFrom)],
      [say('Makers qualify until', 'يتأهل الصنّاع حتى'), when(terms.qualifiesUntil)],
    ],
    reason: (action: Action | 'draft') => action === 'reject' ? t('ops.subscription_offer_rejection_reason')
      : say('Reason (required)', 'السبب (مطلوب)'),
    actions: {
      approve: { review: say('Review approval', 'مراجعة الموافقة'), confirm: say('Approve', 'موافقة'), done: say('Offer approved.', 'تمت الموافقة على العرض.'),
        effect: say('Approval alone does not show this offer to makers. The same Owner must publish it.',
          'الموافقة وحدها لا تُظهر العرض للصنّاع. يجب أن ينشره المالك نفسه.') },
      reject: { review: t('ops.subscription_offer_reject'), confirm: t('ops.subscription_offer_reject'), done: t('ops.subscription_offer_rejected'),
        effect: say('This version cannot be approved later. The author can send a corrected version.',
          'لا يمكن الموافقة على هذه النسخة لاحقًا. يمكن لكاتبها إرسال نسخة مصحّحة.') },
      publish: { review: say('Review publication', 'مراجعة النشر'), confirm: say('Publish', 'نشر'), done: say('Offer published.', 'نُشر العرض.'),
        effect: say('Makers in this scope can accept it during the dates shown. Makers who already accepted keep their terms. Publishing collects no payment.',
          'يمكن للصنّاع ضمن هذا النطاق قبوله خلال التواريخ الموضّحة. من قبلوا سابقًا يحتفظون بشروطهم. لا يُحصّل النشر أي دفعة.') },
      retire: { review: say('Review retirement', 'مراجعة الإيقاف'), confirm: say('Retire', 'إيقاف'), done: say('Offer retired.', 'أُوقف العرض.'),
        effect: say('Makers can no longer accept it. Makers who already accepted keep their terms.',
          'لن يتمكن الصنّاع من قبوله بعد الآن. من قبلوا سابقًا يحتفظون بشروطهم.') },
    } satisfies Record<Action, object>,
  };
}

export function useProblem() {
  const { locale } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  return {
    read: (error: unknown) => error instanceof ApiError && error.code === 'subscription_disabled'
      ? say('Subscription offers are turned off in this environment.', 'عروض الاشتراك متوقفة في هذه البيئة.')
      : say('Offers could not be read. Refresh to try again.', 'تعذّرت قراءة العروض. حدّث الصفحة وحاول مجددًا.'),
    command: (code: string) => {
      switch (code) {
        case 'offer_version_changed': case 'offer_stage_changed': case 'conflict':
          return say('The offer changed before this was saved. Nothing was saved. Check the current version.',
            'تغيّر العرض قبل الحفظ. لم يُحفظ شيء. تحقّق من النسخة الحالية.');
        case 'offer_expired': return say('This offer has already closed. Nothing was saved.', 'أُغلق هذا العرض بالفعل. لم يُحفظ شيء.');
        case 'retire_offer_first': return say('Retire the live offer before saving a new version. Nothing was saved.',
          'أوقف العرض المتاح قبل حفظ نسخة جديدة. لم يُحفظ شيء.');
        case 'forbidden': case 'distinct_owner_required': case 'offer_approver_required':
          return say('You are not allowed to do this. Nothing was saved.', 'غير مسموح لك بهذا الإجراء. لم يُحفظ شيء.');
        default: return say('The request was refused. Nothing was saved. Check the details.', 'رُفض الطلب. لم يُحفظ شيء. تحقّق من التفاصيل.');
      }
    },
    status: (status: 'blocked' | 'busy' | 'changed' | 'unavailable') => status === 'unavailable'
      ? say('This browser cannot keep a safe record of the request, so nothing was sent.', 'لا يستطيع هذا المتصفح حفظ سجل آمن للطلب، لذلك لم يُرسل شيء.')
      : say('Another request is in progress. Nothing was sent.', 'هناك طلب آخر قيد التنفيذ. لم يُرسل شيء.'),
  };
}
