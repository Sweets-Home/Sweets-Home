'use client';

import {
  ApiError, EditReview, prepareReviewAttempt, ReviewAttempt, SubmitReview,
  type OrderReview, type PublicReviews, type ReportReview,
} from '@sah/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from '../../lib/api';
import { useRead } from '../../lib/read';
import { Fault, field, key, PlanStyle, scopeKey, useTask, useWords } from './copy';

type Visible = PublicReviews['reviews'][number];
function Rating({ row }: { row: Visible }) {
  const { number, s, time } = useWords();
  const { market } = useApi();
  return <>
    <div className="between">
      <span className="stars"><span aria-hidden="true">{'★'.repeat(row.stars)}{'☆'.repeat(5 - row.stars)}</span>
        <span className="sr-only">{number(row.stars)} {s('out of 5 stars', 'من ٥ نجوم')}</span></span>
      <span className="good">{s('Verified purchase', 'شراء موثّق')}</span>
    </div>
    <small className="muted"><bdi>{time(row.submittedAt, market?.timezone)}</bdi></small>
    {(['taste', 'packaging', 'experience'] as const).map((name, i) => row[name] && <p key={name} className="rating-text">
      <strong>{[s('Taste', 'المذاق'), s('Packaging', 'التغليف'), s('Experience', 'التجربة')][i]}</strong>
      {' · '}<bdi dir="auto">{row[name]}</bdi>
    </p>)}
  </>;
}

function Report({ row }: { row: Visible }) {
  const { client, isSessionCurrent } = useApi();
  const { s, label, time } = useWords();
  const task = useTask();
  const [due, setDue] = useState('');
  const [pendingKey] = useState(key);
  const [resume, setResume] = useState<ReportReview>();
  const send = (body: ReportReview) => task.run(async () => {
    if (!isSessionCurrent()) return;
    try {
      const response = await client.reportReview(row.reviewId, body, pendingKey);
      if (task.live() && isSessionCurrent()) setDue(response.dueAt);
    } catch (error) {
      if (task.live() && (!(error instanceof ApiError) || !error.status || error.status >= 500)) setResume(body);
      throw error;
    }
  });
  return <details><summary>{s('Report this review', 'الإبلاغ عن التقييم')}</summary>
    {due ? <p role="status">{s('Report received. Review target', 'تم استلام البلاغ. الموعد المستهدف')} · <bdi>{time(due)}</bdi></p> :
      resume ? <><Fault error={task.error}/>
        <button className="secondary" disabled={task.pending} onClick={() => void send(resume)}>
          {s('Resume original report', 'استئناف البلاغ الأصلي')}</button></> :
      <form onSubmit={e => {
        e.preventDefault();
        const reasonCode = field(new FormData(e.currentTarget), 'reason') as ReportReview['reasonCode'];
        void send({ expectedVersion: row.version, reasonCode });
      }}>
        <label>{s('Reason', 'السبب')}<select name="reason" defaultValue="" required>
          <option value="" disabled>—</option>
          {['privacy', 'abuse', 'spam'].map(reason => <option key={reason} value={reason}>{label(reason)}</option>)}
        </select></label>
        <button className="secondary" disabled={task.pending || !!task.error}>{s('Send report', 'إرسال البلاغ')}</button>
        <Fault error={task.error}/>
      </form>}
  </details>;
}

export function PublicReviewList({ makerId }: { makerId: string }) {
  const api = useApi();
  const { client, person } = api;
  const { s, ui, number } = useWords();
  const [offset, setOffset] = useState(0);
  const read = useRead(useCallback(() => client.getMakerReviews(makerId, { offset, limit: 10 }), [client, makerId, offset]));
  const page = read.value;
  return <section className="p05 panel"><PlanStyle/>
    <div className="between"><h2>{s('Verified reviews', 'تقييمات موثّقة')}</h2>
      <button className="secondary" disabled={read.pending} onClick={() => void read.reload()}>{ui('refresh')}</button></div>
    <Fault error={read.error}/>
    {read.pending && <p role="status">{ui('loading')}</p>}
    {page && !read.error && <>
      <p>{page.average === null ? s('No reviews yet', 'لا توجد تقييمات بعد') :
        <><bdi className="metric">{number(page.average)} / {number(5)}</bdi>{number(page.count)} {s('verified purchases', 'عمليات شراء موثّقة')}</>}</p>
      {page.reviews.map(row => <article className="rule" key={row.reviewId}>
        <Rating row={row}/>{person && <Report key={scopeKey(api) + row.version} row={row}/>}
      </article>)}
      <div className="actions">{offset > 0 && <button className="secondary" onClick={() => setOffset(offset - 10)}>{s('Previous', 'السابق')}</button>}
        {page.count > offset + 10 && <button className="secondary" onClick={() => setOffset(offset + 10)}>{s('More reviews', 'تقييمات إضافية')}</button>}</div>
    </>}
  </section>;
}

export function OrderReviews({ orderId }: { orderId: string }) {
  const api = useApi();
  if (api.mode !== 'real' || api.restoring || !api.person || api.ownedMaker || api.market?.id !== api.marketId) return null;
  return <Purchaser key={scopeKey(api) + orderId} orderId={orderId}/>;
}
function Purchaser({ orderId }: { orderId: string }) {
  const { client, marketId } = useApi();
  const { s } = useWords();
  const read = useRead(useCallback(async () => {
    const order = await client.order(orderId);
    if (order.id !== orderId || order.status !== 'completed' || order.totals.commissionMinor != null
      || order.totals.makerPayableMinor != null) return null;
    // Like the order view, verify the buyer's checkout receipt because the Order wire omits market ID.
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (;;) {
      const page = await client.intents(cursor);
      if (page.intents.some(receipt => receipt.marketId === marketId && receipt.sessionId === order.sessionId
        && receipt.orders.some(o => o.sellerOrderId === orderId && o.makerId === order.maker.id))) break;
      if (!page.nextCursor || seen.has(page.nextCursor)) return null;
      seen.add(page.nextCursor);
      cursor = page.nextCursor;
    }
    try { return { review: await client.getOrderReview(orderId) }; }
    catch (error) {
      if (error instanceof ApiError && error.status === 404 && error.code === 'review_not_found') return { review: null };
      throw error;
    }
  }, [client, orderId, marketId]));
  useEffect(() => {
    if (read.value || read.error) return;
    const refresh = () => void read.reload({ background: true });
    const timer = setInterval(refresh, 15000);
    window.addEventListener('focus', refresh);
    return () => { clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [read.value, read.error, read.reload]);
  if (read.error) return <button className="secondary" onClick={() => void read.reload()}>{s('Check review status', 'التحقق من حالة التقييم')}</button>;
  return read.value && <ReviewEditor orderId={orderId} original={read.value.review}/>;
}

type Draft = SubmitReview | EditReview;
// Keep comment text in memory only, isolated by backend, market, purchaser and order.
const recoverable = new Map<string, Draft>();
function readAttempt(slot: string, orderId: string, personId: string) {
  try {
    const saved = ReviewAttempt.safeParse(JSON.parse(sessionStorage.getItem(slot) ?? 'null'));
    return saved.success && saved.data.orderId === orderId && saved.data.actorId === personId ? saved.data : null;
  } catch { return null; }
}
export function ReviewEditor({ orderId, original }: { orderId: string; original: OrderReview | null }) {
  const api = useApi();
  const { person, client, isSessionCurrent } = api;
  const { s, ui, label, number } = useWords();
  const actor = person!.personId;
  const slot = 'p05:review:' + scopeKey(api) + ':' + orderId;
  const [attempt, setAttempt] = useState(() => readAttempt(slot, orderId, actor));
  const [row, setRow] = useState(original);
  const [editing, setEditing] = useState(false);
  const [status, setStatus] = useState('');
  const [retry, setRetry] = useState(false);
  const [closed, setClosed] = useState(false);
  const task = useTask();
  const prior = row?.state === 'published' ? row : null;
  const draft = recoverable.get(slot) ?? prior;
  const [score, setScore] = useState(draft?.stars ?? 0);

  async function handle(pending: ReviewAttempt, body?: Draft) {
    if (!isSessionCurrent()) return;
    setStatus('');
    const result = body ? await client.resumeReview(pending, body) : await client.recoverReview(pending);
    if (!isSessionCurrent() || !task.live()) return;
    if (result.state === 'retryable') {
      setRetry(true);
      setStatus(s('The original request is still unconfirmed. Retry with the same rating and comments.',
        'لم يتأكد الطلب الأصلي. أعد المحاولة بنفس التقييم والتعليقات.'));
      return;
    }
    recoverable.delete(slot);
    sessionStorage.removeItem(slot);
    setAttempt(null); setRetry(false); setEditing(false);
    setRow(result.review); setScore(result.review.state === 'published' ? result.review.stars : 0);
    setStatus(result.state === 'changed' ? s('Showing the latest review.', 'نعرض أحدث تقييم.') : s('Review saved.', 'تم حفظ التقييم.'));
  }
  const submit = (data: FormData) => task.run(async () => {
    const values = { stars: score, taste: field(data, 'taste') || undefined, packaging: field(data, 'packaging') || undefined,
      experience: field(data, 'experience') || undefined };
    const editVersion = attempt?.expectedVersion ?? prior?.version;
    const input = editVersion ? EditReview.safeParse({ ...values, expectedVersion: editVersion }) : SubmitReview.safeParse(values);
    if (!input.success) throw new ApiError(422, 'invalid_request');
    const pending = attempt ?? prepareReviewAttempt(actor, orderId, input.data, key().idempotencyKey, prior?.reviewId);
    if (attempt && prepareReviewAttempt(actor, orderId, input.data, attempt.idempotencyKey, attempt.reviewId).binding !== attempt.binding) {
      throw new ApiError(422, 'invalid_request');
    }
    sessionStorage.setItem(slot, JSON.stringify(pending));
    recoverable.set(slot, input.data);
    setAttempt(pending); setRetry(false);
    const send = () => handle(pending, input.data);
    try {
      if (navigator.locks?.request) await navigator.locks.request(slot, send);
      else await send();
    } catch (error) {
      // Only a definitive refusal retires the binding. Version conflicts and
      // transport failures still need the authoritative status lookup.
      if (error instanceof ApiError && task.live() && isSessionCurrent()) {
        const expired = error.status === 409 && ['review_edit_closed', 'review_submission_closed'].includes(error.code);
        if (expired || error.status === 422) {
          sessionStorage.removeItem(slot);
          setAttempt(null); setRetry(false); setEditing(!expired && !!prior);
          if (expired) {
            recoverable.delete(slot);
            setClosed(true);
          }
        }
      }
      throw error;
    }
  });
  return <section className="panel p05" data-testid="p05-review">
    <PlanStyle/>
    <p className="eyebrow">{s('Verified purchase', 'شراء موثّق')}</p>
    <h2>{s('Review this order', 'قيّم هذا الطلب')}</h2>
    <p>{s('Review within 14 days of completion. You can edit for 48 hours. Use order help for an issue.',
      'قيّم خلال ١٤ يومًا من اكتمال الطلب. يمكنك التعديل خلال ٤٨ ساعة. استخدم مساعدة الطلب للإبلاغ عن مشكلة.')}</p>
    <Fault error={task.error}/>
    <p role="status">{task.pending ? ui('loading') : status}</p>
    {closed ? (prior && <Rating row={prior}/>) : attempt && !retry ? <button disabled={task.pending} onClick={() => void task.run(() => handle(attempt))}>
      {s('Check review status', 'التحقق من حالة التقييم')}</button> : row && !editing && !retry ?
      <>{prior ? <><Rating row={prior}/><button className="secondary" onClick={() => setEditing(true)}>{s('Edit review', 'تعديل التقييم')}</button></> :
        <p className="warm">{label(row.state)}</p>}</> :
      <form className="stack" onSubmit={e => { e.preventDefault(); void submit(new FormData(e.currentTarget)); }}>
        <fieldset><legend>{s('Your rating', 'تقييمك')}</legend><div className="choices">{[1, 2, 3, 4, 5].map(n =>
          <label key={n}><input type="radio" name="stars" value={n} required checked={score === n} onChange={() => setScore(n)}
            aria-label={number(n) + ' ' + s(n === 1 ? 'star' : 'stars', 'نجوم')}/>{number(n)} <span aria-hidden="true">★</span></label>)}</div></fieldset>
        <p className="muted">{s('Optional comments. Leave out addresses, contacts and links.', 'التعليقات اختيارية. تجنّب العناوين وبيانات الاتصال والروابط.')}</p>
        <div className="pgrid">{(['taste', 'packaging', 'experience'] as const).map((name, i) =>
          <label key={name}>{[s('Taste', 'المذاق'), s('Packaging', 'التغليف'), s('Experience', 'التجربة')][i]}
            <textarea dir="auto" name={name} maxLength={2000} rows={3} defaultValue={draft?.[name] ?? ''}/></label>)}</div>
        <div className="actions"><button disabled={task.pending}>{retry ? s('Retry same review', 'إعادة إرسال التقييم نفسه') :
          editing ? s('Save changes', 'حفظ التغييرات') : s('Submit review', 'إرسال التقييم')}</button>
          {editing && !retry && <button type="button" className="secondary" onClick={() => { setEditing(false); setScore(prior?.stars ?? 0); }}>{ui('close')}</button>}
        </div>
      </form>}
  </section>;
}
