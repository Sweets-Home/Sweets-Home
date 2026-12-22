import type { Queryable } from '../../db/pool';

/**
 * P03-03: preorder policy is configured per market and versioned (`preorder_policies`). No code path supplies a default and nothing
 * in production source writes a row. The values in use are Ahmed Salah's decisions of 2026-12-21 and 2026-12-22, awaiting
 * Abdulrahman Ibrahim's confirmation.
 */
export interface PreorderPolicy {
  marketId: string;
  version: string;
  /** How long a maker has to answer, in elapsed time from when the request reaches them. */
  manualResponseMs: number;
  /** Replies close at the latest this long before the order's latest preparation start. */
  replyCloseMarginMs: number;
  /** The one rule that exists: payment must be complete before the order's latest preparation start. */
  paymentCutoff: 'latest_preparation_start';
  maxUnpaidTotal: number;
  maxUnpaidPerMaker: number;
}

interface PolicyRow {
  marketId: string; version: number; responseMinutes: number; marginMinutes: number; paymentCutoff: PreorderPolicy['paymentCutoff'];
  maxUnpaidTotal: number; maxUnpaidPerMaker: number;
}

const MINUTE_MS = 60_000;

/** The policy in force in a market at an instant: the latest one that has started. Null means preorders are not offered there. */
export async function getPreorderPolicy(db: Queryable, marketId: string, now: Date): Promise<PreorderPolicy | null> {
  const { rows: [row] } = await db.query<PolicyRow>(
    `SELECT market_id AS "marketId", version, manual_response_minutes AS "responseMinutes", reply_close_margin_minutes AS "marginMinutes",
       payment_cutoff AS "paymentCutoff", max_unpaid_total AS "maxUnpaidTotal", max_unpaid_per_maker AS "maxUnpaidPerMaker"
     FROM preorder_policies WHERE market_id = $1 AND effective_at <= $2 ORDER BY version DESC LIMIT 1`,
    [marketId, now],
  );
  if (!row) return null;
  // Minutes become milliseconds here, not in SQL, where the product would be a 32-bit integer.
  return {
    marketId: row.marketId, version: `preorder-v${row.version}`, manualResponseMs: row.responseMinutes * MINUTE_MS,
    replyCloseMarginMs: row.marginMinutes * MINUTE_MS, paymentCutoff: row.paymentCutoff,
    maxUnpaidTotal: row.maxUnpaidTotal, maxUnpaidPerMaker: row.maxUnpaidPerMaker,
  };
}
