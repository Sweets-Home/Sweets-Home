'use client';

import type { Market, MoneyTrail, Timeline } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import type { ReactNode } from 'react';
import { useLocale } from '../lib/locale';

function EvidenceList<T>({ label, list, row }: { label: string; list: T[] | undefined; row: (item: T) => ReactNode }) {
  const { t } = useLocale();
  return <section>
    <h3>{t(label)}</h3>
    {list === undefined ? <p className="muted">{t('ops.unavailable')}</p> : list.length
      ? <ul>{list.map((item, index) => <li key={index}>{row(item)}</li>)}</ul>
      : <p className="muted">{t('ops.none')}</p>}
  </section>;
}

function Reference({ value }: { value: string | null }) {
  const { t } = useLocale();
  return value === null ? <span className="muted">{t('ops.unavailable')}</span> : <bdi>{value}</bdi>;
}

export function StaffTimeline({ timeline }: { timeline: Timeline }) {
  const { t } = useLocale();
  return <section className="ops-evidence" aria-label={t('ops.timeline')}>
    <h3>{t('ops.timeline')}</h3>
    <p><Reference value={timeline.orderId} /> · <Reference value={timeline.status} /></p>
    <p>{t('ops.payment_status')} <Reference value={timeline.paymentStatus} /></p>
    {timeline.entries.length > 0 ? <ol>{timeline.entries.map((entry, index) => <li key={index}>
      <time dateTime={entry.at}><bdi dir="ltr">{entry.at}</bdi></time> · <Reference value={entry.source} /> · <Reference value={entry.type} />
    </li>)}</ol> : <p className="muted">{t('ops.none')}</p>}
  </section>;
}

export function StaffMoneyTrail({ trail, market }: { trail: MoneyTrail; market: Market }) {
  const { locale, t, money } = useLocale();
  const knownCurrency = trail.marketId === market.id ? market.currency : undefined;
  const digits = new Intl.NumberFormat(locale);
  const amount = (minor: number, currency: string | undefined) => currency === market.currency
    ? money(minor, currency, market.currencyExponent)
    : t('ops.minor_units', { amount: isolate(digits.format(minor)) });
  const orderAmount = (minor: number) => amount(minor, knownCurrency);

  return <section className="ops-evidence" aria-label={t('ops.money_trail')}>
    <h3>{t('ops.money_trail')}</h3>
    <p><Reference value={trail.orderId} /> · <Reference value={trail.status} /></p>
    <p>{t('ops.order_total')} <strong>{orderAmount(trail.totalMinor)}</strong></p>
    <div className="ops-trail">
      <EvidenceList label="ops.charges" list={trail.charges} row={(entry) => <>
        <Reference value={entry.providerObjectId} /> · <strong>{orderAmount(entry.amountMinor)}</strong> · <Reference value={entry.status} />
      </>} />
      <EvidenceList label="ops.refunds" list={trail.refunds} row={(entry) => <>
        <Reference value={entry.providerRefundId} /> · <strong>{orderAmount(entry.amountMinor)}</strong> · <Reference value={entry.status} />
      </>} />
      <EvidenceList label="ops.provider_transactions" list={trail.providerTransactions} row={(entry) => <>
        <Reference value={entry.transactionId} /> · <Reference value={entry.kind} /> · <strong>{amount(entry.amountMinor, entry.currency)}</strong>
        {entry.currency && <span> <Reference value={entry.currency} /></span>}
        <p>{t('ops.fee')} {amount(entry.feeMinor, entry.currency)} · {t('ops.net')} {amount(entry.netMinor, entry.currency)}</p>
      </>} />
      <EvidenceList label="ops.journals" list={trail.journals} row={(entry) => <>
        <Reference value={entry.journalId} /> · <Reference value={entry.kind} />
        <p><Reference value={entry.economicEventKey} />{entry.providerRef !== null && <> · <Reference value={entry.providerRef} /></>}</p>
        <p>{t('ops.posted_at')} <time dateTime={entry.postedAt}><bdi dir="ltr">{entry.postedAt}</bdi></time></p>
      </>} />
      <section>
        <h3>{t('ops.maker_payable')}</h3>
        {trail.makerPayable === undefined ? <p className="muted">{t('ops.unavailable')}</p>
          : trail.makerPayable === null ? <p className="muted">{t('ops.no_payable')}</p> : <>
            <p><Reference value={trail.makerPayable.status} /> · <strong>{orderAmount(trail.makerPayable.amountMinor)}</strong></p>
            {trail.makerPayable.eligibleAt && <p>{t('ops.eligible_at')}{' '}
              <time dateTime={trail.makerPayable.eligibleAt}><bdi dir="ltr">{trail.makerPayable.eligibleAt}</bdi></time></p>}
          </>}
      </section>
      <EvidenceList label="ops.adjustments" list={trail.adjustments} row={(entry) => <>
        <strong>{orderAmount(entry.amountMinor)}</strong> · <Reference value={entry.reason} />
        <p>{t('ops.created_at')} <time dateTime={entry.createdAt}><bdi dir="ltr">{entry.createdAt}</bdi></time></p>
      </>} />
      <EvidenceList label="ops.recon_runs" list={trail.reconciliationRuns} row={(entry) => <>
        <bdi dir="ltr">{entry.localDate}</bdi> · <Reference value={entry.runId} />
      </>} />
      <EvidenceList label="ops.open_exceptions" list={trail.openExceptions} row={(entry) => <>
        <Reference value={entry.id} /> · <Reference value={entry.kind} />
      </>} />
    </div>
  </section>;
}
