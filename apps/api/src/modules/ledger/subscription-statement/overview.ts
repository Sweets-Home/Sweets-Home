import type { Tx } from '../../../db/pool';
import { DomainError } from '../../../platform/errors';
import { entitlementAt } from '../../orders/plan-facts';
import type { ConsentPolicy, Owner } from '../../payments/subscriptions/acceptance';
import { describe, type parseChoice } from '../../payments/subscriptions/funding';
import type { transitionState } from '../../payments/subscriptions/transitions';
import type { invoiceDetail } from './invoice-detail';

type State = Awaited<ReturnType<typeof transitionState>>;
type Invoice = Awaited<ReturnType<typeof invoiceDetail>>['invoice'];
type Action = 'quote' | 'future' | 'invoice' | 'revoke' | 'cancel';
export interface Standing {
  plan: string;
  period: unknown;
  payoutCycle: { cadence: string } | null;
}

/** Ask the command's own guard. A button that the server would refuse is never offered. */
async function permitted(tx: Tx, who: Owner, policy: ConsentPolicy, now: Date,
  choice: ReturnType<typeof parseChoice>) {
  try {
    await describe(tx, who, { now: () => now }, policy, choice, now);
    return true;
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
}

export async function allowedActions(tx: Tx, who: Owner, policy: ConsentPolicy, now: Date,
  { plan }: Standing, state: State | null, invoice: Invoice | null): Promise<Action[]> {
  if (plan === 'review') return [];
  if (!invoice || !state) return ['quote'];
  const { agreementId, status, kind, review } = invoice;
  const waiting = state.status === 'awaiting_invoice';
  if (!state.activeInvoice && state.status === 'ended') return status === 'pending' || review ? [] : ['quote'];
  // Unknown earnings cannot be compared with the amount due, so offer nothing until they are known.
  if (kind === 'grant' || (status === 'grace' && !review && invoice.eligibleMinor === null)) return [];
  const actions: Action[] = [];
  const held = status === 'pending' || review;
  if (!held && await permitted(tx, who, policy, now, { action: 'future', agreementId, route: 'website' })) actions.push('future');
  if (invoice.actions.includes('choose-invoice')) actions.push('invoice');
  // Offer to stop only what is still running.
  const { futureRoute, canStillSettle } = state;
  const collecting = canStillSettle === 'earnings' || canStillSettle === 'website';
  if ((futureRoute || collecting) && await permitted(tx, who, policy, now, { action: 'revoke', agreementId })) actions.push('revoke');
  if ((futureRoute || waiting || status === 'grace') && await permitted(tx, who, policy, now, { action: 'cancel', agreementId })) {
    actions.push('cancel');
  }
  return actions;
}

/** Commission uses the recorded entitlement, not the invoice. Until the worker
 * records Premium for this instant, do not claim a rate the maker is not getting. */
export async function activeBenefits(tx: Tx, who: Owner, now: Date, { plan, period, payoutCycle }: Standing) {
  if (plan !== 'premium' || !period) return [];
  const fact = await entitlementAt(tx, who.makerId, now);
  if (fact.status !== 'resolved' || fact.plan !== 'premium') return [];
  const rates = ['premium_volume', 'premium_referral'];
  return payoutCycle?.cadence === 'weekly' ? [...rates, 'weekly_cycle'] : rates;
}
