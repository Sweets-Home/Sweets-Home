'use client';

import { ApiError, newIdempotencyKey } from '@sah/contracts';
import type { StaffRole } from '@sah/domain';
import { createElement, useEffect, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { hasStaffRole } from '../../lib/staff-access';

const phrases: Record<string, [string, string]> = {
  restricted: ['Store restricted', 'المتجر مقيّد'], inactive_store: ['Store inactive', 'المتجر غير نشط'],
  insufficient_orders: ['Fewer decided orders than required', 'عدد الطلبات المحسومة دون المطلوب'],
  insufficient_reviews: ['More verified reviews needed', 'نحتاج إلى تقييمات موثقة إضافية'],
  low_success: ['Success below the required rate', 'نسبة النجاح دون الحد المطلوب'],
  low_rating: ['Rating below the required average', 'متوسط التقييم دون الحد المطلوب'],
  policy_unavailable: ['Policy unavailable', 'السياسة غير متاحة'], refresh_pending: ['Update pending', 'بانتظار التحديث'],
  published: ['Published', 'منشور'], hidden: ['Hidden', 'مخفي'], removed: ['Removed', 'محذوف'],
  privacy: ['Privacy', 'الخصوصية'], abuse: ['Abuse', 'إساءة'], spam: ['Spam', 'محتوى مزعج'], cleared: ['Cleared', 'لا توجد مخالفة'],
  report: ['Report', 'بلاغ'], hide: ['Hide', 'إخفاء'], remove: ['Remove', 'حذف'], reinstate: ['Reinstate', 'إعادة نشر'],
  basic: ['Basic', 'أساسي'], premium: ['Premium', 'مميّز'], marketplace: ['Marketplace', 'السوق'], acquired: ['Referral', 'إحالة'],
  local_area: ['Local market', 'السوق المحلي'], region: ['Region', 'المنطقة'], country: ['Country', 'الدولة'], global: ['Global', 'عالمي'],
  provisional: ['Provisional', 'مؤقت'], closed: ['Closed', 'مغلق'], allocated: ['Allocated', 'مخصّص'], paid: ['Paid by provider', 'دفعها المزوّد'],
  awaiting_next_payout: ['Awaiting next payout', 'بانتظار الدفعة القادمة'], finance_review: ['Finance review', 'مراجعة مالية'],
  planned: ['Planned', 'مخطط'], disputed: ['Disputed', 'متنازع عليه'], zero: ['No change', 'لا تغيير'],
  open: ['Open', 'مفتوح'], rechecking: ['Rechecking', 'جارٍ التحقق'], resolved: ['Resolved', 'تم الحل'],
  ambiguous_source: ['Source unclear', 'المصدر غير واضح'], disputed_allocation: ['Allocation disputed', 'توزيع محل نزاع'],
  unreconciled_totals: ['Unreconciled totals', 'إجماليات غير متطابقة'], tier_posting: ['Commission posting', 'قيد العمولة'],
  due: ['Due', 'مستحق'], processing: ['Processing', 'قيد المعالجة'], settled: ['Settled', 'تمت التسوية'],
  failed: ['Failed', 'أخفق'], superseded: ['Superseded', 'تم الاستبدال'],
  completed: ['Completed', 'مكتمل'], partial_product_retained: ['Partial refund', 'استرداد جزئي'],
  full_product_refund: ['Full product refund', 'استرداد كامل للمنتجات'], verified_no_show: ['Verified absence', 'غياب موثّق'],
  signup_login_rejected: ['Sign-in failed. Check your details before trying again.', 'تعذر تسجيل الدخول. تحقّق من بياناتك قبل المحاولة مجددًا.'],
  signup_unconfirmed: ['Check whether registration completed by signing in.', 'تحقق من اكتمال التسجيل عن طريق تسجيل الدخول.'],
  tier_policy_time_taken: ['A change already starts at that time. Choose another date.', 'يوجد تغيير في هذا الوقت. اختر تاريخًا آخر.'],
  invalid_policy: ['Check the counts, future effective time and reason.', 'تحقق من الأعداد ووقت التفعيل المستقبلي والسبب.'],
  review_edit_closed: ['The edit period has ended.', 'انتهت مهلة التعديل.'],
  review_submission_closed: ['The review period has ended.', 'انتهت مهلة التقييم.'],
  review_exists: ['A review already exists. Check its status.', 'يوجد تقييم سابق. تحقق من حالته.'],
  tier_policy_changed: ['Policy changed. Review the latest version before confirming again.', 'تغيّرت السياسة. راجع أحدث إصدار قبل تأكيده مجددًا.'],
  week_not_closed: ['This week is awaiting its closing calculation.', 'هذا الأسبوع بانتظار حساب الإغلاق.'],
  week_evidence_pending: ['The weekly evidence is still being verified.', 'يجري التحقق من سجلات الأسبوع.'],
};
export function useWords() {
  const l = useLocale();
  const s = (en: string, ar: string) => l.locale === 'ar' ? ar : en;
  const label = (key?: string | null) => key && Object.hasOwn(phrases, key) ? s(...phrases[key]) : s('Unavailable', 'غير متاح');
  const number = (v: number) => v.toLocaleString(l.locale, { maximumFractionDigits: 4 });
  const pct = (v: number) => (v / 10000).toLocaleString(l.locale, { style: 'percent', maximumFractionDigits: 2 });
  const problem = (error: unknown) => {
    if (error instanceof ApiError) {
      if (Object.hasOwn(phrases, error.code)) return label(error.code);
      if (error.status === 401) return s('Sign in again to check the result.', 'سجّل الدخول مجددًا للتحقق من النتيجة.');
      if ([403, 404].includes(error.status)) return s('Unavailable for this account.', 'غير متاح لهذا الحساب.');
      if (error.status === 409) return s('The record changed. Reload before continuing.', 'تغيّر السجل. أعد تحميله قبل المتابعة.');
      if (error.status === 422) return s('Check the fields and remove any private details.', 'تحقق من الحقول واحذف أي بيانات خاصة.');
    }
    return s('The result is unknown. Check the latest record before trying again.', 'النتيجة غير مؤكدة. تحقق من أحدث سجل قبل المحاولة مجددًا.');
  };
  const { market } = useApi();
  const time = (iso: string, zone = market?.timezone ?? 'UTC') => {
    const date = new Intl.DateTimeFormat(l.locale, { year: 'numeric', month: 'short', day: 'numeric', timeZone: zone });
    const clock = new Intl.DateTimeFormat(l.locale, { hour: '2-digit', minute: '2-digit', timeZoneName: 'short', timeZone: zone });
    const value = new Date(iso);
    return '\u2068' + date.format(value) + ' · ' + clock.format(value) + '\u2069';
  };
  return { ...l, s, label, number, pct, problem, time };
}

export function useTask() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const lock = useRef(false);
  const live = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function run(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setError(undefined); setPending(true);
    try { await task(); } catch (e) { if (live.current) setError(e); }
    finally { lock.current = false; if (live.current) setPending(false); }
  }
  return { run, pending, error, clear: () => setError(undefined), live: () => live.current };
}
export const key = () => ({ idempotencyKey: newIdempotencyKey() });
export const field = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
export const scopeKey = (api: ReturnType<typeof useApi>) => JSON.stringify([api.storage.scope, api.marketId, api.person?.personId, api.ownedMaker?.id]);
export function own(api: ReturnType<typeof useApi>) {
  return api.mode === 'real' && !api.restoring && api.person && api.ownedMaker?.personId === api.person.personId
    && api.ownedMaker.marketId === api.marketId && api.market?.id === api.marketId;
}

export function usePermit() {
  const api = useApi();
  const [now, setNow] = useState(Date.now);
  const grants = api.person?.grants;
  useEffect(() => {
    const refresh = () => setNow(Date.now());
    const next = Math.min(...(grants ?? []).flatMap(g => g.expiresAt && Date.parse(g.expiresAt) > Date.now() ? [Date.parse(g.expiresAt)] : []));
    const timer = isFinite(next) ? setTimeout(refresh, Math.min(2147483647, Math.max(1, next - Date.now()))) : undefined;
    window.addEventListener('focus', refresh);
    return () => { clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [grants, now]);
  const allowed = (roles: StaffRole[], scope: string | null = api.marketId) =>
    api.mode === 'real' && api.market?.id === api.marketId && !api.restoring && !!grants && hasStaffRole(grants, roles, scope, Date.now());
  const check = async (roles: StaffRole[], scope: string | null = api.marketId) => {
    if (!allowed(roles, scope) || !api.isSessionCurrent()) throw new ApiError(403, 'missing_grant');
    const me = await api.client.me();
    if (me.personId !== api.person?.personId || !allowed(roles, scope) || !hasStaffRole(me.grants, roles, scope)
      || !api.isSessionCurrent()) throw new ApiError(403, 'missing_grant');
  };
  return { allowed, check };
}


export function Fault({ error }: { error: unknown }) {
  const { problem } = useWords();
  const ref = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (error) ref.current?.focus(); }, [error]);
  return error ? createElement('p', { className: 'notice error', tabIndex: -1, role: 'alert', ref }, problem(error)) : null;
}

export function PlanStyle() {
  return createElement('style', {}, `
    .p05{min-width:0;margin-block:1.15rem;overflow-wrap:anywhere;line-height:1.55}
    .p05 *{min-inline-size:0;max-inline-size:100%}
    .p05 p{margin-block:.35rem}
    .p05 h2,.p05 h3{margin-block:.3rem .6rem}
    .p05 h2{font-size:clamp(1.25rem,2.8vw,1.65rem)}
    .p05 .pgrid{display:grid;gap:1rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));margin-block:.8rem}
    .p05 .tile{padding:1rem;background:#f9f3eb;border-radius:.8rem;border:1px solid var(--line)}
    .p05 .metric{display:block;font-size:clamp(1.4rem,4vw,2.05rem);font-weight:750;color:var(--brand-deep);line-height:1.3}
    .p05 .warm{color:#77301b;background:#ffead3;padding:.4rem .7rem;border-radius:.5rem}
    .p05 .good{color:#174f41;background:#e3f3ea;border-radius:.65rem;padding:.35rem .65rem;font-weight:700;display:inline-block}
    .p05 .tag{background:#f6e4eb;color:#6e1b3d;display:inline-block;border-radius:.5rem;padding:.25rem .65rem;font-weight:675}
    .p05 .rule{border-block-start:1px solid var(--line);padding-block:.85rem}
    .p05 .stars{color:#8d4600;font-size:1.35rem;letter-spacing:.08em}
    .p05 .choices{display:flex;gap:.45rem;flex-wrap:wrap}
    .p05 .choices label{cursor:pointer;display:flex;align-items:center;gap:.35rem;padding:.5rem;border:1px solid var(--line);border-radius:.7rem;min-block-size:44px}
    .p05 .choices label:has(:checked){color:var(--brand-deep);background:#fde7c6;border-color:var(--brand)}
    .p05 .choices input,.p05 input[type=checkbox]{width:1.2rem;min-height:1.2rem;accent-color:var(--brand);margin-inline:.2rem}
    .p05 label{font-weight:650;display:block}
    .p05 input,.p05 select,.p05 textarea{margin-block-start:.3rem;font-size:1rem}
    .p05 textarea{width:100%;background:var(--white);border:1px solid #b59b8b;border-radius:.6rem;resize:vertical;padding:.7rem;font:inherit;font-weight:400}
    .p05 button,.p05 .button{white-space:normal;overflow-wrap:anywhere}
    .p05 summary{cursor:pointer;font-weight:700;padding-block:.7rem;color:var(--brand-deep)}
    .p05 progress{width:100%;height:.7rem;accent-color:#7b2637}
    .p05 .mono{font-family:ui-monospace,monospace;font-size:.88em}
    .p05 .panel{min-width:0}
    .p05 .rating-text{white-space:pre-wrap}
    .p05 [role=alert]:focus{outline:3px solid var(--focus);outline-offset:3px}
    @media(max-width:34rem){.p05 .actions>*{flex:1 1 100%}.p05.panel,.p05 .tile{padding:.85rem}.p05 .choices{gap:.22rem}}
  `);
}
