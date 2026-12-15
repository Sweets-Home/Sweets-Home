'use client';

import {
  ApiError, newIdempotencyKey, type ApiClient, type CheckoutAttention, type CheckoutAttentionResolution,
  type Market, type ReconciliationRun,
} from '@sah/contracts';
import { localDateOf } from '@sah/i18n';
import Link from 'next/link';
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useApi } from '../lib/api';
import { useLocale } from '../lib/locale';
import { useRead } from '../lib/read';
import { sandboxMakerNames } from '../lib/sandbox-config';
import { hasStaffRole, staffRoles } from '../lib/staff-access';
import { ErrorBanner } from './common';
import { FinanceMoney } from './finance-money/FinanceMoney';
import { useFinanceExpiry } from './finance-money/review';
import { StaffMoneyTrail, StaffTimeline } from './OpsEvidence';
import { StaffCases } from './resolution/Cases';
import { FounderDesk } from './resolution/Governance';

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
  async function execute(task: () => Promise<T>, success?: (value: T) => void | Promise<void>, failure?: (error: unknown) => void) {
    if (active.current !== scope || busy.current === scope) return;
    busy.current = scope;
    setState((previous) => ({
      scope, value: previous?.scope === scope ? previous.value : null, error: null, pending: true,
    }));
    try {
      const value = await task();
      if (active.current === scope) {
        await success?.(value);
        if (active.current === scope) setState({ scope, value, error: null, pending: false });
      }
    } catch (error) {
      if (active.current === scope) {
        setState((previous) => ({ scope, value: previous?.scope === scope ? previous.value : null, error, pending: false }));
        failure?.(error);
      }
    } finally {
      if (busy.current === scope) busy.current = null;
    }
  }
  return { current: state?.scope === scope ? state : null, execute };
}

export function OpsConsole() {
  const { person, market, client, restoring, mode } = useApi();
  useFinanceExpiry();
  const { t, ui, href } = useLocale();
  const [clientScope, setClientScope] = useState({ client, revision: 0 });
  const clientChanged = client !== clientScope.client;
  const clientRevision = clientScope.revision + Number(clientChanged);
  if (clientChanged) setClientScope({ client, revision: clientRevision });
  if (restoring) return <p role="status">{ui('loading')}</p>;
  if (!person) return <section className="empty"><h1>{t('nav.ops')}</h1>
    <p>{t('errors.unauthenticated')}</p><Link className="button" href={href('/sign-in')}>{ui('signIn')}</Link>
  </section>;
  if (!market) return <p role="status">{ui('loading')}</p>;
  const now = Date.now();
  const permits = (roles: Parameters<typeof hasStaffRole>[1], marketId: string | null = market.id) =>
    hasStaffRole(person.grants, roles, marketId, now);
  const access = {
    marketControls: permits(staffRoles.marketControls),
    checkoutAttention: permits(staffRoles.checkoutAttention),
    reconciliation: permits(staffRoles.reconciliation),
    timeline: permits(staffRoles.timeline),
    moneyTrail: permits(staffRoles.moneyTrail),
    platformFinance: permits(staffRoles.reconciliation, null),
    platformJobs: permits(staffRoles.platformJobs, null),
  };
  const paymentView = permits(staffRoles.financeReview) ? 'finance' : access.checkoutAttention ? 'checkout' : null;
  const grants = person.grants.map(({ role, marketId, expiresAt }) => JSON.stringify([role, marketId, expiresAt])).sort();
  const scope = JSON.stringify([mode, person.personId, market.id, clientRevision, paymentView, access, grants]);
  return <>
    <div className="page-heading"><h1>{t('nav.ops')}</h1><p>{market.name}</p></div>
    {access.timeline ? <div className="ops-grid" key={scope}>
      {mode === 'real' && <><StaffCases/><FounderDesk/></>}
      {mode === 'real' && access.reconciliation && <FinanceMoney/>}
      {access.marketControls && <MarketControls client={client} market={market} />}
      {paymentView && <PaymentReviewPanel client={client} market={market} view={paymentView}
        canResolveCheckout={access.checkoutAttention} canReviewReconciliation={access.reconciliation}
        platformFinance={access.platformFinance} platformJobs={access.platformJobs} />}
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

const inboxCounts = [
  ['unresolvedPayments', 'ops.unresolved'], ['refundsNeedingAttention', 'ops.refunds_attention'],
  ['deadJobs', 'ops.dead_jobs'], ['handoffReviews', 'ops.handoff_reviews'],
  ['pendingApprovals', 'ops.pending_approvals'], ['reconciliationExceptions', 'ops.recon_exceptions'],
] as const;

function accessDenied(error: unknown) {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

function matchesMarket(rowMarketId: unknown, marketId: string, allowUnattributed: boolean) {
  // Older projections can omit this field. Validate the scope when the response includes it.
  return rowMarketId === undefined || rowMarketId === marketId || (rowMarketId === null && allowUnattributed);
}

function PaymentReviewPanel({ client, market, view, canResolveCheckout, canReviewReconciliation, platformFinance, platformJobs }: {
  client: ApiClient; market: Market; view: 'finance' | 'checkout'; canResolveCheckout: boolean;
  canReviewReconciliation: boolean; platformFinance: boolean; platformJobs: boolean;
}) {
  const { locale, t, ui } = useLocale();
  const [resolution, setResolution] = useState<{ client: ApiClient; status: CheckoutAttentionResolution['status'] } | null>(null);
  const [actionDenial, setActionDenial] = useState<{ client: ApiClient; error: unknown } | null>(null);
  const load = useCallback(async () => {
    const inbox = await (view === 'finance' ? client.ops.paymentReview(market.id, { view: 'finance' }) : client.ops.paymentReview(market.id));
    if (inbox.checkoutAttention?.some((entry) => entry.marketId !== market.id)) {
      throw new ApiError(0, 'checkout_attention_identity_mismatch');
    }
    if (inbox.deadJobs.some(({ marketId }) => !matchesMarket(marketId, market.id, platformJobs))
      || inbox.reconciliationExceptions.some(({ marketId }) => marketId !== undefined
        && (!canReviewReconciliation || !matchesMarket(marketId, market.id, platformFinance)))) {
      throw new ApiError(0, 'payment_review_identity_mismatch');
    }
    return inbox;
  }, [client, market.id, view, canReviewReconciliation, platformFinance, platformJobs]);
  const read = useRead(load);
  const currentDenial = actionDenial?.client === client ? actionDenial : null;
  const denied = accessDenied(read.error) || currentDenial !== null;
  const badScope = read.error instanceof ApiError && (read.error.code === 'checkout_attention_identity_mismatch'
    || read.error.code === 'payment_review_identity_mismatch');
  const count = new Intl.NumberFormat(locale);
  const entries = read.value?.checkoutAttention ?? [];
  const outcome = resolution?.client === client ? resolution.status : null;
  return <section className="panel" aria-labelledby="payment-review">
    <div className="between"><h2 id="payment-review">{t('ops.review_inbox')}</h2>
      <button className="secondary" type="button" disabled={read.pending} onClick={() => void read.reload({
        background: true,
        task: async () => {
          const inbox = await load();
          if (currentDenial) setActionDenial((previous) => previous === currentDenial ? null : previous);
          return inbox;
        },
      })}>{ui('refresh')}</button>
    </div>
    <ErrorBanner error={read.error ?? currentDenial?.error} />
    {read.pending && !read.value && <p role="status">{ui('loading')}</p>}
    {read.value && !denied && !badScope && <dl className="ops-counts">
      {inboxCounts.map(([key, label]) => <div className="between" key={key}><dt>{t(label)}</dt><dd>{count.format(read.value![key].length)}</dd></div>)}
    </dl>}
    {read.value && canResolveCheckout && !denied && !badScope && <section className="stack" aria-labelledby="checkout-attention">
      <h3 id="checkout-attention">{t('ops.checkout_attention')}</h3>
      {outcome && <p role="status">{t(`ops.checkout_${outcome}`)}</p>}
      {entries.length === 0 && <p>{t('ops.checkout_attention_empty')}</p>}
      {entries.map((entry) => <CheckoutAttentionRow key={entry.childId} entry={entry} market={market} client={client}
        disabled={read.pending || Boolean(read.error)}
        onResolved={(result) => {
          setResolution({ client, status: result.status });
          void read.reload();
        }}
        onClosed={() => { void read.reload(); }}
        onDenied={(error) => { setActionDenial({ client, error }); setResolution(null); }} />)}
    </section>}
  </section>;
}

type AttentionAction = { action: 'admit' } | { action: 'reject'; reason: string };
type AttentionAttempt = { client: ApiClient; choice: AttentionAction; idempotencyKey: string };

function CheckoutAttentionRow({ entry, market, client, disabled, onResolved, onClosed, onDenied }: {
  entry: CheckoutAttention; market: Market; client: ApiClient; disabled: boolean;
  onResolved: (result: CheckoutAttentionResolution) => void; onClosed: () => void; onDenied: (error: unknown) => void;
}) {
  const { t, time, ui } = useLocale();
  const [reason, setReason] = useState({ client, text: '' });
  const [saved, setSaved] = useState<AttentionAttempt | null>(null);
  const command = useStaffCommand<CheckoutAttentionResolution>(client);
  const current = saved?.client === client ? saved : null;
  const state = command.current;
  const pending = Boolean(state?.pending);
  const unavailable = disabled || pending || Boolean(state?.value);
  const reasonText = reason.client === client ? reason.text : '';
  const cleaned = reasonText.trim();
  const valid = cleaned.length > 0 && cleaned.length <= 500;

  function resolve(choice: AttentionAction) {
    if (unavailable || entry.marketId !== market.id || (current && current.choice !== choice)) return;
    void command.execute(async () => {
      const attempt = current ?? { client, choice, idempotencyKey: newIdempotencyKey() };
      setSaved(attempt);
      const call = { idempotencyKey: attempt.idempotencyKey };
      const result = await (choice.action === 'admit'
        ? client.ops.admitCheckoutAttention(market.id, entry.childId, call)
        : client.ops.rejectCheckoutAttention(market.id, entry.childId, choice.reason, call));
      if (result.childId !== entry.childId || (choice.action === 'reject' && result.status !== 'rejected')) {
        throw new ApiError(0, 'checkout_attention_identity_mismatch');
      }
      return result;
    }, onResolved, (error) => {
      if (!(error instanceof ApiError)) return;
      if (accessDenied(error)) {
        setSaved(null);
        onDenied(error);
        return;
      }
      const closed = (error.status === 404 && error.code === 'checkout_child_not_found')
        || (error.status === 409 && error.code === 'checkout_attention_not_open');
      const invalid = error.status === 422 && (error.code === 'invalid_request' || error.code === 'idempotency_key_required');
      // An ambiguous response may follow a completed command. Keep its original key and body for retry.
      if (closed || invalid) setSaved(null);
      if (closed) onClosed();
    });
  }

  return <article className="outcome">
    <div className="between">
      <strong><bdi>{sandboxMakerNames[entry.makerId] ?? entry.makerId}</bdi></strong>
      <span>{t('charge.none')}</span>
    </div>
    <p>{t('ops.checkout_purchase')} <bdi>{entry.clientIntentId}</bdi></p>
    <p>{t('ops.checkout_since', { time: time(entry.since, market.timezone) })}</p>
    <ErrorBanner error={state?.error} />
    {pending && <p role="status">{t('ops.checkout_resolving')}</p>}
    {current ? <>
      {state?.error != null && <button type="button" className="secondary" disabled={unavailable} onClick={() => resolve(current.choice)}>{ui('retry')}</button>}
    </> : <form onSubmit={(event) => {
      event.preventDefault();
      if (valid) resolve({ action: 'reject', reason: cleaned });
    }}>
      <label className="field">{t('ops.reason')}
        <input required maxLength={500} disabled={unavailable} value={reasonText}
          onChange={(event) => setReason({ client, text: event.target.value })} />
      </label>
      <div className="actions">
        <button type="button" disabled={unavailable} onClick={() => resolve({ action: 'admit' })}>{t('ops.checkout_admit')}</button>
        <button type="submit" className="secondary" disabled={unavailable || !valid}>{t('ops.checkout_reject')}</button>
      </div>
    </form>}
  </article>;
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
          || !Number.isFinite(elapsed) || elapsed <= 0 || (reply.imported && !platformFinance)
          || reply.openExceptions.some(({ marketId }) => !matchesMarket(marketId, market.id, platformFinance))) {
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
