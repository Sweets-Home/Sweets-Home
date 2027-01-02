'use client';

import { newIdempotencyKey, Subscriptions as S, type ApiClient } from '@sah/contracts';
import { useCallback, useEffect, useMemo, useReducer, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useSubscriptionCommand } from '../../lib/subscription-commands';
import { useOfferCopy, useProblem, type Market } from './copy';
import { DraftEditor, draftForm, type DraftForm } from './Draft';
import { Impact } from './Impact';
import styles from './offers.module.css';

/** The role is chosen explicitly, including by someone who holds both. */
export type OfferSelection = Omit<S.CatalogTarget, 'actorId'>;

const Command = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('draft'), target: S.CatalogTarget, draft: S.Draft }),
  z.strictObject({ kind: z.literal('decide'), target: S.CatalogTarget, offer: S.Offer, decision: S.Decision }),
]);
type Command = z.infer<typeof Command>;
type Action = S.Decision['action'];

/** Offer drafts and independent decisions for one exact scope. The server remains the authority on every rule. */
export function OfferDesk({ selection }: { selection: OfferSelection }) {
  const { client, person, market, marketId, restoring, isSessionCurrent, storage } = useApi();
  const { locale } = useLocale();
  const { role, makerId } = selection;
  // Owners decide with all-market access only. Defaults need it for either role.
  const needsAll = role === 'OWN' || selection.marketId === null;
  const now = Date.now();
  const expiries = (person?.grants ?? [])
    .filter(g => g.role === role && (g.marketId === null || (!needsAll && g.marketId === selection.marketId)))
    .map(g => g.expiresAt === null ? Infinity : Date.parse(g.expiresAt)).filter(at => at > now);
  const until = expiries.length ? Math.max(...expiries) : null;
  useWakeAt(until);
  const parsed = S.CatalogTarget.safeParse({ actorId: person?.personId, role, marketId: selection.marketId, makerId });
  const allowed = until !== null && parsed.success && !restoring && isSessionCurrent() && !!market && market.id === marketId
    && market.currency === 'USD' && market.currencyExponent === 2 && (selection.marketId === null || selection.marketId === marketId);
  if (!allowed) return <p role="status">{locale === 'ar' ? 'عروض الاشتراك غير متاحة لهذا الحساب.' : 'Subscription offers are not available for this account.'}</p>;
  const target = parsed.data;
  return <Desk key={Object.values(target).join('/')} target={target} market={market} client={client.subscriptions} scope={storage.scope}/>;
}

/** Access can expire while nobody touches the page. */
function useWakeAt(at: number | null) {
  const [turn, wake] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (at === null || at === Infinity) return;
    const timer = setTimeout(wake, Math.min(Math.max(at - Date.now(), 0), 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [at, turn]);
}

function Desk({ target: initial, market, client, scope }: {
  target: S.CatalogTarget; market: Market; client: ApiClient['subscriptions']; scope: string;
}) {
  const [target] = useState(initial); // The parent remounts this for any other person, role or scope.
  const copy = useOfferCopy(market);
  const problem = useProblem();
  const { say } = copy;
  const { value: catalog, error, pending: reading, reload } = useRead(useCallback(() => client.offers(target), [client, target]));
  const send = useCallback((c: Command, idempotencyKey: string) => c.kind === 'draft'
    ? client.draft(c.target, c.draft, { idempotencyKey }) : client.decide(c.target, c.offer, c.decision, { idempotencyKey }), [client]);
  const command = useSubscriptionCommand({ scope, actorId: target.actorId, schema: Command, send });
  const [review, setReview] = useState<{ offer: S.Offer; action: Action } | null>(null);
  const [form, setForm] = useState<DraftForm | null>(null);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [sending, setSending] = useState(false);

  const latest = useMemo(() => {
    const byRef = new Map<string, S.Offer>();
    for (const item of catalog?.items ?? []) if (item.version > (byRef.get(item.offerRef)?.version ?? 0)) byRef.set(item.offerRef, item);
    return byRef;
  }, [catalog]);
  const unusable = reading || !!error;
  const locked = unusable || sending || command.occupied;

  async function run(next: Command, outcome: Promise<Awaited<ReturnType<typeof command.submit>>>) {
    setSending(true);
    setMessage(null);
    const result = await outcome;
    if (result.status === 'done') {
      setMessage({ failed: false, text: next.kind === 'draft' ? say('Draft saved. A different Owner must approve it.', 'حُفظت المسودة. يجب أن يوافق عليها مالك آخر.')
        : copy.actions[next.decision.action].done });
      setReview(null);
      setForm(null);
    } else if (result.status === 'rejected') setMessage({ failed: true, text: problem.command(result.error.code) });
    else if (result.status !== 'unconfirmed') setMessage({ failed: true, text: problem.status(result.status) });
    // An unconfirmed result needs its own deliberate read, so do not refresh behind it.
    if (result.status !== 'unconfirmed') await reload();
    setSending(false);
    return result.status !== 'rejected';
  }
  const submit = (next: Command) => run(next, command.submit(next));

  return <section className={`panel ${styles.desk}`} aria-label={say('Subscription offers', 'عروض الاشتراك')}>
    <header className={styles.header}>
      <div><h2>{say('Subscription offers', 'عروض الاشتراك')}</h2><p>{copy.audience(target)}</p></div>
      <div className={styles.actions}>
        {target.role === 'ADM' && !form && <button type="button" disabled={locked || !catalog}
          onClick={() => { setMessage(null); setForm(draftForm(null, newIdempotencyKey(), market.timezone)); }}>{say('New offer', 'عرض جديد')}</button>}
        <button type="button" className="secondary" disabled={reading || sending} onClick={() => void reload()}>{say('Refresh', 'تحديث')}</button>
      </div>
    </header>
    {command.pending ? <Recovery key={JSON.stringify(command.pending)} command={command.pending} market={market} sending={sending}
      read={target => client.offers(target)} replay={() => run(command.pending!, command.replay())}/>
      : command.occupied && !sending && <p role="alert" className="notice">{say('Another subscription request from this account is not confirmed. Finish it first.',
        'هناك طلب اشتراك آخر من هذا الحساب لم يُؤكَّد. أكمله أولًا.')}</p>}
    {message && <p role={message.failed ? 'alert' : 'status'} className={`notice ${message.failed ? 'error' : ''}`}>{message.text}</p>}
    {error ? <p role="alert" className="notice error">{problem.read(error)}</p> : null}
    {!catalog && reading && <p>{say('Loading offers…', 'جارٍ تحميل العروض…')}</p>}
    {form && catalog && <DraftEditor target={target} form={form} change={setForm} market={market} locked={locked}
      stale={(latest.get(form.offerRef)?.version ?? 0) !== (form.base?.version ?? 0)}
      save={draft => submit({ kind: 'draft', target, draft })} close={() => setForm(null)}/>}
    {review && catalog && <DecisionReview key={review.offer.offerId + review.action} {...review} market={market} locked={locked}
      prior={catalog.items.find(i => i.offerRef === review.offer.offerRef && i.version === review.offer.version - 1) ?? null}
      stale={JSON.stringify(catalog.items.find(i => i.offerId === review.offer.offerId)) !== JSON.stringify(review.offer)}
      decide={decision => submit({ kind: 'decide', target, offer: review.offer, decision })} close={() => setReview(null)}/>}
    {catalog && (catalog.items.length === 0 ? <p>{say('No offers in this scope.', 'لا توجد عروض ضمن هذا النطاق.')}</p>
      : [...latest.values()].map(offer => <div key={offer.offerRef} className={styles.offer}>
        <OfferCard offer={offer} actorId={target.actorId} market={market}/>
        <div className={styles.actions}>
          {offer.actions.filter(action => S.canDecide(target, offer, action)).map(action => <button key={action} type="button"
            className={action === 'approve' || action === 'publish' ? '' : 'secondary'} disabled={locked || review !== null}
            onClick={() => { setMessage(null); setReview({ offer, action }); }}>{copy.actions[action].review}</button>)}
          {target.role === 'ADM' && !form && (isLive(offer)
            ? <p>{say('An Owner must retire this offer before it can be corrected.', 'يجب أن يوقف المالك هذا العرض قبل تصحيحه.')}</p>
            : <button type="button" className="secondary" disabled={locked}
              onClick={() => { setMessage(null); setForm(draftForm(offer, offer.offerRef, market.timezone)); }}>{say('Correct this offer', 'تصحيح هذا العرض')}</button>)}
        </div>
        {catalog.items.some(i => i.offerRef === offer.offerRef && i !== offer) && <details>
          <summary>{say('Earlier versions', 'النسخ السابقة')}</summary>
          {catalog.items.filter(i => i.offerRef === offer.offerRef && i !== offer).sort((a, b) => b.version - a.version)
            .map(i => <OfferCard key={i.offerId} offer={i} actorId={target.actorId} market={market}/>)}
        </details>}
      </div>))}
  </section>;
}

const closes = (offer: S.Offer) => Math.min(Date.parse(offer.terms.endsAt), Date.parse(offer.terms.qualifiesUntil));
/** A published version blocks corrections until it closes or is retired, even before it opens. */
const isLive = (offer: S.Offer) => offer.stage === 'published' && Date.now() < closes(offer);

function OfferCard({ offer, actorId, market }: { offer: S.Offer; actorId: string; market: Market }) {
  const { say, stage, live, terms } = useOfferCopy(market);
  const opens = Math.max(Date.parse(offer.terms.opensAt), Date.parse(offer.terms.qualifiesFrom));
  const title = say(`Version ${offer.version}`, `النسخة ${offer.version}`);
  return <article aria-label={title}>
    <p className={styles.title}><strong>{title}</strong> <span className={styles.stage}>{isLive(offer) && Date.now() >= opens ? live : stage[offer.stage]}</span></p>
    <dl className={styles.terms}>{terms(offer.terms).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
    {offer.authorId === actorId && offer.stage === 'draft' && <p>{say('You wrote this version. A different Owner must decide.',
      'أنت كتبت هذه النسخة. يجب أن يقرر مالك آخر.')}</p>}
  </article>;
}

function DecisionReview({ offer, action, prior, market, stale, locked, decide, close }: {
  offer: S.Offer; action: Action; prior: S.Offer | null; market: Market; stale: boolean; locked: boolean;
  decide: (decision: S.Decision) => Promise<boolean>; close: () => void;
}) {
  const copy = useOfferCopy(market);
  const { review, confirm, effect } = copy.actions[action];
  const [reason, setReason] = useState('');
  return <Impact title={review} target={offer} terms={offer.terms} prior={prior} market={market} effect={effect} stale={stale}>
    <form onSubmit={event => {
      event.preventDefault();
      if (reason.trim() && !stale && !locked) void decide({ action, reason: reason.trim() });
    }}>
      <label className="field">{copy.reason(action)}
        <textarea required maxLength={500} rows={3} value={reason} onChange={event => setReason(event.target.value)}/></label>
      <div className={styles.actions}>
        <button type="submit" disabled={!reason.trim() || stale || locked}>{confirm}</button>
        <button type="button" className="flat" onClick={close}>{copy.say('Close', 'إغلاق')}</button>
      </div>
    </form>
  </Impact>;
}

/** Shown after a lost reply, including after a reload. Reading and repeating are separate, deliberate steps. */
function Recovery({ command, market, sending, read, replay }: {
  command: Command; market: Market; sending: boolean; read: (target: S.CatalogTarget) => Promise<S.Catalog>; replay: () => Promise<boolean>;
}) {
  const copy = useOfferCopy(market);
  const { say } = copy;
  const [check, setCheck] = useState<'needed' | 'reading' | 'failed' | S.Offer | 'absent'>('needed');
  const draft = command.kind === 'draft';
  const reason = draft ? command.draft.reason : command.decision.reason;
  const ref = draft ? command.draft.offerRef : command.offer.offerRef;
  const version = draft ? command.draft.expectedVersion + 1 : command.offer.version;
  const ready = typeof check === 'object' || check === 'absent';
  if (sending) return <p role="status">{say('Sending…', 'جارٍ الإرسال…')}</p>;
  return <div role="alert" className="notice">
    <p><strong>{say('The result is not confirmed.', 'النتيجة غير مؤكدة.')}</strong> {say('It may already be saved. Check before sending it again.',
      'ربما حُفظ بالفعل. تحقّق قبل إرساله مجددًا.')}</p>
    <p>{draft ? say('Save draft', 'حفظ المسودة') : copy.actions[command.decision.action].confirm} · {say(`Version ${version}`, `النسخة ${version}`)} · {copy.audience(command.target)}</p>
    <p><strong>{say('Reason', 'السبب')}</strong> {reason}</p>
    {ready && <p>{say('Current state:', 'الحالة الحالية:')} {typeof check === 'object' ? copy.stage[check.stage] : say('No such version saved.', 'لا توجد نسخة محفوظة بهذا الرقم.')}</p>}
    {check === 'failed' && <p>{say('The current state could not be read. Try again.', 'تعذّرت قراءة الحالة الحالية. حاول مجددًا.')}</p>}
    <div className={styles.actions}>
      <button type="button" className={ready ? 'secondary' : ''} disabled={check === 'reading'} onClick={async () => {
        setCheck('reading');
        try {
          const { items } = await read(command.target);
          setCheck(items.find(i => i.offerRef === ref && i.version === version) ?? 'absent');
        } catch { setCheck('failed'); }
      }}>{say('Check the saved result', 'التحقق من النتيجة المحفوظة')}</button>
      {ready && <button type="button" onClick={() => void replay()}>{say('Send the same request again', 'إرسال الطلب نفسه مجددًا')}</button>}
    </div>
  </div>;
}
