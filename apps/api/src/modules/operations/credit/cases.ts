import type { Queryable } from '../../../db/pool';
import { safeMinor } from '../../ledger/journals';

/** CASE can be installed independently. Its current state is the latest
 * version, never the sum of historical decisions or an owed-remedy link. */
export async function caseContext(db: Queryable, orderId: string) {
  const { rows: [schema] } = await db.query(
    "SELECT to_regclass('support_cases') AS cases, to_regclass('support_case_events') AS events");
  if (!schema.cases && !schema.events) return { available: false, debitMinor: 0, unresolved: true };
  if (!schema.cases || !schema.events) throw new Error('Incomplete case schema');
  const { rows: [result] } = await db.query<{ debit: string; unresolved: boolean }>(
    `SELECT COALESCE(sum((e.state->'decision'->>'amountMinor')::bigint)
        FILTER (WHERE e.state->'decision'->>'outcome'='maker_debit'
          AND NOT COALESCE((e.state->'decision'->>'reversed')::boolean,false)),0)::text AS debit,
       COALESCE(bool_or(e.state->>'status' IS DISTINCT FROM 'closed'),false) AS unresolved
     FROM support_cases c LEFT JOIN LATERAL (
       SELECT state FROM support_case_events WHERE case_id=c.id ORDER BY version DESC LIMIT 1
     ) e ON true WHERE c.seller_order_id=$1`, [orderId]);
  return { available: true, debitMinor: safeMinor(result.debit), unresolved: result.unresolved };
}
