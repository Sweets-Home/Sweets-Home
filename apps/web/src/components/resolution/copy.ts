import { useLocale } from '../../lib/locale';

const labels = {
  missing_item: ['Missing item', 'منتج مفقود'], opening: ['Problem on opening', 'مشكلة عند الفتح'],
  safety: ['Food safety or allergy', 'سلامة الغذاء أو الحساسية'], visible_defect: ['Visible defect or mismatch', 'عيب ظاهر أو منتج مختلف'],
  taste: ['Taste or preference', 'الطعم أو التفضيل'], open: ['Open', 'مفتوحة'], escalated: ['Escalated', 'أُحيلت للمختصين'],
  assessed: ['Safety assessed', 'تقييم السلامة مكتمل'], awaiting_finance: ['Awaiting Finance', 'بانتظار المالية'],
  awaiting_maker: ['Awaiting maker', 'بانتظار الصانع'], awaiting_execution: ['Awaiting execution', 'بانتظار التنفيذ'],
  under_review: ['Under review', 'قيد المراجعة'], reversed: ['Reversed', 'تم نقض القرار'], decided: ['Decided', 'صدر القرار'],
  verifying: ['Verifying refund', 'جارٍ التحقق من الاسترداد'], closed: ['Closed', 'مغلقة'],
  independent: ['Independent review', 'مراجعة مستقلة'], joint_reconsideration: ['Joint reconsideration', 'إعادة نظر مشتركة'],
  initial: ['Initial review', 'المراجعة الأولية'], no_remedy: ['No remedy', 'لا تعويض'], owed: ['Existing refund', 'استرداد مستحق'],
  maker_debit: ['Proposed maker debit', 'خصم مقترح من الصانع'], accepted: ['Accepted', 'مقبول'], objected: ['Objected', 'اعتراض مسجّل'],
  pending: ['Pending', 'قيد الانتظار'], rejected: ['Rejected', 'مرفوض'], granted: ['Granted', 'مُنحت الصلاحية'],
  revoked: ['Revoked', 'أُلغيت الصلاحية'], recorded: ['Recorded', 'مسجّل'], suspended: ['Suspended', 'موقوف'],
  lifted: ['Restriction lifted', 'رُفع الإيقاف'], upheld: ['Restriction upheld', 'تأييد الإيقاف'],
  approve: ['Approve', 'الموافقة'], reject: ['Reject', 'الرفض'], lift: ['Lift restriction', 'رفع الإيقاف'],
  uphold: ['Uphold decision', 'تأييد القرار'], reverse: ['Reverse decision', 'نقض القرار'],
  grant: ['Grant access', 'منح صلاحية'], revoke: ['Revoke access', 'سحب صلاحية'],
  platform_bank: ['Platform bank change', 'تغيير حساب المنصة'], refund_limit: ['Refund authority limit', 'حد صلاحية الاسترداد'],
  suspend: ['Suspend new orders', 'إيقاف الطلبات الجديدة'],
  photo: ['Photo', 'صورة'], record: ['Record', 'سجل'], message: ['Message', 'رسالة'], specification: ['Specification', 'مواصفات'],
  statement: ['Add a statement', 'إضافة بيان'], assess_safety: ['Assess safety', 'تقييم السلامة'],
  decide: ['Record a decision', 'تسجيل قرار'], finance_review: ['Confirm Finance review', 'تأكيد المراجعة المالية'],
  withdraw: ['Withdraw proposal', 'سحب المقترح'], release: ['Review for release', 'مراجعة طلب التنفيذ'],
  execute: ['Refund obligation recorded', 'تم تسجيل التزام الاسترداد'],
  accept: ['Accept proposed debit', 'قبول الخصم المقترح'], object: ['Object to debit', 'الاعتراض على الخصم'],
  appeal: ['Appeal decision', 'الاعتراض على القرار'], review: ['Review appeal', 'مراجعة الاعتراض'],
  close: ['Close case', 'إغلاق الحالة'], reopen: ['Reopen case', 'إعادة فتح الحالة'],
  customer: ['Customer', 'العميل'], maker: ['Maker', 'الصانع'], support: ['Support', 'الدعم'],
  intake: ['Report window', 'فترة الإبلاغ'], objection: ['Objection', 'الاعتراض'],
  SUP: ['Support', 'الدعم'], OWN: ['Owner', 'المالك'], FIN: ['Finance', 'المالية'],
  LEAD: ['Team lead', 'قائد الفريق'], COMP: ['Compliance', 'الامتثال'],
  due: ['Due', 'مستحق'], processing: ['Processing', 'قيد التنفيذ'], settled: ['Settled', 'تم الاسترداد'],
  failed: ['Failed', 'فشل'], superseded: ['Superseded', 'تم الاستبدال'],
  item: ['Item', 'منتج'], batch: ['Batch', 'دفعة'], store: ['Store', 'المتجر'],
  actor: ['Actor', 'منفذ الإجراء'], vote: ['Vote', 'تصويت'], response: ['Response', 'رد'], execution: ['Execution', 'تنفيذ'],
  confirm: ['I confirm this action', 'أؤكد هذا الإجراء'], id: ['Request ID', 'معرّف الطلب'], reason: ['Reason', 'السبب'],
  personId: ['Person ID', 'معرّف الشخص'], grantId: ['Grant ID', 'معرّف الصلاحية'], marketId: ['Market ID', 'معرّف السوق'],
  expiresAt: ['Expiry', 'انتهاء الصلاحية'], role: ['Role', 'الدور'], amountMinor: ['Amount in minor units', 'المبلغ بأصغر وحدة نقدية'],
  makerId: ['Maker ID', 'معرّف الصانع'], evidenceRef: ['Evidence ID', 'معرّف الدليل'],
  responseDueAt: ['Response deadline', 'موعد الرد'], providerChangeRef: ['Provider change ID', 'معرّف التغيير لدى المزوّد'],
  currency: ['Currency', 'العملة'], action: ['Action', 'الإجراء'], busy: ['Sending…', 'جارٍ الإرسال…'],
  yourStatement: ['Your statement', 'بيانك'], retry: ['Retry same request', 'إعادة إرسال الطلب نفسه'],
  unknown: ['Unavailable', 'غير متاح'], lookup: ['Load request', 'عرض الطلب'], cases: ['Support cases', 'حالات الدعم'],
  caseId: ['Case ID', 'معرّف الحالة'], remedy: ['Refund obligation ID', 'معرّف التزام الاسترداد'],
  actions: ['Next action', 'الإجراء التالي'], amount: ['Amount', 'المبلغ'], orderId: ['Order ID', 'معرّف طلب الشراء'],
  refresh: ['Refresh', 'تحديث'], loading: ['Loading…', 'جارٍ التحميل…'], deadline: ['Appeal review', 'مراجعة الاعتراض'],
  note: ['A deadline prompts review. It never decides fault.', 'يستدعي انتهاء المهلة المراجعة ولا يحدد المسؤولية.'],
  empty: ['No cases to show.', 'لا توجد حالات لعرضها.'], choose: ['Choose an option', 'اختر أحد الخيارات'],
} as const;

export function useWords() {
  const { locale } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  const label = (key: string) => (Object.hasOwn(labels, key) ? labels[key as keyof typeof labels] : labels.unknown)[locale === 'ar' ? 1 : 0];
  return { label, say };
}
