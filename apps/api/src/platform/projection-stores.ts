import { z } from 'zod';
import { withTx, type Tx } from '../db/pool';
import { trustState, type Scope } from '../modules/operations/trust/badge';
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

// False from queueTrustRefresh can mean either a current projection or a
// conflicting operation key. Only matching pending work covers a stale store.
async function verifyCoverage(tx: Tx, scope: Scope, now: Date) {
  const state = await trustState(tx, scope, now);
  if (!state.policy || state.fresh) return;
  if (state.prior && state.prior.asOf > now) throw new RetryLater('Store snapshot ahead of clock');
  const inputVersion = (state.prior?.inputVersion ?? 0) + 1;
  const key = ['trust.refresh', scope.makerId, scope.marketId, inputVersion, state.source].join(':');
  // Workers take the job lock before the maker lock. Read the committed receipt
  // without taking those locks in reverse order. Expired leases are reclaimable.
  const { rows: [job] } = await tx.query<{ payload: unknown }>(`
    SELECT payload FROM jobs WHERE operation_key=$1 AND kind='trust.refresh' AND (
      (status='ready' AND attempts>=0 AND attempts<max_attempts AND lease_token IS NULL AND lease_expires_at IS NULL)
      OR (status='leased' AND attempts>0 AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    )`, [key]);
  const expected = z.strictObject({
    makerId: z.literal(scope.makerId), marketId: z.literal(scope.marketId),
    inputVersion: z.literal(inputVersion), source: z.literal(state.source),
    dailyBoundary: z.iso.datetime().optional(),
  });
  if (!job || !expected.safeParse(job.payload).success) throw new Error('Store refresh requires reconciliation');
}

/** Explicit post-commit wake-up for a store, governance execution or market change.
 * Resume the same market after nextAfter only when the entire page succeeded. */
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
          else await verifyCoverage(tx, scope, now);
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
