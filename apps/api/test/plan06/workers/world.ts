import { randomUUID } from 'node:crypto';
import { withTx, type Tx } from '../../../src/db/pool';
import { recordPayoutSignal } from '../../../src/modules/ledger/payouts';
import { subscriptionOfferCommand } from '../../../src/modules/markets/subscription-offers';
import { subscriptionQuote } from '../../../src/modules/markets/subscription-quotes';
import { provisionBasic } from '../../../src/modules/orders/subscription-entitlements/facts';
import type { FakeSubscriptionGateway } from '../../../src/modules/payments/fake-provider';
import {
  acceptSubscriptionQuote, confirmSubscriptionFunding, enrollSubscription, previewSubscriptionFunding,
} from '../../../src/modules/payments/subscriptions';
import { recordAudit } from '../../../src/platform/audit';
import type { Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { prepare } from '../../payments/partial-refunds/fixture';
import { makerId, policy } from '../benefits/world';

const { makerA, makerB, founderA, founderB } = SANDBOX_IDS.people;
const marketId = SANDBOX_IDS.markets.pilot;

export async function seedSecondMaker(tx: Tx) {
  const at = new Date('2026-11-19T00:00:00Z');
  const maker = CATALOG_IDS.makers.b;
  await recordAudit(tx, { actorId: makerB, action: 'maker.draft_created',
    subjectType: 'maker', subjectId: maker, marketId, at });
  await provisionBasic(tx, maker, marketId, at);
}

export async function enroll(sb: Sandbox, gateway: FakeSubscriptionGateway,
  options: { grant?: boolean; other?: boolean; lost?: boolean; ar?: boolean } = {}) {
  const { clock, deps: { pool } } = sb;
  const actor = options.other ? makerB : makerA;
  const maker = options.other ? CATALOG_IDS.makers.b : makerId;
  const offer = { marketId, makerId: maker, offerRef: randomUUID(), reason: 'synthetic' };
  const from = '2026-12-01T05:00:00Z', to = '2027-02-01T05:00:00Z';
  const terms = { opensAt: from, endsAt: to, qualifiesFrom: from, qualifiesUntil: to, currency: 'USD',
    regularMinor: 2999, ...(options.grant
      ? { kind: 'grant', freeMonths: 1, grantStartsAt: to, grantEndsAt: '2027-03-01T05:00:00Z' }
      : { kind: 'paid', introMinor: 1999, introMonths: 3 }) };
  for (const action of ['draft', 'approve', 'publish']) {
    await withTx(pool, tx => subscriptionOfferCommand(tx, action === 'draft' ? founderA : founderB, clock,
      randomUUID(), { ...offer, action, ...(action === 'draft' ? { terms, expectedVersion: 0 } : { expectedVersion: 1 }) }));
  }
  const quote = await withTx(pool, tx => subscriptionQuote(tx, actor, clock, policy.quote, randomUUID(),
    { locale: options.ar ? 'ar' : 'en' }));
  const acceptance = await withTx(pool, tx => acceptSubscriptionQuote(tx, actor, clock, policy, randomUUID(), {
    quote, agreementVersion: policy.agreementVersion, route: options.grant ? 'grant' : 'website', accepted: true,
  }));
  const result = await enrollSubscription(pool, actor, clock, policy, randomUUID(), { acceptanceId: acceptance.id },
    options.lost ? { mode: 'fake', charge: async r => {
      await gateway.enrollment.charge(r);
      throw new Error('lost reply');
    } } : gateway.enrollment);
  const choose = async (route: 'website' | 'earnings' | 'cancel', invoiceId?: string) => {
    const agreementId = result.agreementId;
    const choice = route === 'cancel' ? { action: 'cancel', agreementId } : invoiceId
      ? { action: 'invoice', invoiceId, agreementId, route } : { action: 'future', agreementId, route };
    const preview = await withTx(pool, tx => previewSubscriptionFunding(tx, actor, clock, policy, choice));
    return withTx(pool, tx => confirmSubscriptionFunding(tx, actor, clock, policy, randomUUID(), { preview, accepted: true }));
  };
  return { ...result, choose };
}

export async function releaseEarnings(sb: Sandbox) {
  const sale = await prepare(sb, [{ unitPriceMinor: 10000, quantity: 1 }], 0, 0, 0);
  await sale.complete();
  const { rows: [payable] } = await sb.deps.pool.query(
    'SELECT id,amount_minor,eligible_at FROM payables WHERE seller_order_id=$1', [sale.orderId]);
  sb.clock.set(payable.eligible_at.toISOString());
  const reference = randomUUID();
  await withTx(sb.deps.pool, tx => recordPayoutSignal(tx, { makerId, marketId, currency: 'USD' }, {
    kind: 'available', reference, payableId: payable.id, amountMinor: payable.amount_minor, observedAt: sb.clock.now(),
  }));
  return reference;
}
