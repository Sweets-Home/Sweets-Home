'use client';

import { ApiError, type ApiClient, type Market, type PaymentReview, type ReconciliationRun } from '@sah/contracts';
import { localDateOf } from '@sah/i18n';
import Link from 'next/link';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/api';
import { useLocale } from '../lib/locale';
import { useRead } from '../lib/read';
import { hasStaffRole, staffRoles } from '../lib/staff-access';
import { ErrorBanner } from './common';
import { StaffMoneyTrail, StaffTimeline } from './OpsEvidence';

type CommandState<T> = { scope: object; value: T | null; error: unknown; pending: boolean };

function useStaffCommand<T>(client: ApiClient) {
  const scope = useMemo(() => ({}), [client]);
  const active = useRef<object | null>(null);
  const busy = useRef<object | null>(null);
  const [state, setState] = useState<CommandState<T> | null>(null);
  useLayoutEffect(() => {
    active.current = scope;
    return () => {
      active.current = null;
      if (busy.current === scope) busy.current = null;
    };
  }, [scope]);
  async function execute(task: () => Promise<T>, success?: () => void | Promise<void>) {
    if (active.current !== scope || busy.current === scope) return;
    busy.current = scope;
    setState((previous) => ({
      scope, value: previous?.scope === scope ? previous.value : null, error: null, pending: true,
    }));
    try {
      const value = await task();
      if (active.current === scope) {
        await success?.();
        if (active.current === scope) setState({ scope, value, error: null, pending: false });
      }
    } catch (error) {
      if (active.current === scope) setState((previous) => ({ scope, value: previous?.scope === scope ? previous.value : null, error, pending: false }));
    } finally {
      if (busy.current === scope) busy.current = null;
    }
  }
  return { current: state?.scope === scope ? state : null, execute };
}

export function OpsConsole() {
  const { person, market, client, restoring } = useApi();
  const { t, ui, href } = useLocale();
  if (restoring) return <p role="status">{ui('loading')}</p>;
  if (!person) return <section className="empty"><h1>{t('nav.ops')}</h1>
    <p>{t('errors.unauthenticated')}</p><Link className="button" href={href('/sign-in')}>{ui('signIn')}</Link>
  </section>;
  if (!market) return <p role="status">{ui('loading')}</p>;
  const access = {
    marketControls: hasStaffRole(person.grants, staffRoles.marketControls, market.id),
    paymentReview: hasStaffRole(person.grants, staffRoles.paymentReview, market.id),
    reconciliation: hasStaffRole(person.grants, staffRoles.reconciliation, market.id),
    timeline: hasStaffRole(person.grants, staffRoles.timeline, market.id),
    moneyTrail: hasStaffRole(person.grants, staffRoles.moneyTrail, market.id),
    platformFinance: hasStaffRole(person.grants, ['FIN'], null),
  };
  const scope = `${person.personId}:${market.id}:${Object.values(access).map(Number).join('')}`;
  return <>
    <div className="page-heading"><h1>{t('nav.ops')}</h1><p>{market.name}</p></div>
    {access.timeline ? <div className="ops-grid" key={scope}>
      {access.marketControls && <MarketControls client={client} market={market} />}
      {access.paymentReview && <PaymentReviewPanel client={client} marketId={market.id} />}
      {access.reconciliation && <ReconcilePanel client={client} market={market} platformFinance={access.platformFinance} />}
      <OrderLookup client={client} market={market} canViewMoney={access.moneyTrail} />
    </div> : <ErrorBanner error={new ApiError(403, 'missing_grant')} />}
  </>;
}

function MarketControls({ client, market }: { client: ApiClient; market: Market }) {
  const { refreshMarket } = useApi();
  const { t } = useLocale();
  const [reason, setReason] = useState('');
  const command = useStaffCommand<{ before: Market; reply: Market }>(client);
  const change = command.current?.value;
  const replyIsNewer = change && typeof market.version === 'number' && typeof change.reply.version === 'number'
    && change.reply.version > market.version;
  const open = change && (replyIsNewer || change.before === market) ? change.reply.checkoutEnabled : market.checkoutEnabled;
  const pending = Boolean(command.current?.pending);
  const cleaned = reason.trim();
  const valid = cleaned.length > 0 && cleaned.length <= 500;
  return <section className="panel" aria-labelledby="market-controls">
    <h2 id="market-controls">{t('ops.market_controls')}</h2>
    <p role="status">{t(pending ? 'ops.saving' : open ? 'ops.orders_open' : 'ops.orders_paused')}</p>
    <ErrorBanner error={command.current?.error} />
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!valid) return;
      void command.execute(async () => {
        const reply = await (open ? client.ops.pause(market.id, cleaned) : client.ops.resume(market.id, cleaned));
        if (reply.id !== market.id || reply.checkoutEnabled === open) throw new ApiError(0, 'market_identity_mismatch');
        return { before: market, reply };
      }, () => { setReason(''); return refreshMarket(); });
    }}>
      <label className="field">{t('ops.reason')}
        <input maxLength={500} required disabled={pending} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      <div className="actions"><button disabled={!valid || pending}>{t(open ? 'ops.pause' : 'ops.resume')}</button></div>
    </form>
  </section>;
}

const inboxCounts: [keyof PaymentReview, string][] = [
  ['unresolvedPayments', 'ops.unresolved'], ['refundsNeedingAttention', 'ops.refunds_attention'],
  ['deadJobs', 'ops.dead_jobs'], ['handoffReviews', 'ops.handoff_reviews'],
  ['pendingApprovals', 'ops.pending_approvals'], ['reconciliationExceptions', 'ops.recon_exceptions'],
];

function PaymentReviewPanel({ client, marketId }: { client: ApiClient; marketId: string }) {
  const { locale, t, ui } = useLocale();
  const load = useCallback(() => client.ops.paymentReview(marketId), [client, marketId]);
  const read = useRead(load);
  const denied = read.error instanceof ApiError && (read.error.status === 401 || read.error.status === 403);
  const count = new Intl.NumberFormat(locale);
  return <section className="panel" aria-labelledby="payment-review">
    <div className="between"><h2 id="payment-review">{t('ops.review_inbox')}</h2>
      <button className="secondary" type="button" disabled={read.pending} onClick={() => void read.reload({ background: true })}>{ui('refresh')}</button>
    </div>
    <ErrorBanner error={read.error} />
    {read.pending && !read.value && <p role="status">{ui('loading')}</p>}
    {read.value && !denied && <dl className="ops-counts">
      {inboxCounts.map(([key, label]) => <div className="between" key={key}><dt>{t(label)}</dt><dd>{count.format(read.value![key].length)}</dd></div>)}
    </dl>}
  </section>;
}

function ReconcilePanel({ client, market, platformFinance }: { client: ApiClient; market: Market; platformFinance: boolean }) {
  const { locale, t } = useLocale();
  const [day, setDay] = useState(() => localDateOf(new Date(), market.timezone));
  const command = useStaffCommand<ReconciliationRun>(client);
  const pending = Boolean(command.current?.pending);
  const run = !pending && !command.current?.error && command.current?.value?.localDate === day ? command.current.value : null;
  const count = new Intl.NumberFormat(locale);
  const duration = run ? (Date.parse(run.rangeTo) - Date.parse(run.rangeFrom)) / 3_600_000 : 0;
  return <section className="panel" aria-labelledby="reconciliation">
    <h2 id="reconciliation">{t('ops.reconciliation')}</h2>
    <ErrorBanner error={command.current?.error} />
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!day) return;
      void command.execute(async () => {
        const reply = await client.ops.reconcile(market.id, day);
        const elapsed = Date.parse(reply.rangeTo) - Date.parse(reply.rangeFrom);
        if (reply.marketId !== market.id || reply.localDate !== day || reply.timeZone !== market.timezone
          || !Number.isFinite(elapsed) || elapsed <= 0 || (reply.imported && !platformFinance)) {
          throw new ApiError(0, 'reconciliation_identity_mismatch');
        }
        return reply;
      });
    }}>
      <label className="field">{t('ops.business_day')}
        <input type="date" dir="ltr" required value={day} disabled={pending} onChange={(event) => setDay(event.target.value)} />
      </label>
      <div className="actions"><button disabled={!day || pending}>{t('ops.reconcile')}</button></div>
    </form>
    {pending && <p role="status">{t('ops.recon_running')}</p>}
    {run && <dl className="ops-run" aria-live="polite">
      <div><dt>{t('ops.run')}</dt><dd><bdi>{run.runId}</bdi></dd></div>
      <div><dt>{t('ops.business_day')}</dt><dd><bdi dir="ltr">{run.localDate}</bdi></dd></div>
      <div><dt>{t('ops.market_zone')}</dt><dd><bdi dir="ltr">{run.timeZone}</bdi></dd></div>
      <div><dt>{t('ops.utc_window')}</dt><dd>
        <time dateTime={run.rangeFrom}><bdi dir="ltr">{run.rangeFrom}</bdi></time>
        <span aria-hidden="true"> → </span>
        <time dateTime={run.rangeTo}><bdi dir="ltr">{run.rangeTo}</bdi></time>
        <p>{t('ops.window_hours', { count: count.format(duration) })}</p>
      </dd></div>
      <div><dt>{t('ops.matched')}</dt><dd>{count.format(run.matched)}</dd></div>
      <div><dt>{t('ops.open_exceptions')}</dt><dd>{count.format(run.openExceptions.length)}</dd></div>
      <div><dt>{t('ops.provider_import')}</dt><dd>{t(run.imported ? 'ops.imported' : 'ops.import_skipped')}</dd></div>
    </dl>}
  </section>;
}

type Lookup = { orderId: string; kind: 'timeline' | 'money' };

function OrderLookup({ client, market, canViewMoney }: { client: ApiClient; market: Market; canViewMoney: boolean }) {
  const { t, ui } = useLocale();
  const [orderId, setOrderId] = useState('');
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const id = orderId.trim();
  const load = useCallback(async () => {
    if (!lookup) return null;
    const { kind, orderId } = lookup;
    const check = (reply: { orderId: string; marketId?: string }) => {
      if (reply.orderId !== orderId || (reply.marketId !== undefined && reply.marketId !== market.id)) {
        throw new ApiError(0, 'order_identity_mismatch');
      }
    };
    if (kind === 'timeline') {
      const timeline = await client.ops.timeline(orderId);
      check(timeline);
      return { kind, timeline } as const;
    }
    const trail = await client.ops.moneyTrail(orderId);
    check(trail);
    return { kind, trail } as const;
  }, [client, lookup, market.id]);
  const read = useRead(lookup ? load : null);
  function start(kind: Lookup['kind']) {
    if (!id) return;
    if (lookup?.kind === kind && lookup.orderId === id) void read.reload({ background: true });
    else setLookup({ kind, orderId: id });
  }
  return <section className="panel ops-lookup" aria-labelledby="order-lookup">
    <h2 id="order-lookup">{t('ops.order_lookup')}</h2>
    <form onSubmit={(event) => { event.preventDefault(); start('timeline'); }}>
      <label className="field">{t('ops.order_id')}
        <input dir="ltr" required value={orderId} onChange={(event) => { setOrderId(event.target.value); setLookup(null); }} />
      </label>
      <div className="actions">
        <button disabled={!id || (read.pending && lookup?.kind === 'timeline')}>{t('ops.look_up')}</button>
        {canViewMoney && <button className="secondary" type="button" disabled={!id || (read.pending && lookup?.kind === 'money')}
          onClick={() => start('money')}>{t('ops.money_trail')}</button>}
      </div>
    </form>
    <ErrorBanner error={read.error} />
    {read.pending && <p role="status">{ui('loading')}</p>}
    {!read.error && read.value?.kind === 'timeline' && <StaffTimeline timeline={read.value.timeline} />}
    {!read.error && read.value?.kind === 'money' && <StaffMoneyTrail trail={read.value.trail} market={market} />}
  </section>;
}
