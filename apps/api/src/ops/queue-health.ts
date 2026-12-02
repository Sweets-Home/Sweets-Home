import type { Queryable } from '../db/pool';

export async function queueHealth(db: Queryable, now: Date) {
  const { rows: [row] } = await db.query<{
    oldestReadyJob: Date | null;
    deadJobs: number;
    unresolvedPayments: number;
    oldestUnresolvedPayment: Date | null;
  }>(`
    WITH queue AS (
      SELECT min(due_at) FILTER (WHERE status = 'ready' AND due_at <= $1) AS "oldestReadyJob",
             count(*) FILTER (WHERE status = 'dead') AS "deadJobs"
      FROM jobs
    ), payments AS (
      SELECT count(*) AS "unresolvedPayments", min(updated_at) AS "oldestUnresolvedPayment"
      FROM payment_attempts WHERE status IN ('unknown', 'processing')
    )
    SELECT * FROM queue CROSS JOIN payments
  `, [now]);
  const age = (time: Date | null) => time === null ? 0 : Math.max(0, Math.round((+now - +time) / 1000));
  return {
    oldestReadyJobAgeSeconds: age(row.oldestReadyJob),
    deadJobs: row.deadJobs,
    unresolvedPayments: row.unresolvedPayments,
    oldestUnresolvedPaymentAgeSeconds: age(row.oldestUnresolvedPayment),
  };
}
