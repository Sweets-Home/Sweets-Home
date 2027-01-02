import { ApiError, type Subscriptions as S } from '@sah/contracts';
import type { ReactNode } from 'react';
import { useLocale } from '../../lib/locale';
import type { PlanCommand, Reply } from './commands';

/** Arabic is draft pending the bilingual review. */
export function usePlanText(zone: string) {
  const { locale, money } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  const price = (minor: number) => money(minor, 'USD', 2);
  const when = (iso: string): ReactNode => {
    const at = new Date(iso);
    const part = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone: zone, calendar: 'gregory', ...options }).format(at);
    const offset = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at)
      .find(p => p.type === 'timeZoneName')!.value.replace('GMT', 'UTC');
    return <time dateTime={iso}>{part({ year: 'numeric', month: 'short', day: 'numeric' })} <bdi dir="ltr">{part({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })} ({offset})</bdi></time>;
  };
  const choice = (c: S.Choice, s?: S.Summary) => {
    if (c.action === 'cancel') return say('Stop renewal', 'إيقاف التجديد');
    if (!('route' in c)) return s?.renewal?.route === 'website' ? say('Remove renewal choice', 'إزالة طريقة التجديد') : say('Stop using earnings', 'إيقاف استخدام الأرباح');
    const website = c.route === 'website';
    return c.action === 'future' ? website ? say('Pay monthly on the website', 'الدفع شهريًا عبر الموقع') : say('Use earnings monthly', 'استخدام الأرباح شهريًا')
      : website ? say('Pay this invoice on the website', 'دفع هذه الفاتورة عبر الموقع') : say('Use earnings for this invoice', 'استخدام الأرباح لهذه الفاتورة');
  };
  return {
    say, price, when, choice,
    effect({ choice: c, transition: t }: S.FundingPreview['preview']) {
      if (c.action === 'cancel') return t.coverageAfter === 'immediate' ? say('Premium ends when you confirm.', 'تنتهي الخطة المميّزة عند التأكيد.')
        : say('Premium stays active until the date shown, then does not renew.', 'تبقى الخطة المميّزة فعّالة حتى التاريخ الموضّح ثم لا تتجدّد.');
      if (!('route' in c)) return t.futureRoute === 'website' ? say('No renewal method will be set.', 'لن تُحدَّد طريقة للتجديد.')
        : say('Earnings will not be used for this or later renewals.', 'لن تُستخدم الأرباح لهذا التجديد أو لما بعده.');
      if (c.action === 'future') return c.route === 'website'
        ? say('Each month you will be asked to pay on this website. Later months follow the prices in your accepted terms.', 'سيُطلب منك الدفع عبر هذا الموقع كل شهر. تتبع الأشهر التالية الأسعار الواردة في شروطك المقبولة.')
        : say('Each month the full amount is taken from your eligible earnings. Later months follow the prices in your accepted terms.', 'يُخصم المبلغ الكامل من أرباحك المؤهلة كل شهر. تتبع الأشهر التالية الأسعار الواردة في شروطك المقبولة.');
      return c.route === 'website' ? say('This invoice only. You still need to pay before the deadline.', 'هذه الفاتورة فقط. ما زال عليك الدفع قبل انتهاء المهلة.')
        : say('This invoice only. It is taken once your eligible earnings cover the full amount.', 'هذه الفاتورة فقط. يُخصم المبلغ عندما تغطي أرباحك المؤهلة قيمتها كاملة.');
    },
    consent({ choice: c, period }: S.FundingPreview['preview']) {
      const amount = price(period.totalMinor);
      if (c.action === 'cancel') return say('I want to stop future renewals.', 'أريد إيقاف التجديدات القادمة.');
      if (!('route' in c)) return say('I want to remove this renewal permission.', 'أريد إلغاء إذن التجديد هذا.');
      if (c.action === 'future') return c.route === 'earnings'
        ? say('I allow a deduction from my eligible earnings each month, at the prices in my accepted terms, until I stop it.', 'أسمح بالخصم من أرباحي المؤهلة كل شهر بالأسعار الواردة في شروطي المقبولة إلى أن أوقفه.')
        : say('I choose to be asked for payment on this website each month. This does not allow deductions from my earnings.', 'أختار أن يُطلب مني الدفع عبر هذا الموقع كل شهر. لا يسمح هذا بالخصم من أرباحي.');
      return c.route === 'earnings'
        ? say(`I allow a deduction of ${amount} from my eligible earnings for this invoice only.`, `أسمح بخصم ${amount} من أرباحي المؤهلة لهذه الفاتورة فقط.`)
        : say(`I choose to pay this ${amount} invoice on this website. This does not allow a deduction from my earnings.`, `أختار دفع هذه الفاتورة بقيمة ${amount} عبر هذا الموقع. لا يسمح هذا بالخصم من أرباحي.`);
    },
    /** What a saved, unconfirmed command was asking for. */
    request(c: PlanCommand): string {
      switch (c.kind) {
        case 'quote': return say('Plan offer request', 'طلب عرض الخطة');
        case 'enroll': return say('Plan acceptance', 'قبول الخطة') + ' · ' + price(c.view.quote.premium?.dueNow.totalMinor ?? 0);
        case 'pay': return say('Website payment', 'الدفع عبر الموقع') + ' · ' + price(c.invoice.invoice.dueMinor);
        case 'preview': return choice(c.choice, c.summary) + ' · ' + say('Preview only', 'معاينة فقط');
        case 'confirm': return choice(c.view.preview.choice, c.summary);
      }
    },
    /** Reports only what the receipt proves. */
    result(reply: Reply): { text: string; failed: boolean } | null {
      const pending = { failed: false, text: say('The payment is still being confirmed. Do not pay again.', 'ما زال الدفع قيد التأكيد. لا تدفع مرة أخرى.') };
      const failed = { failed: true, text: say('The payment was not completed. No amount was collected.', 'لم يكتمل الدفع. لم يُحصّل أي مبلغ.') };
      if (reply.kind === 'enroll') {
        const { status } = reply.value.receipt;
        return status === 'settled' ? { failed: false, text: say('Payment confirmed. Premium is active.', 'تأكد الدفع. الخطة المميّزة فعّالة.') }
          : status === 'granted' ? { failed: false, text: say('Your free grant is recorded. See its dates below.', 'سُجّلت منحتك المجانية. راجع تواريخها أدناه.') }
            : status === 'reconcile' ? pending : failed;
      }
      if (reply.kind === 'pay') {
        const { status } = reply.value.receipt;
        return status === 'settled' ? { failed: false, text: say('Payment confirmed.', 'تأكد الدفع.') } : status === 'failed' ? failed : pending;
      }
      return null;
    },
    readError: (error: unknown) => error instanceof ApiError && error.code === 'subscription_disabled'
      ? say('Plans are turned off in this environment.', 'الخطط متوقفة في هذه البيئة.')
      : say('Your plan could not be read. Refresh to try again.', 'تعذّرت قراءة خطتك. حدّث الصفحة وحاول مجددًا.'),
    refused: (code: string) => code === 'forbidden' ? say('You are not allowed to do this. Nothing was saved.', 'غير مسموح لك بهذا الإجراء. لم يُحفظ شيء.')
      : say('The terms or your plan changed. Nothing was saved. Review the current details.', 'تغيّرت الشروط أو خطتك. لم يُحفظ شيء. راجع التفاصيل الحالية.'),
    unsent: (status: 'blocked' | 'busy' | 'changed' | 'unavailable') => status === 'unavailable'
      ? say('This browser cannot keep a safe record of the request, so nothing was sent.', 'لا يستطيع هذا المتصفح حفظ سجل آمن للطلب، لذلك لم يُرسل شيء.')
      : say('Another request is in progress. Nothing was sent.', 'هناك طلب آخر قيد التنفيذ. لم يُرسل شيء.'),
  };
}
