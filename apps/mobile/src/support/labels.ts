import { useSupportText } from './shared';

export function useCaseLabels() {
  const { text } = useSupportText();
  return {
    issue: {
      safety: text('Food safety or allergy', 'سلامة الغذاء أو الحساسية'),
      missing_item: text('Missing item', 'صنف مفقود'),
      opening: text('Problem on opening', 'مشكلة عند فتح العبوة'),
      visible_defect: text('Visible defect or mismatch', 'عيب ظاهر أو صنف غير مطابق'),
      taste: text('Taste', 'المذاق'),
    },
    evidence: {
      photo: text('Photo', 'صورة'), message: text('Message', 'رسالة'),
      specification: text('Specification', 'مواصفات'), record: text('Record', 'سجل'),
    },
    status: {
      open: text('Report received', 'تم استلام البلاغ'),
      escalated: text('Referred to the safety team', 'أُحيل البلاغ إلى فريق السلامة'),
      assessed: text('Safety assessment recorded', 'سُجّل تقييم السلامة'),
      awaiting_finance: text('Awaiting finance review', 'بانتظار المراجعة المالية'),
      awaiting_maker: text('Awaiting maker response', 'بانتظار رد الطباخ'),
      awaiting_execution: text('Awaiting processing', 'بانتظار التنفيذ'),
      under_review: text('Under review', 'قيد المراجعة'),
      reversed: text('Decision reversed', 'أُلغي القرار'),
      decided: text('Decision issued', 'صدر القرار'),
      verifying: text('Checking refund status', 'جارٍ التحقق من الاسترداد'),
      closed: text('Case closed', 'أُغلقت الحالة'),
    },
    review: {
      independent: text('Independent review', 'مراجعة مستقلة'),
      joint_reconsideration: text('Joint reconsideration', 'إعادة نظر مشتركة'),
    },
    deadline: {
      intake: text('Reporting window ends', 'نهاية مهلة البلاغ'),
      maker: text('Maker reply', 'رد الطباخ'),
      support: text('First support review', 'المراجعة الأولى للدعم'),
      objection: text('Maker objection deadline', 'آخر موعد لاعتراض الطباخ'),
      appeal: text('Appeal review target', 'الموعد المستهدف لمراجعة الاستئناف'),
    },
    outcome: {
      no_remedy: text('No remedy awarded', 'لم يُقرّر تعويض'),
      owed: text('Refund owed', 'استرداد مستحق'),
      maker_debit: text('Deduction from maker earnings', 'خصم من مستحقات الطباخ'),
      uphold: text('Uphold', 'تأييد القرار'), reverse: text('Reverse', 'إلغاء القرار'),
    },
    event: {
      open: text('Report filed', 'تقديم البلاغ'), statement: text('Statement added', 'إضافة إفادة'),
      assess_safety: text('Safety assessment', 'تقييم السلامة'), decide: text('Decision', 'قرار'),
      finance_review: text('Finance review', 'مراجعة مالية'), withdraw: text('Proposal withdrawn', 'سحب المقترح'),
      release: text('Released for processing', 'إحالة للتنفيذ'), accept: text('Acceptance', 'قبول'),
      execute: text('Refund obligation recorded', 'تم تسجيل التزام الاسترداد'),
      object: text('Objection', 'اعتراض'), appeal: text('Appeal', 'استئناف'),
      review: text('Review', 'مراجعة'), close: text('Closure', 'إغلاق'), reopen: text('Reopened', 'إعادة فتح'),
    },
  };
}
