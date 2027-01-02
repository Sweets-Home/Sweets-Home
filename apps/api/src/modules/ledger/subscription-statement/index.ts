import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { billingDue, localWithOffset } from '../../markets/subscription-quotes/calendar';
import { renewalPreference } from '../../payments/subscriptions/funding';
import { owner, stale, uuid, type ConsentPolicy } from '../../payments/subscriptions/acceptance';
import { transitionState } from '../../payments/subscriptions/transitions';
import { statement as payoutStatement } from '../desk/statement';
import { lockPayoutScope } from '../payouts/inputs';
import { subscriptionResiduals } from '../payouts/subscription-earnings';
import { history, invoiceView, timeline } from './records';
import { invoiceDetail } from './invoice-detail';
import { activeBenefits, allowedActions } from './overview';

/** Authenticated sandbox read only. Preserve the legacy order and payout contracts.
 * Eligibility is live and excludes reservations. The deduction line keeps the
 * original remaining balance even after that remainder is scheduled for payout. */
export async function makerSubscriptionStatement(
  tx: Tx, personId: string, clock: Clock, account: string, invoiceId?: string,
) {
  return (await snapshot(tx, personId, clock, account, invoiceId)).statement;
}

async function requireFreshReads(tx: Tx) {
  const { rows: [row] } = await tx.query("SELECT current_setting('transaction_isolation') AS isolation");
  if (row.isolation !== 'read committed') throw stale();
}

/** The maker's whole position at one instant. Every invoice is verified in
 * full, so one unsound record withholds the statement instead of hiding in it. */
export async function makerSubscriptionOverview(
  tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy, account: string, scope: 'summary' | 'statement',
) {
  await requireFreshReads(tx);
  const { statement, who, now, state, current } = await snapshot(tx, personId, clock, account);
  const { makerId: _maker, marketId: _market, currency: _currency, invoices: lines, deductions, timeline: events, ...standing } = statement;
  const detail = (line: typeof lines[number]) => invoiceDetail(tx, who, clock, policy, now, line,
    state?.activeInvoice?.invoiceId === line.invoiceId ? state.activeInvoice : null);
  const details = new Map<string, Awaited<ReturnType<typeof detail>>>();
  for (const line of lines) {
    if (scope === 'statement' || line.invoiceId === current?.invoiceId) details.set(line.invoiceId, await detail(line));
  }
  const latest = current ? details.get(current.invoiceId)! : null;
  const invoice = latest?.invoice ?? null;
  const summary = {
    owner: who, asOf: now.toISOString(),
    // The funding revision a preview must match. A grant or an empty account has none yet.
    version: state?.version || 1,
    ...standing, benefits: await activeBenefits(tx, who, now, standing),
    agreement: latest?.agreement ?? null, invoice,
    actions: await allowedActions(tx, who, policy, now, standing, state, invoice),
  };
  if (scope === 'summary') return summary;
  const views = [...details.values()];
  return { ...summary, deductions, timeline: events, invoices: views.map(v => v.invoice),
    agreements: [...new Map(views.map(v => [v.agreement.agreementId, v.agreement])).values()] };
}

/** Internal projection only. A reader that waited for the maker must see
 * the writer's commit, even if the caller previously read this invoice. */
export async function makerInvoiceDetail(
  tx: Tx, personId: string, clock: Clock, policy: ConsentPolicy, account: string, invoiceId: string,
) {
  await requireFreshReads(tx);
  const id = uuid.safeParse(invoiceId);
  if (!id.success) throw err.notFound();
  const { statement, who, now, state } = await snapshot(tx, personId, clock, account, id.data);
  const active = state?.activeInvoice;
  return invoiceDetail(tx, who, clock, policy, now, statement.invoices[0],
    active?.invoiceId === id.data ? active : null);
}

async function snapshot(
  tx: Tx, personId: string, clock: Clock, account: string, invoiceId?: string,
) {
  const who = await owner(tx, personId);
  const { makerId, marketId, currency } = who;
  const market = await lockPayoutScope(tx, who);
  const residuals = await subscriptionResiduals(tx, who, clock, account);
  const payouts = await payoutStatement(tx, who, market, () => clock.now(), account);
  const now = clock.now();
  const { bills, plan, period } = await history(tx, who, now);
  // An individual historical invoice still shows today's plan and renewal choice.
  const ref = uuid.safeParse(invoiceId);
  const selected = invoiceId === undefined ? bills : bills.filter(b => ref.success && b.invoiceId === ref.data);
  if (invoiceId !== undefined && !selected.length) throw err.notFound();
  const current = bills.find(b => b.invoiceId === period?.invoiceId) ?? bills[0];
  const state = current && plan !== 'review'
    ? await transitionState(tx, who, { now: () => now }, current.agreementId) : null;
  // Before issuance the due election can still fund that month. A later
  // future-only change belongs to the following local billing boundary.
  const waiting = state?.status === 'awaiting_invoice';
  const due = waiting ? await renewalPreference(tx, current.agreementId, current.ends) : null;
  const amount = (month: number) => current.schedule[Math.min(month, current.schedule.length - 1)].totalMinor;
  const deadline = due && new Date(current.ends.getTime() + 72 * 3600_000);
  const awaitingInvoice = due && deadline ? {
    dueAt: current.ends.toISOString(), amountMinor: amount(current.month + 1),
    route: due.route, canStillSettle: state!.canStillSettle, deadlineAt: deadline.toISOString(),
    deadlineLocal: localWithOffset(deadline, current.timezone),
  } : null;
  // Grace may have ended while an earlier claim still awaits a decision.
  // Only the transition can say whether the maker retained a future choice.
  const renewal = state?.futureRoute ? {
    pendingReconciliation: state.canStillSettle === 'reconcile',
    route: state.futureRoute, effectiveAt: state.futureEffectiveAt,
    dueAt: (waiting ? billingDue(current.anchor, current.month + 2) : current.ends).toISOString(),
    amountMinor: amount(current.month + (waiting ? 2 : 1)),
  } : null;
  const scheduled = payouts.batches.filter(b => b.state === 'scheduled' && b.runAt >= now).at(-1);
  const nextPayout = scheduled ? { batchId: scheduled.batchId, netMinor: scheduled.netMinor,
    cutoffAt: scheduled.cutoffAt.toISOString(), runAt: scheduled.runAt.toISOString(), version: scheduled.version } : null;
  const payoutCycle = payouts.cycle ? { cadence: payouts.cycle.cadence, version: payouts.cycle.version } : null;
  // Even a historical deduction can affect today's pool. A released hold
  // never restores the spent amount or invalidates a sound original receipt.
  const eligibleMinor = bills.some(b => b.allocationMismatch) ? null : residuals?.eligibleMinor ?? null;
  const invoices = selected.map(bill => {
    const line = invoiceView(bill, now);
    const active = state?.activeInvoice?.invoiceId === bill.invoiceId ? state.activeInvoice : null;
    // Manual payment is still on the website after a revocation or a spent
    // one-off choice. Only this invoice's active election can use earnings.
    const unpaid = line.status === 'grace' && active?.status === 'unpaid' && !line.review;
    const currentRoute = active?.route ?? (unpaid ? 'website' : null);
    const authorized = !unpaid ? null : currentRoute === 'earnings' ? eligibleMinor : 0;
    const shortfallMinor = line.status === 'paid' ? 0
      : authorized === null ? null : Math.max(0, line.dueMinor - authorized);
    return { ...line, currentRoute, eligibleMinor: authorized, shortfallMinor };
  });
  const deductions = invoices.filter(i => i.route === 'earnings').map(i => ({
    invoiceId: i.invoiceId, at: i.paidAt, amountMinor: -i.earningsDeductedMinor,
    remainingMinor: i.remainingAfterDeductionMinor, payoutBatchIds: i.payoutBatchIds,
  }));
  const statement = { makerId, marketId, currency, plan, period, awaitingInvoice, renewal, eligibleMinor,
    deductions, payoutCycle, nextPayout, nextCutoffAt: payouts.nextRun?.cutoffAt.toISOString() ?? null,
    nextRunAt: payouts.nextRun?.runAt.toISOString() ?? null, invoices, timeline: await timeline(tx, who, now) };
  return { statement, who, now, state, current };
}
