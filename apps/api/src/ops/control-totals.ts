import { isDeepStrictEqual } from 'node:util';
import type { Queryable } from '../db/pool';

export interface ControlTotals {
  ordersByStatus: Record<string, number>;
  heldUnits: number;
  stockOnHandUnits: number;
  succeededCaptures: { count: number; sumMinor: number };
  payablesByStatus: Record<string, number>;
  refundsByStatus: Record<string, number>;
  ledgerByAccount: Record<string, number>;
  journalCount: number;
  unprocessedProviderEvents: number;
}

/** Aggregate one database snapshot so concurrent commits cannot mix old and new totals. */
export async function controlTotals(db: Queryable): Promise<ControlTotals> {
  const { rows: [totals] } = await db.query<ControlTotals>(`
    WITH orders AS (
      SELECT status AS k, count(*) AS v FROM seller_orders GROUP BY status
    ), payables_by_status AS (
      SELECT status AS k, sum(amount_minor) AS v FROM payables GROUP BY status
    ), current_refunds AS (
      SELECT DISTINCT ON (reservation_id) reservation_id, status
      FROM refunds ORDER BY reservation_id, attempt_no DESC
    ), refunds_by_status AS (
      SELECT r.status AS k, sum(rr.amount_minor) AS v
      FROM current_refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id
      GROUP BY r.status
    ), ledger AS (
      SELECT account || ':' || currency AS k, sum(amount_minor) AS v
      FROM postings GROUP BY account, currency
    )
    SELECT
      (SELECT coalesce(jsonb_object_agg(k, v), '{}') FROM orders) AS "ordersByStatus",
      (SELECT coalesce(sum(quantity), 0) FROM reservations WHERE status = 'held') AS "heldUnits",
      (SELECT coalesce(sum(on_hand), 0) FROM stock_items) AS "stockOnHandUnits",
      (SELECT jsonb_build_object('count', count(*), 'sumMinor', coalesce(sum(amount_minor), 0))
        FROM payment_attempts WHERE status = 'succeeded') AS "succeededCaptures",
      (SELECT coalesce(jsonb_object_agg(k, v), '{}') FROM payables_by_status) AS "payablesByStatus",
      (SELECT coalesce(jsonb_object_agg(k, v), '{}') FROM refunds_by_status) AS "refundsByStatus",
      (SELECT coalesce(jsonb_object_agg(k, v), '{}') FROM ledger) AS "ledgerByAccount",
      (SELECT count(*) FROM journals) AS "journalCount",
      (SELECT count(*) FROM provider_events WHERE processed_at IS NULL) AS "unprocessedProviderEvents"
  `);
  for (const [field, total] of Object.entries(totals)) {
    const values = typeof total === 'object' ? Object.values(total) : [total];
    if (!values.every(Number.isSafeInteger)) throw new Error(`restore control total is outside safe integer range: ${field}`);
  }
  return totals;
}

export function diffTotals(a: ControlTotals, b: ControlTotals): string[] {
  return (Object.keys(a) as (keyof ControlTotals)[]).filter(key => !isDeepStrictEqual(a[key], b[key]));
}
