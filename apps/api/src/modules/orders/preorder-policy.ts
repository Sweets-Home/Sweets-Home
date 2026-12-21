import type { Queryable } from '../../db/pool';

/** P03-03: preorder policy is configured per market and versioned. No code path supplies a default. */
export interface PreorderPolicy {
  marketId: string;
  version: string;
  /** How long a maker has to answer, in elapsed time from when the request reaches them. */
  manualResponseMs: number;
  /** The one rule that exists: payment must be complete before the order's latest preparation start. */
  paymentCutoff: 'latest_preparation_start';
  maxUnpaidTotal: number;
  maxUnpaidPerMaker: number;
}

/** The policy in force in a market at an instant: the latest one that has started. Null means preorders are not offered there. */
export async function getPreorderPolicy(db: Queryable, marketId: string, now: Date): Promise<PreorderPolicy | null> {
  const { rows } = await db.query<PreorderPolicy>(
    `SELECT market_id AS "marketId", version, manual_response_minutes * 60000 AS "manualResponseMs",
       payment_cutoff AS "paymentCutoff", max_unpaid_total AS "maxUnpaidTotal", max_unpaid_per_maker AS "maxUnpaidPerMaker"
     FROM preorder_policies WHERE market_id = $1 AND effective_at <= $2 ORDER BY effective_at DESC, created_at DESC, version DESC LIMIT 1`,
    [marketId, now],
  );
  return rows[0] ?? null;
}

/**
 * SANDBOX AND TEST FIXTURE ONLY. These values mirror Ahmed Salah's decisions of 2026-12-21 (two elapsed hours to reply, payment
 * cutoff at the latest preparation start, at most 3 unpaid preorders per customer and 1 per maker), which Abdulrahman Ibrahim has
 * not confirmed. The two elapsed hours replace decision 2 ("2 receiving-hours"). Nothing but a sandbox seed or a test calls this;
 * production configures its own rows.
 */
export const SANDBOX_PREORDER_POLICY = {
  version: 'sandbox-fixture-preorder-v1',
  manualResponseMinutes: 120,
  paymentCutoff: 'latest_preparation_start',
  maxUnpaidTotal: 3,
  maxUnpaidPerMaker: 1,
  basis: 'SANDBOX FIXTURE mirroring Ahmed Salah decisions of 2026-12-21 (2 elapsed hours to reply, A, B), awaiting confirmation by Abdulrahman Ibrahim',
} as const;

export async function installSandboxPreorderPolicy(db: Queryable, marketId: string, overrides: Partial<{
  version: string; effectiveAt: Date; manualResponseMinutes: number; maxUnpaidTotal: number; maxUnpaidPerMaker: number;
}> = {}): Promise<void> {
  const policy = { ...SANDBOX_PREORDER_POLICY, ...overrides };
  const effectiveAt = overrides.effectiveAt ?? new Date('2000-01-01T00:00:00Z');
  await db.query(
    `INSERT INTO preorder_policies (market_id, version, effective_at, manual_response_minutes, payment_cutoff, max_unpaid_total,
       max_unpaid_per_maker, basis, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $3)`,
    [marketId, policy.version, effectiveAt, policy.manualResponseMinutes, policy.paymentCutoff, policy.maxUnpaidTotal,
      policy.maxUnpaidPerMaker, policy.basis],
  );
}
