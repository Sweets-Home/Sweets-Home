'use client';

import type { Subscriptions as S } from '@sah/contracts';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { PlanCommand } from './commands';
import { usePlanText } from './text';
import styles from './manage.module.css';

function Panel({ title, children }: { title: string; children: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <section className={styles.review} aria-label={title}><h3 ref={heading} tabIndex={-1}>{title}</h3>{children}</section>;
}
function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className={styles.facts}>{rows.map(([label, value]) => value !== null && <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>;
}

export function ChangeReview({ summary, view, zone, stale, locked, confirm, close }: {
  summary: S.Summary; view: S.FundingPreview; zone: string; stale: boolean; locked: boolean; confirm: () => void; close: () => void;
}) {
  const t = usePlanText(zone);
  const { say, price, when } = t;
  const id = useId();
  const [agreed, setAgreed] = useState(false);
  const { preview: p } = view;
  const { coverageAfter } = p.transition;
  const paying = p.choice.action === 'future' || p.choice.action === 'invoice';
  const immediately = say('When you confirm', 'عند التأكيد');
  return <Panel title={say('Review this change', 'مراجعة هذا التغيير')}>
    <p><strong>{t.choice(p.choice, summary)}</strong></p>
    <p>{t.effect(p)}</p>
    {p.transition.canStillSettle === 'reconcile' && <p>{say('A payment already in progress is still being checked and may complete.',
      'هناك دفعة جارية ما زالت قيد التحقق وقد تكتمل.')}</p>}
    <Facts rows={[
      [p.choice.action === 'future' ? say('First monthly amount', 'أول مبلغ شهري') : say('Invoice amount', 'قيمة الفاتورة'), paying ? price(p.period.totalMinor) : null],
      [say('Takes effect', 'يسري من'), p.effective === 'immediate' ? immediately : when(p.effective)],
      [say('Premium until', 'الخطة المميّزة حتى'), coverageAfter === null ? null : coverageAfter === 'immediate' ? immediately : when(coverageAfter)],
      [say('Current invoice deadline', 'مهلة الفاتورة الحالية'), p.deadlineAt && p.choice.action !== 'cancel' ? when(p.deadlineAt) : null],
    ]}/>
    {stale && <p className="notice">{say('Your plan changed. Close this review and choose again.', 'تغيّرت خطتك. أغلق هذه المراجعة واختر مجددًا.')}</p>}
    <form onSubmit={event => { event.preventDefault(); if (agreed && !stale && !locked) confirm(); }}>
      <label className={styles.consent} htmlFor={id}>
        <input id={id} type="checkbox" checked={agreed} disabled={stale || locked} onChange={event => setAgreed(event.target.checked)}/>
        <span>{t.consent(p)}</span>
      </label>
      <div className={styles.actions}>
        <button type="submit" disabled={!agreed || stale || locked}>{say('Confirm change', 'تأكيد التغيير')}</button>
        <button type="button" className="flat" onClick={close}>{say('Close', 'إغلاق')}</button>
      </div>
    </form>
  </Panel>;
}

export function PayReview({ invoice: { invoice: i }, zone, stale, locked, pay, close }: {
  invoice: S.Invoice; zone: string; stale: boolean; locked: boolean; pay: () => void; close: () => void;
}) {
  const { say, price, when } = usePlanText(zone);
  return <Panel title={say('Pay this invoice', 'دفع هذه الفاتورة')}>
    <p>{say('One payment for this invoice. It does not allow later payments or deductions from earnings.', 'دفعة واحدة لهذه الفاتورة. لا تسمح بدفعات لاحقة أو بالخصم من الأرباح.')}</p>
    <Facts rows={[
      [say('Invoice amount', 'قيمة الفاتورة'), price(i.dueMinor)], [say('Tax included', 'الضريبة المشمولة'), price(i.taxMinor)],
      [say('Current invoice deadline', 'مهلة الفاتورة الحالية'), i.deadlineAt && when(i.deadlineAt)],
      [say('Period', 'الفترة'), <>{when(i.startsAt)} {say('to', 'إلى')} {when(i.endsAt)}</>],
      [say('Invoice reference', 'مرجع الفاتورة'), <bdi key="ref">{i.invoiceId}</bdi>],
    ]}/>
    {stale && <p className="notice">{say('Your plan changed. Close this review and choose again.', 'تغيّرت خطتك. أغلق هذه المراجعة واختر مجددًا.')}</p>}
    <div className={styles.actions}>
      <button type="button" disabled={stale || locked} onClick={pay}>{say('Pay', 'دفع')} {price(i.dueMinor)}</button>
      <button type="button" className="flat" onClick={close}>{say('Close', 'إغلاق')}</button>
    </div>
  </Panel>;
}

export function Receipt({ receipt: r, zone }: { receipt: S.Preference; zone: string }) {
  const t = usePlanText(zone);
  const { say, when } = t;
  const until = r.transition.coverageAfter;
  return <Panel title={say('Change receipt', 'إيصال التغيير')}>
    <p role="status">{say('Saved:', 'حُفظ:')} {t.choice(r.choice)}</p>
    <Facts rows={[
      [say('Recorded', 'تاريخ التسجيل'), when(r.recordedAt)], [say('Takes effect', 'يسري من'), when(r.effectiveAt)],
      [say('Premium until', 'الخطة المميّزة حتى'), until && until !== 'immediate' ? when(until) : null],
      [say('Receipt reference', 'مرجع الإيصال'), <bdi key="ref">{r.consentId}</bdi>],
    ]}/>
  </Panel>;
}

/** Reading the plan and repeating the request are two deliberate steps, including after a reload. */
export function Recovery({ command, zone, checked, busy, check, replay }: {
  command: PlanCommand; zone: string; checked: boolean; busy: boolean; check: () => void; replay: () => void;
}) {
  const { say, request } = usePlanText(zone);
  return <div role="alert" className="notice">
    <p><strong>{say('The result is not confirmed.', 'النتيجة غير مؤكدة.')}</strong> {say('It may already be saved. Check your plan before sending it again.',
      'ربما حُفظ بالفعل. تحقّق من خطتك قبل إرساله مجددًا.')}</p>
    <p>{request(command)}</p>
    {checked && <p>{say('Your plan below is up to date. Sending the same request again cannot charge twice.', 'خطتك أدناه محدّثة. لا يمكن لإرسال الطلب نفسه مجددًا أن يحصّل المبلغ مرتين.')}</p>}
    <div className={styles.actions}>
      <button type="button" className={checked ? 'secondary' : ''} disabled={busy} onClick={check}>{say('Check my plan', 'التحقق من خطتي')}</button>
      {checked && <button type="button" disabled={busy} onClick={replay}>{say('Send the same request again', 'إرسال الطلب نفسه مجددًا')}</button>}
    </div>
  </div>;
}
