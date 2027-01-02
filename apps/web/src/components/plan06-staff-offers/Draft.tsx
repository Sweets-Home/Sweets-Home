'use client';

import { Subscriptions as S } from '@sah/contracts';
import { useState } from 'react';
import { useOfferCopy, type Market } from './copy';
import { addMonths, toInstant, toWall } from './offer-time';
import { Impact } from './Impact';
import styles from './offers.module.css';

const dates = ['opensAt', 'endsAt', 'qualifiesFrom', 'qualifiesUntil'] as const;
export type DraftForm = { offerRef: string; base: S.Offer | null; kind: 'paid' | 'grant'; grantStartsAt: string; months: string; reason: string }
  & Record<typeof dates[number], string>;

export function draftForm(base: S.Offer | null, offerRef: string, zone: string): DraftForm {
  const terms = base?.terms;
  const wall = (iso?: string) => iso ? toWall(iso, zone) : '';
  return { offerRef, base, kind: terms?.kind ?? 'paid', reason: '',
    opensAt: wall(terms?.opensAt), endsAt: wall(terms?.endsAt), qualifiesFrom: wall(terms?.qualifiesFrom), qualifiesUntil: wall(terms?.qualifiesUntil),
    grantStartsAt: terms?.kind === 'grant' ? wall(terms.grantStartsAt) : '', months: terms?.kind === 'grant' ? String(terms.freeMonths) : '1' };
}

type Problem = 'skipped' | 'order' | 'grant' | 'months';
function build(form: DraftForm, zone: string): S.Draft | Problem {
  const [opensAt, endsAt, qualifiesFrom, qualifiesUntil] = dates.map(key => toInstant(form[key], zone));
  if (!opensAt || !endsAt || !qualifiesFrom || !qualifiesUntil) return 'skipped';
  const window = { currency: 'USD', regularMinor: 2999, opensAt, endsAt, qualifiesFrom, qualifiesUntil } as const;
  let terms: unknown = { ...window, kind: 'paid', introMinor: 1999, introMonths: 3 };
  if (form.kind === 'grant') {
    const freeMonths = /^[1-9]\d?$/.test(form.months) ? Number(form.months) : 0;
    if (!freeMonths) return 'months';
    const grantStartsAt = toInstant(form.grantStartsAt, zone);
    const grantEndsAt = toInstant(addMonths(form.grantStartsAt, freeMonths) ?? '', zone);
    if (!grantStartsAt || !grantEndsAt) return 'skipped';
    if (endsAt > grantStartsAt) return 'grant';
    terms = { ...window, kind: 'grant', freeMonths, grantStartsAt, grantEndsAt };
  }
  const draft = S.Draft.safeParse({ offerRef: form.offerRef, expectedVersion: form.base?.version ?? 0, reason: form.reason, terms });
  return draft.success ? draft.data : 'order';
}

/** Two steps: fill in, then confirm exactly the previewed terms. Values survive a refused or unconfirmed save. */
export function DraftEditor({ target, form, change, market, stale, locked, save, close }: {
  target: S.CatalogTarget; form: DraftForm; change: (form: DraftForm) => void; market: Market;
  stale: boolean; locked: boolean; save: (draft: S.Draft) => Promise<boolean>; close: () => void;
}) {
  const { say, reason } = useOfferCopy(market);
  const [preview, setPreview] = useState<S.Draft | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  // A refused draft needs another look before it can be sent again.
  const [refused, setRefused] = useState(false);
  const labels = {
    opensAt: say('Offer opens', 'يُفتح العرض'), endsAt: say('Offer closes', 'يُغلق العرض'),
    qualifiesFrom: say('Makers qualify from', 'يتأهل الصنّاع من'), qualifiesUntil: say('Makers qualify until', 'يتأهل الصنّاع حتى'),
  };
  const problems: Record<Problem, string> = {
    skipped: say('A date is incomplete or does not exist in market time. Choose another time.', 'أحد التواريخ غير مكتمل أو غير موجود بتوقيت السوق. اختر وقتًا آخر.'),
    order: say('The offer must open before it closes, and the qualifying dates must overlap it.', 'يجب أن يُفتح العرض قبل إغلاقه وأن تتداخل تواريخ التأهل معه.'),
    grant: say('The offer must close before the grant starts.', 'يجب أن يُغلق العرض قبل بدء المنحة.'),
    months: say('Enter 1 to 99 whole months.', 'أدخل عددًا صحيحًا من 1 إلى 99 شهرًا.'),
  };
  if (preview) {
    return <Impact title={say('Draft preview', 'معاينة المسودة')} target={target} terms={preview.terms} prior={form.base} market={market}
      effect={<>{say('Saving a draft changes nothing for makers. A different Owner must approve and publish it.',
        'حفظ المسودة لا يغيّر شيئًا للصنّاع. يجب أن يوافق عليها مالك آخر وينشرها.')}
      {preview.terms.kind === 'grant' && <> {say('This grant ends without a charge.', 'تنتهي هذه المنحة بلا رسوم.')}</>}</>} stale={stale}>
      <p><strong>{reason('draft')}</strong> {preview.reason}</p>
      <div className={styles.actions}>
        <button type="button" disabled={stale || locked || refused}
          onClick={async () => { if (!await save(preview)) setRefused(true); }}>{say('Save draft', 'حفظ المسودة')}</button>
        <button type="button" className="secondary" onClick={() => { setPreview(null); setRefused(false); }}>{say('Edit draft', 'تعديل المسودة')}</button>
        <button type="button" className="flat" onClick={close}>{say('Close', 'إغلاق')}</button>
      </div>
    </Impact>;
  }
  const field = (key: typeof dates[number] | 'grantStartsAt', label: string) => <label className="field" key={key}>{label}
    <input type="datetime-local" required value={form[key]} onChange={event => change({ ...form, [key]: event.target.value })}/></label>;
  return <form className={styles.panel} aria-label={say('Offer draft', 'مسودة العرض')} onSubmit={event => {
    event.preventDefault();
    const next = build(form, market.timezone);
    setProblem(typeof next === 'string' ? next : null);
    if (typeof next !== 'string') setPreview(next);
  }}>
    <h3>{form.base ? say('Correct this offer', 'تصحيح هذا العرض') : say('New offer', 'عرض جديد')}</h3>
    <p>{say('Enter every date in market time:', 'أدخل جميع التواريخ بتوقيت السوق:')} <bdi>{market.timezone}</bdi></p>
    {target.makerId && <fieldset><legend>{say('Offer type', 'نوع العرض')}</legend>
      {(['paid', 'grant'] as const).map(kind => <label key={kind}><input type="radio" name="kind" checked={form.kind === kind}
        onChange={() => change({ ...form, kind })}/> {kind === 'paid' ? say('Paid plan', 'خطة مدفوعة') : say('Free grant', 'منحة مجانية')}</label>)}
    </fieldset>}
    <div className={styles.fields}>
      {dates.map(key => field(key, labels[key]))}
      {form.kind === 'grant' && <>{field('grantStartsAt', say('Grant starts', 'تبدأ المنحة'))}
        <label className="field">{say('Free months', 'الأشهر المجانية')}
          <input inputMode="numeric" required value={form.months} onChange={event => change({ ...form, months: event.target.value })}/></label></>}
    </div>
    <label className="field">{reason('draft')}
      <textarea required maxLength={500} rows={3} value={form.reason} onChange={event => change({ ...form, reason: event.target.value })}/></label>
    {problem && <p role="alert" className="notice error">{problems[problem]}</p>}
    <div className={styles.actions}>
      <button type="submit" disabled={!form.reason.trim()}>{say('Preview impact', 'معاينة الأثر')}</button>
      <button type="button" className="flat" onClick={close}>{say('Close', 'إغلاق')}</button>
    </div>
  </form>;
}
