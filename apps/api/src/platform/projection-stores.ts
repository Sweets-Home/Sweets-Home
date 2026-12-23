import { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
import type { Scope } from '../modules/operations/trust/badge';
import { queueTrustRefresh } from '../modules/operations/trust/refresh';
import { uuid } from '../modules/orders/validation';
import { fakeSandboxEnabled } from '../sandbox/offset-clock';
import type { Deps } from './deps';
import { RetryLater } from './jobs';

const target = z.union([
  z.strictObject({ makerIds: z.array(uuid).min(1).max(25) }),
  z.strictObject({ marketId: uuid, limit: z.int().min(1).max(25), after: uuid.optional() }),
]);

async function changedScopes(tx: Tx, change: z.output<typeof target>) {
  if ('makerIds' in change) {
    const ids = [...new Set(change.makerIds)];
    const { rows } = await tx.query<Scope>(`
      SELECT id AS "makerId", market_id AS "marketId" FROM makers
      WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`, [ids]);
    if (rows.length !== ids.length) throw new RetryLater('Changed maker unavailable');
    return { scopes: rows, nextAfter: null };
  }

  // Include inactive and restricted makers. Their previous badges must expire too.
  const market = await tx.query('SELECT id FROM markets WHERE id=$1 FOR SHARE', [change.marketId]);
  if (!market.rowCount) throw new RetryLater('Changed market unavailable');
  const { rows } = await tx.query<Scope>(`
    SELECT id AS "makerId", market_id AS "marketId" FROM makers
    WHERE market_id=$1 AND ($2::uuid IS NULL OR id>$2)
    ORDER BY id LIMIT $3 FOR SHARE`, [change.marketId, change.after ?? null, change.limit + 1]);
  const nextAfter = rows.length > change.limit ? rows[change.limit - 1].makerId : null;
  return { scopes: rows.slice(0, change.limit), nextAfter };
}

/** Explicit post-commit wake-up for a store, governance execution or market change.
 * Resume the same market after nextAfter. Global recovery belongs to trust.sweep. */
export async function refreshChangedStores(deps: Deps, input: z.input<typeof target>) {
  if (!fakeSandboxEnabled(deps.config)) throw new Error('Store refresh fenced');
  const { FakePaymentProvider } = await import('../modules/payments/fake-provider');
  function assertEnabled() {
    if (!fakeSandboxEnabled(deps.config) || !(deps.payments instanceof FakePaymentProvider)) {
      throw new Error('Store refresh fenced');
    }
  }
  assertEnabled();
  const change = target.parse(input);
  // A concurrent event relay may reach the same trust job keys in another order.
  for (let attempt = 1; ; attempt++) {
    assertEnabled();
    try {
      return await withTx(deps.pool, async tx => {
        assertEnabled();
        const { scopes, nextAfter } = await changedScopes(tx, change);
        const now = deps.clock.now();
        let queued = 0;
        for (const scope of scopes) {
          if (await queueTrustRefresh(tx, scope, now)) queued++;
        }
        assertEnabled();
        return { examined: scopes.length, queued, nextAfter };
      });
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (attempt >= 3 || (code !== '40P01' && code !== '40001')) throw error;
    }
  }
}
