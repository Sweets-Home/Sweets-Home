import { randomUUID } from 'node:crypto';
import type { Tx } from '../../../src/db/pool';

// Transaction-local projections of optional Plan 04 sources. These fixtures
// exercise the integration contract even when the other migrations are absent.
export async function installCaseFeed(tx: Tx) {
  await tx.query(`
    CREATE TEMP TABLE support_cases (id uuid PRIMARY KEY, seller_order_id uuid) ON COMMIT DROP;
    CREATE TEMP TABLE support_case_events (case_id uuid, version int, state jsonb) ON COMMIT DROP;
    CREATE TEMP TABLE payout_recovery_events (seller_order_id uuid, event jsonb) ON COMMIT DROP
  `);
}

export async function addCaseState(tx: Tx, orderId: string, state: object, id = randomUUID()) {
  await tx.query('INSERT INTO support_cases VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, orderId]);
  await tx.query(`INSERT INTO support_case_events
    SELECT $1,coalesce(max(version),0)+1,$2::jsonb FROM support_case_events WHERE case_id=$1`, [id, state]);
  return id;
}
