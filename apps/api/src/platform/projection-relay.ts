import { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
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

  const write = async (tx: Tx) => {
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
  };

  // Different event IDs can target the same trust keys in opposite order.
  // Restart the entire aborted transaction with the original IDs and limits.
  for (let attempt = 1; ; attempt++) {
    assertEnabled();
    try {
      return await withTx(deps.pool, write);
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt >= 3 || (code !== '40P01' && code !== '40001')) throw error;
    }
  }
}
