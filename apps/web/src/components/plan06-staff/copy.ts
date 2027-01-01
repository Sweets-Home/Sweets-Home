import { useLocale } from '../../lib/locale';

const labels = {
  paid: ['Paid', 'مدفوع'], pending: ['Pending', 'قيد الانتظار'], failed: ['Failed', 'فشلت العملية'],
  invoiced: ['Invoice issued', 'صدرت الفاتورة'], granted: ['Grant started', 'بدأت المنحة'],
  period_ended: ['Period ended', 'انتهت الفترة'], grant_scheduled: ['Grant scheduled', 'جُدولت المنحة'],
  renewal_stopped: ['Renewal stopped', 'توقّف التجديد'], preference_changed: ['Preference changed', 'تغيّر التفضيل'],
  fallback: ['Returned to Basic', 'عودة إلى الخطة الأساسية'], correction: ['Correction', 'تصحيح'],
  scheduled: ['Scheduled', 'مجدول'], expired: ['Expired', 'منتهي الصلاحية'], canceled: ['Canceled', 'ملغى'],
  grace: ['Grace period', 'فترة السماح'], grant: ['Grant', 'منحة'], first: ['Initial invoice', 'فاتورة أولى'],
  renewal: ['Renewal', 'تجديد'], website: ['Website', 'الموقع الإلكتروني'], earnings: ['Earnings', 'الأرباح'],
  settled: ['Settled', 'تمت التسوية'], open: ['Open', 'مفتوح'], investigating: ['Investigating', 'قيد التحقق'],
  duplicate_success: ['Duplicate payment', 'دفعة مكررة'], unmatched_success: ['Unmatched payment', 'دفعة بلا مطابقة'],
  stale_consent: ['Outdated consent', 'موافقة قديمة'], expired_uncertainty: ['Confirmation overdue', 'تأخر التأكيد'],
  unmatched_claim: ['Unmatched claim', 'مطالبة بلا مطابقة'], coverage_mismatch: ['Coverage mismatch', 'اختلاف التغطية'],
  allocation_mismatch: ['Allocation mismatch', 'اختلاف التخصيص'], journal_mismatch: ['Journal mismatch', 'اختلاف القيد'],
  contradictory_result: ['Conflicting results', 'نتائج متعارضة'], invalid_evidence: ['Invalid evidence', 'دليل غير صالح'],
  claim_mismatch: ['Claim mismatch', 'اختلاف المطالبة'], review_pending: ['Review pending', 'بانتظار المراجعة'],
  evidence_reused: ['Reused evidence', 'دليل مستخدم سابقًا'], invalid_time: ['Invalid time', 'وقت غير صالح'],
  after_deadline: ['After deadline', 'بعد المهلة'], after_cancellation: ['After cancellation', 'بعد الإلغاء'],
  first_anchor: ['First billing date', 'أول موعد للفوترة'], coverage_conflict: ['Coverage conflict', 'تعارض التغطية'],
  anchor_changed_before_dispatch: ['Billing date changed before submission', 'تغيّر موعد الفوترة قبل الإرسال'],
  unverified_response: ['Unverified response', 'رد غير موثّق'], review_timing: ['Check timing', 'مراجعة التوقيت'],
  post_settlement_refund: ['Refund after settlement', 'استرداد بعد التسوية'], other_review: ['Other review', 'مراجعة أخرى'],
  checking_consent: ['Checking consent', 'جارٍ التحقق من الموافقة'],
  checking_allocation: ['Checking allocation', 'جارٍ التحقق من التخصيص'],
  awaiting_provider_confirmation: ['Awaiting provider confirmation', 'بانتظار تأكيد مزوّد الدفع'],
  confirming_duplicate: ['Checking for duplicate payment', 'جارٍ التحقق من تكرار الدفعة'],
  referred_for_approved_remedy: ['Referred for an approved remedy', 'أُحيل لاتخاذ إجراء معتمد'],
} as const;

export function useCopy() {
  const { locale, money, ui } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  return {
    say,
    label: (key: keyof typeof labels) => labels[key][locale === 'ar' ? 1 : 0],
    unknown: ui('unknown'),
    amount: (minor: number | null) => minor === null ? ui('unknown') : money(minor, 'USD', 2),
    number: (n: number) => n.toLocaleString(locale, { useGrouping: false }),
  };
}
