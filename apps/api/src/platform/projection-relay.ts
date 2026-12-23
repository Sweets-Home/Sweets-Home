import { z } from 'zod';
import { withTx } from '../db/pool';
import { queueWeekChange } from '../modules/ledger/tiers/close';
import { enqueueQualifications } from '../modules/ledger/tiers/events';
import { queueTrustEvent } from '../modules/operations/trust/refresh';
import { uuid } from '../modules/orders/validation';
import { fakeSandboxEnabled } from '../sandbox/offset-clock';
import type { Deps } from './deps';
import { RetryLater } from './jobs';

const batch = z.strictObject({
  eventIds: z.array(uuid).max(100),
  qualificationLimit: z.int().min(0).max(100),
});
const aggregates = new Map([
  ['qualification.changed', 'qualification'],
  ['order.completed', 'seller_order'],
  ['fulfillment.score_changed', 'fulfillment'],
  ['review.rating_changed', 'review'],
]);

/** One explicit call after producer commit. The optional qualification scan uses
 * its own durable job keys, independently of the IDs for week and trust work. */
export async function relayProjections(deps: Deps, input: z.input<typeof batch>) {
  if (!fakeSandboxEnabled(deps.config)) throw new Error('Projection relay fenced');
  // A restored worker can also advertise a fake test account.
  const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
  function assertEnabled() {
    if (!fakeSandboxEnabled(deps.config) || !(deps.payments instanceof FakePaymentProvider)) {
      throw new Error('Projection relay fenced');
    }
  }
  assertEnabled();
  const { eventIds, qualificationLimit } = batch.parse(input);
  const ids = [...new Set(eventIds)];

  return withTx(deps.pool, async tx => {
    assertEnabled();
    const now = deps.clock.now();
    const { rows } = await tx.query<{ id: string; event_type: string; aggregate_type: string }>(`
      SELECT id,event_type,aggregate_type FROM outbox
      WHERE id=ANY($1::uuid[]) AND occurred_at<=$2 ORDER BY id FOR SHARE`, [ids, now]);
    if (rows.length !== ids.length) throw new RetryLater('Projection source unavailable');

    const qualifications = qualificationLimit ? await enqueueQualifications(tx, now, qualificationLimit) : 0;
    let weekChanges = 0;
    let trustRefreshes = 0;
    for (const row of rows) {
      const expected = aggregates.get(row.event_type);
      if (!expected) continue;
      if (row.aggregate_type !== expected) throw new Error('Projection source aggregate mismatch');
      if (row.event_type === 'qualification.changed') {
        if (await queueWeekChange(tx, row.id, now)) weekChanges++;
      } else if (await queueTrustEvent(tx, row.id, now)) trustRefreshes++;
    }
    assertEnabled();
    return { qualifications: qualifications ?? 0, weekChanges, trustRefreshes };
  });
}
