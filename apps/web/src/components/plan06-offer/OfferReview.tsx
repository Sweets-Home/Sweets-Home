'use client';

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Subscriptions } from '@sah/contracts';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import styles from './offer.module.css';

type View = Subscriptions.QuoteView;
type Terms = Subscriptions.Terms;
type Outcome = 'sending' | 'sent' | 'unconfirmed';
type Props = {
  read: {
    view: unknown;
    /** Device time when this read was requested. Only elapsed time is used. */
    startedAtMs: number;
    /** The ApiProvider callback captured when starting the read. */
    isSessionCurrent: () => boolean;
  };
  /**
   * Receives one explicit decision. The host owns the command key, its durable
   * recovery and the read that confirms the result. After an unconfirmed
   * result it must read the plan before mounting this review again.
   */
  onAccept: (view: View, decision: Subscriptions.Accept) => Promise<void>;
};

const longestTimer = 2 ** 31 - 1;

export function OfferReview({ read, onAccept }: Props) {
  const { person, ownedMaker, marketId, market, restoring, isSessionCurrent } = useApi();
  const { locale, dir } = useLocale();
  const say = useSay();
  // One decision per session. A newer offer or another language does not reopen it.
  const attempt = useRef<() => boolean>(undefined);
  const [result, setResult] = useState<{ session: () => boolean; outcome: Outcome }>();

  if (restoring || !person || !ownedMaker || !market || read.isSessionCurrent !== isSessionCurrent || !isSessionCurrent()
    || ownedMaker.personId !== person.personId || ownedMaker.marketId !== marketId || market.id !== marketId) return null;
  const parsed = Subscriptions.QuoteView.safeParse(read.view);
  const view = parsed.success ? parsed.data : null;
  const shown = view && view.owner.actorId === person.personId && view.owner.makerId === ownedMaker.id
    && view.owner.marketId === marketId && view.quote.timezone === market.timezone && Number.isSafeInteger(read.startedAtMs);
  // A parsed offer that belongs to somebody else is not worth explaining.
  if (view && view.owner.makerId !== ownedMaker.id) return null;
  const outcome = result?.session === isSessionCurrent ? result.outcome : undefined;

  async function accept(displayed: View, terms: Terms) {
    if (attempt.current === isSessionCurrent || !isSessionCurrent()) return;
    attempt.current = isSessionCurrent;
    setResult({ session: isSessionCurrent, outcome: 'sending' });
    let next: Outcome = 'sent';
    try {
      await onAccept(displayed, { accepted: true, route: terms.kind === 'paid' ? 'website' : 'grant' });
    } catch {
      next = 'unconfirmed'; // A failure can follow a commit. Never show its details.
    }
    setResult({ session: isSessionCurrent, outcome: next });
  }

  return <section className={`panel ${styles.review}`} lang={locale} dir={dir} aria-label={say('Plan offer', 'عرض الخطة')}>
    {!shown ? <p role="status">{say('This offer could not be shown.', 'تعذّر عرض هذا العرض.')}</p> : <>
      <h2>{say('Choose your plan', 'اختر خطتك')}</h2>
      <div className={styles.plans}>
        <Plan title={say('Basic', 'الخطة الأساسية')}>
          <p className={styles.price}>{say('Free', 'مجانية')}</p>
          <p>{say('Storefront and standard tools. Nothing to do to keep it.', 'واجهة المتجر والأدوات الأساسية. لا يلزمك أي إجراء للاحتفاظ بها.')}</p>
        </Plan>
        {view.quote.premium ? <Premium terms={view.quote.premium}/>
          : <p>{say('No Premium offer is available now.', 'لا يوجد عرض للخطة المميّزة الآن.')}</p>}
      </div>
      {view.quote.premium && (outcome && outcome !== 'sending' ? <Result outcome={outcome}/>
        : <Decision key={view.quote.quoteId + locale} view={view} terms={view.quote.premium} startedAtMs={read.startedAtMs}
          sending={outcome === 'sending'} accept={accept}/>)}
    </>}
  </section>;
}

function Premium({ terms }: { terms: Terms }) {
  const say = useSay();
  const { money } = useLocale();
  const zone = terms.anchor.timezone;
  const amount = (minor: number) => <bdi dir="ltr">{money(minor, terms.currency, 2)}</bdi>;
  const grant = terms.kind === 'grant';
  const tax = terms.dueNow.taxMinor > 0;
  const heading = useId();
  return <Plan title={say('Premium', 'الخطة المميّزة')}>
    <dl className={styles.fields}>
      <div><dt>{say('Price now', 'السعر الآن')}</dt><dd className={styles.price}>{amount(terms.dueNow.totalMinor)}</dd></div>
      {tax && <div><dt>{say('Tax included', 'الضريبة المشمولة')}</dt><dd>{amount(terms.dueNow.taxMinor)}</dd></div>}
      <div><dt>{grant ? say('Free access', 'الوصول المجاني') : say('Paid coverage', 'التغطية المدفوعة')}</dt>
        <dd><When iso={terms.coverage.startsAt} zone={zone}/> {say('to', 'إلى')} <When iso={terms.coverage.endsAt} zone={zone}/></dd></div>
      {!grant && <div><dt>{say('Offer closes', 'ينتهي العرض')}</dt><dd><When iso={terms.offerClosesAt} zone={zone}/></dd></div>}
    </dl>
    {!grant && <p>{say('Your month starts when you pay, so these times may be a little later. The dates and prices will not change without a new review.',
      'يبدأ شهرك عند الدفع، لذلك قد تتأخر هذه الأوقات قليلًا. لن تتغيّر التواريخ أو الأسعار دون مراجعة جديدة.')}</p>}
    <p>{say('Lower commission rates for eligible weekly volume and long-term referral orders.',
      'نسب عمولة أقل لحجم المبيعات الأسبوعي المؤهل ولطلبات الإحالة طويلة الأمد.')}</p>
    {grant ? <p>{say('Free access ends on the date shown. You are not charged.', 'ينتهي الوصول المجاني في التاريخ الموضّح. لن تُحصّل منك أي رسوم.')}</p> : <>
      <h4 id={heading}>{say('Monthly prices if you choose to renew', 'الأسعار الشهرية إذا اخترت التجديد')}</h4>
      <ol aria-labelledby={heading} className={styles.schedule}>
        {terms.schedule.slice(1).map(bill => <li key={bill.dueAt}>
          <When iso={bill.dueAt} zone={zone}/> <strong>{amount(bill.totalMinor)}</strong>
        </li>)}
      </ol>
      <p>{say('The last price continues each month. Premium does not renew unless you choose how to pay. You can stop future renewals at any time and keep the month you paid for.',
        'يستمر السعر الأخير كل شهر. لا تتجدّد الخطة المميّزة إلا إذا اخترت طريقة الدفع. يمكنك إيقاف التجديد في أي وقت مع الاحتفاظ بالشهر المدفوع.')}</p>
    </>}
  </Plan>;
}

function Decision({ view, terms, startedAtMs, sending, accept }: {
  view: View; terms: Terms; startedAtMs: number; sending: boolean; accept: (view: View, terms: Terms) => Promise<void>;
}) {
  const say = useSay();
  const { locale, money } = useLocale();
  const id = useId();
  const [agreed, setAgreed] = useState(false);
  const open = useOpen(startedAtMs + Date.parse(view.quote.expiresAt) - Date.parse(view.asOf));
  if (!sending && view.quote.locale !== locale) return <p role="status">{say('Ask for a new offer review in this language.', 'اطلب مراجعة جديدة للعرض بهذه اللغة.')}</p>;
  if (!sending && !open()) return <p role="status">{say('This offer review has expired. Ask for a new one.', 'انتهت صلاحية مراجعة العرض. اطلب مراجعة جديدة.')}</p>;
  const price = money(terms.dueNow.totalMinor, terms.currency, 2);
  const paid = terms.kind === 'paid';
  return <form className={styles.decision} onSubmit={event => {
    event.preventDefault();
    if (agreed && open()) void accept(view, terms);
  }}>
    <label htmlFor={id}>
      <input id={id} type="checkbox" checked={agreed} disabled={sending} onChange={event => setAgreed(event.target.checked)}/>
      <span>{paid ? say(`I agree to pay ${price} on this website for the first month. This does not authorize renewals or deductions from my earnings.`,
        `أوافق على دفع ${price} عبر هذا الموقع للشهر الأول. لا يمنح هذا إذنًا بالتجديد أو بالخصم من أرباحي.`)
        : say('I accept this free grant. It does not authorize any payment.', 'أقبل هذه المنحة المجانية. لا يمنح هذا إذنًا بأي دفع.')}</span>
    </label>
    <button type="submit" disabled={!agreed || sending}>{sending ? say('Sending…', 'جارٍ الإرسال…')
      : paid ? say('Accept and continue to payment', 'القبول والمتابعة إلى الدفع') : say('Accept free grant', 'قبول المنحة المجانية')}</button>
  </form>;
}

function Result({ outcome }: { outcome: Outcome }) {
  const say = useSay();
  return outcome === 'sent'
    ? <p role="status">{say('Your choice was sent. Check your plan for the confirmed result.', 'أُرسل اختيارك. راجع خطتك لمعرفة النتيجة المؤكدة.')}</p>
    : <p role="alert">{say('The result is not confirmed. Check your plan before you try again.', 'النتيجة غير مؤكدة. راجع خطتك قبل المحاولة مجددًا.')}</p>;
}

/** Compares elapsed time only, so a wrong device clock cannot extend an offer. */
function useOpen(endsAtMs: number) {
  const [checked, recheck] = useState(0);
  useEffect(() => {
    const left = endsAtMs - Date.now();
    if (left <= 0) return;
    const timer = setTimeout(() => recheck(n => n + 1), Math.min(left, longestTimer));
    return () => clearTimeout(timer);
  }, [endsAtMs, checked]);
  return () => Date.now() < endsAtMs;
}

function Plan({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className={styles.plan}><h3>{title}</h3>{children}</section>;
}

function When({ iso, zone }: { iso: string; zone: string }) {
  const { locale } = useLocale();
  const parts = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, { timeZone: zone, calendar: 'gregory', ...options });
  const at = new Date(iso);
  const clock = parts({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  const offset = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'longOffset' }).formatToParts(at)
    .find(part => part.type === 'timeZoneName')!.value.replace('GMT', 'UTC');
  return <time dateTime={iso}>{parts({ year: 'numeric', month: 'short', day: 'numeric' }).format(at)} <bdi dir="ltr">{clock} ({offset})</bdi></time>;
}

function useSay() {
  const { locale } = useLocale();
  return (en: string, ar: string) => locale === 'ar' ? ar : en;
}
