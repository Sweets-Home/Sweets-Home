import { localDayRange } from '@sah/domain';
import { withTx, type Queryable, type Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import type { AppDeps } from '../../worker-deps';
import { hasRole, loadActor, lockActorAuthority, requireAnyRole, type Actor } from '../identity/actor';
import { ACCOUNTS, postJournal, safeMinor } from '../ledger/journals';
import { chargeMakerProcessorCost } from '../ledger/postings';
import { getMarket } from '../markets/markets';
import { lockOrder } from '../orders/repo';
import { getAttempt } from '../payments/attempts';
import { effectiveProcessingFee, hasFulfillmentCapture, recordActualFee } from '../payments/fees';
import type { ProviderScope } from '../payments/provider';
import { currentObservationSelect, importObservations, validatedReport, type Observation } from './observations';

type ExceptionStatus = 'open' | 'explained' | 'resolved';
type MatchOutcome = 'matched' | 'missing_internal' | 'currency_mismatch' | 'amount_mismatch' | 'net_mismatch' | 'movement_identity_conflict';
type ExceptionKind = Exclude<MatchOutcome, 'matched'> | 'missing_provider';
type Range = { from: Date; to: Date };

interface InternalMovement {
  kind: 'charge' | 'refund';
  objectId: string;
  paymentAttemptId: string | null;
  refundAttemptId: string | null;
  orderId: string;
  marketId: string;
  currency: string;
  amountMinor: number;
  recordedAt: Date;
}
interface RunContext {
  id: string;
  now: Date;
  actor: Actor;
  marketId: string;
  currency: string;
  scope: ProviderScope;
}

const importOverlapMs = 2 * 60 * 60 * 1000;

// Finance imports, matching and manual corrections serialize before taking any order or attempt lock.
export async function lockReconciliation(tx: Tx) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext('sah:reconciliation'))");
}

const scopeArgs = (scope: ProviderScope) => [scope.provider, scope.account, scope.environment];
const scopePredicate = 'm.provider = $1 AND m.provider_account = $2 AND m.environment = $3';
const internalMovementSelect = `SELECT 'charge' AS kind, a.provider_object_id AS "objectId", a.id AS "paymentAttemptId",
    NULL::uuid AS "refundAttemptId", o.id AS "orderId", o.market_id AS "marketId", a.currency, a.amount_minor AS "amountMinor",
    a.resolved_at AS "recordedAt"
  FROM payment_attempts a JOIN seller_orders o ON o.id = a.seller_order_id
  WHERE a.status = 'succeeded' AND a.provider_object_id IS NOT NULL AND a.provider = $1 AND a.provider_account = $2 AND a.environment = $3
  UNION ALL
  SELECT 'refund', r.provider_object_id, NULL::uuid, r.id, o.id, o.market_id, rr.currency, rr.credit_minor-rr.amount_minor, r.settled_at
  FROM refunds r JOIN refund_reservations rr ON rr.id = r.reservation_id JOIN seller_orders o ON o.id = rr.seller_order_id
  WHERE r.status = 'settled' AND r.provider_object_id IS NOT NULL AND r.provider = $1 AND r.provider_account = $2 AND r.environment = $3`;

export async function listExceptions(db: Queryable, actor: Actor, input: {
  marketId: string | null; status: ExceptionStatus; includeUnattributed: boolean; scope?: ProviderScope;
}) {
  if (input.marketId) requireAnyRole(actor, ['FIN', 'OWN'], input.marketId);
  if (input.includeUnattributed) requireAnyRole(actor, ['FIN'], null);
  return (await db.query(
    `SELECT e.id, e.kind, e.market_id AS "marketId", e.provider, e.provider_account AS account, e.environment,
            m.transaction_id AS "transactionId", e.provider_object_id AS "providerObjectId", e.seller_order_id AS "sellerOrderId",
            e.currency, e.expected_minor AS "expectedMinor", e.actual_minor AS "actualMinor", e.owner_id AS "ownerId",
            e.owner_role AS "ownerRole", e.status, e.explanation, e.opened_at AS "openedAt"
     FROM reconciliation_exceptions e LEFT JOIN provider_balance_movements m ON m.id = e.movement_id
     WHERE e.status = $1 AND (e.market_id = $2 OR ($3 AND e.market_id IS NULL))
       AND ($4::text IS NULL OR (e.provider = $4 AND e.provider_account = $5 AND e.environment = $6))
     ORDER BY e.opened_at, e.id`,
    [input.status, input.marketId, input.includeUnattributed, ...(input.scope ? scopeArgs(input.scope) : [null, null, null])],
  )).rows;
}

async function openException(
  tx: Tx, run: RunContext, kind: ExceptionKind, internal: InternalMovement | null, observation: Observation | null,
  expected: number | null, actual: number | null,
) {
  const movement = observation ?? internal;
  if (!movement) throw new Error('missing reconciliation evidence');
  const key = digest({
    kind, scope: run.scope, currency: movement.currency, movementKind: movement.kind, objectId: movement.objectId,
    transactionId: observation?.transactionId, revision: observation?.revisionSeq, orderId: internal?.orderId,
    expected, actual,
  });
  await tx.query(
    `INSERT INTO reconciliation_exceptions (exception_key, first_run_id, last_seen_run_id, kind, market_id,
       provider, provider_account, environment, currency, provider_object_id, movement_kind, movement_id, revision_seq,
       seller_order_id, payment_attempt_id, refund_attempt_id, expected_minor, actual_minor, owner_id, opened_at)
     VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
     ON CONFLICT (exception_key) DO UPDATE SET last_seen_run_id = EXCLUDED.last_seen_run_id`,
    [key, run.id, kind, internal?.marketId ?? null, ...scopeArgs(run.scope), movement.currency, movement.objectId, movement.kind,
      observation?.movementId ?? null, observation?.revisionSeq ?? null, internal?.orderId ?? null,
      internal?.paymentAttemptId ?? null, internal?.refundAttemptId ?? null, expected, actual, run.actor.personId, run.now],
  );
}

async function recordMatch(
  tx: Tx, run: RunContext, observation: Observation, internal: InternalMovement | null, outcome: MatchOutcome,
) {
  await tx.query(
    `INSERT INTO reconciliation_matches (run_id, movement_id, observation_id, import_seq, seller_order_id, outcome, matched_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [run.id, observation.movementId, observation.observationId, observation.importSeq, internal?.orderId ?? null, outcome, run.now],
  );
  return outcome === 'matched';
}

/** Pin each verified provider balance ID to one capture or refund attempt. */
async function linkMovement(tx: Tx, observation: Observation, internal: InternalMovement) {
  if (observation.paymentAttemptId || observation.refundAttemptId) {
    return observation.paymentAttemptId === internal.paymentAttemptId && observation.refundAttemptId === internal.refundAttemptId;
  }
  // The run has imported the whole report under the reconciliation lock. Check all current
  // observations in this scope, including reports outside the run's local-day window.
  const result = await tx.query(
    `UPDATE provider_balance_movements m SET payment_attempt_id = $2, refund_attempt_id = $3
     WHERE m.id = $1 AND m.payment_attempt_id IS NULL AND m.refund_attempt_id IS NULL AND NOT EXISTS (
       SELECT 1 FROM provider_balance_movements other WHERE other.payment_attempt_id = $2 OR other.refund_attempt_id = $3
     ) AND NOT EXISTS (
       SELECT 1 FROM provider_balance_movements candidate
       JOIN provider_observation_confirmations c ON c.movement_id = candidate.id AND c.import_seq = candidate.latest_import_seq
       JOIN provider_balance_observations o ON o.movement_id = candidate.id AND o.id = c.observation_id
       WHERE candidate.id <> m.id AND candidate.provider = m.provider AND candidate.provider_account = m.provider_account
         AND candidate.environment = m.environment AND candidate.currency = m.currency
         AND o.kind = $4 AND o.object_id = $5 AND o.amount_minor = $6
     )`, [observation.movementId, internal.paymentAttemptId, internal.refundAttemptId, internal.kind, internal.objectId, internal.amountMinor],
  );
  return result.rowCount === 1;
}

async function compareMovement(tx: Tx, run: RunContext, observation: Observation, internal: InternalMovement) {
  // Linking and the run evidence take FK locks. Take the order lock before those locks, as the payment workers do.
  const order = await lockOrder(tx, internal.orderId);
  async function mismatch(kind: Exclude<MatchOutcome, 'matched'>, expected: number | null, actual: number) {
    await openException(tx, run, kind, internal, observation, expected, actual);
    return recordMatch(tx, run, observation, internal, kind);
  }

  if (internal.currency !== observation.currency || internal.currency !== run.currency || order.currency !== internal.currency) {
    return mismatch('currency_mismatch', null, observation.amountMinor);
  }
  if (internal.amountMinor !== observation.amountMinor) return mismatch('amount_mismatch', internal.amountMinor, observation.amountMinor);
  if (!await linkMovement(tx, observation, internal)) return mismatch('movement_identity_conflict', null, observation.amountMinor);
  await tx.query(
    `UPDATE reconciliation_exceptions SET status = 'resolved', resolved_at = $2,
       explanation = CASE WHEN kind = 'missing_internal' THEN 'Attributed to an internal movement'
         ELSE 'Identified one matching balance transaction' END
     WHERE movement_id = $1 AND status = 'open' AND (
       (kind = 'missing_internal' AND $3)
       OR (kind = 'movement_identity_conflict' AND market_id = $4 AND seller_order_id = $5 AND revision_seq = $6)
     )`, [observation.movementId, run.now, hasRole(run.actor, 'FIN', null), run.marketId, internal.orderId, observation.revisionSeq],
  );

  let expectedNet = internal.amountMinor;
  if (internal.paymentAttemptId) {
    const attempt = await getAttempt(tx, internal.paymentAttemptId, true);
    let fee = await effectiveProcessingFee(tx, attempt);
    if (fee === null) {
      fee = observation.feeMinor;
      await recordActualFee(tx, { order, attemptId: attempt.id, feeMinor: fee, now: run.now });
    }
    expectedNet -= fee;
  }
  if (expectedNet !== observation.netMinor) return mismatch('net_mismatch', expectedNet, observation.netMinor);

  await tx.query(
    `UPDATE reconciliation_exceptions SET status = 'resolved', explanation = 'Matched by a later provider import', resolved_at = $4
     WHERE kind = 'missing_provider' AND status = 'open' AND market_id = $1 AND seller_order_id = $2 AND currency = $3
       AND provider = $5 AND provider_account = $6 AND environment = $7 AND movement_kind = $8 AND provider_object_id = $9
       AND payment_attempt_id IS NOT DISTINCT FROM $10 AND refund_attempt_id IS NOT DISTINCT FROM $11`,
    [run.marketId, internal.orderId, internal.currency, run.now, ...scopeArgs(run.scope), internal.kind, internal.objectId,
      internal.paymentAttemptId, internal.refundAttemptId],
  );
  return recordMatch(tx, run, observation, internal, 'matched');
}

async function matchObservations(tx: Tx, run: RunContext, range: Range, reviewedFrom: Date, platformFin: boolean) {
  const { rows: observations } = await tx.query<Observation>(
    `${currentObservationSelect} WHERE ${scopePredicate} AND o.provider_created_at >= $4 AND o.provider_created_at < $5
     ORDER BY o.provider_created_at, m.currency, m.transaction_id`,
    [...scopeArgs(run.scope), reviewedFrom, range.to],
  );
  let matched = 0;
  for (const observed of observations) {
    const { rows: [internal] } = await tx.query<InternalMovement>(
      `SELECT * FROM (${internalMovementSelect}) internal WHERE kind = $4 AND "objectId" = $5`,
      [...scopeArgs(run.scope), observed.kind, observed.objectId],
    );
    if (!internal) {
      if (platformFin) {
        await openException(tx, run, 'missing_internal', null, observed, null, observed.amountMinor);
        await recordMatch(tx, run, observed, null, 'missing_internal');
      }
      continue;
    }
    if (internal.marketId === run.marketId && observed.createdAt >= range.from && await compareMovement(tx, run, observed, internal)) {
      matched += 1;
    }
  }
  return matched;
}

async function findMissingProvider(tx: Tx, run: RunContext, range: Range) {
  const { rows: missing } = await tx.query<InternalMovement>(
    `WITH internal AS (${internalMovementSelect})
     SELECT * FROM internal i WHERE i."marketId" = $4 AND i."recordedAt" >= $5 AND i."recordedAt" < $6
      AND NOT EXISTS (
        SELECT 1 FROM provider_balance_movements m JOIN provider_observation_confirmations c
          ON c.movement_id = m.id AND c.import_seq = m.latest_import_seq
        JOIN provider_balance_observations o ON o.movement_id = m.id AND o.id = c.observation_id
        WHERE ${scopePredicate} AND m.currency = i.currency AND o.kind = i.kind AND o.object_id = i."objectId"
          AND o.amount_minor = i."amountMinor"
          AND (m.payment_attempt_id IS NULL OR m.payment_attempt_id = i."paymentAttemptId")
          AND (m.refund_attempt_id IS NULL OR m.refund_attempt_id = i."refundAttemptId")
      ) AND NOT EXISTS (
        SELECT 1 FROM reconciliation_exceptions e
        WHERE e.last_seen_run_id = $7 AND e.kind IN ('currency_mismatch', 'amount_mismatch', 'movement_identity_conflict')
          AND e.payment_attempt_id IS NOT DISTINCT FROM i."paymentAttemptId"
          AND e.refund_attempt_id IS NOT DISTINCT FROM i."refundAttemptId"
      )`, [...scopeArgs(run.scope), run.marketId, range.from, range.to, run.id],
  );
  for (const movement of missing) {
    await lockOrder(tx, movement.orderId);
    await openException(tx, run, 'missing_provider', movement, null, movement.amountMinor, null);
  }
}

async function ledgerBalances(tx: Tx, market: { id: string; currency: string }, range: Range) {
  type LedgerRow = { account: string; currency: string; openingMinor: string; movementsMinor: string; closingMinor: string };
  const { rows } = await tx.query<LedgerRow>(
    `SELECT p.account, j.currency,
       COALESCE(sum(p.amount_minor) FILTER (WHERE j.posted_at < $1), 0)::text AS "openingMinor",
       COALESCE(sum(p.amount_minor) FILTER (WHERE j.posted_at >= $1), 0)::text AS "movementsMinor",
       COALESCE(sum(p.amount_minor), 0)::text AS "closingMinor"
     FROM postings p JOIN journals j ON j.id = p.journal_id JOIN seller_orders o ON o.id = j.seller_order_id
     WHERE j.posted_at < $2 AND p.account = ANY($3::text[]) AND o.market_id = $4 AND j.currency = $5
     GROUP BY p.account, j.currency ORDER BY p.account, j.currency`,
    [range.from, range.to, [ACCOUNTS.processorClearing, ACCOUNTS.processingExpense, ACCOUNTS.refundObligation], market.id, market.currency],
  );
  return rows.map(({ openingMinor, movementsMinor, closingMinor, ...row }) => ({
    ...row, openingMinor: safeMinor(openingMinor), movementsMinor: safeMinor(movementsMinor), closingMinor: safeMinor(closingMinor),
  }));
}

export async function runReconciliation(deps: AppDeps, personId: string, input: { marketId: string; localDate: string }) {
  const startedAt = deps.clock.now();
  const actor = await loadActor(deps.pool, personId, startedAt);
  requireAnyRole(actor, ['FIN'], input.marketId);
  const market = await getMarket(deps.pool, input.marketId);
  let range: Range;
  try {
    range = localDayRange(input.localDate, market.timezone);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw err.invalid('invalid_market_local_date');
  }
  const scope = { provider: deps.payments.name, account: deps.payments.account, environment: deps.payments.environment };
  const importRange = { from: new Date(range.from.getTime() - importOverlapMs), to: new Date(range.to.getTime() + importOverlapMs) };
  const mayImport = hasRole(actor, 'FIN', null);
  // Stamp the report before the adapter read. The request does not hold a database transaction while waiting for it.
  const stamp = mayImport
    ? (await deps.pool.query<{ seq: string }>("SELECT nextval('reconciliation_import_seq')::text AS seq")).rows[0].seq : null;
  const reportedAt = deps.clock.now();
  let report: { observations: ReturnType<typeof validatedReport> } | { error: unknown } = { observations: [] };
  if (stamp) {
    try {
      report = { observations: validatedReport(await deps.payments.listTransactions(importRange), importRange) };
    } catch (error) {
      report = { error };
    }
  }
  return withTx(deps.pool, async (tx) => {
    await lockReconciliation(tx);
    const { actor: currentActor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
    requireAnyRole(currentActor, ['FIN'], market.id);
    if (stamp) requireAnyRole(currentActor, ['FIN'], null);
    // An adapter failure or malformed report is also an outcome of the privileged import.
    if ('error' in report) throw report.error;
    const platformFin = hasRole(currentActor, 'FIN', null);
    const { rows: [{ id }] } = await tx.query<{ id: string }>(
      `INSERT INTO reconciliation_runs (import_seq, provider, provider_account, environment, market_id, local_date,
         time_zone, range_from, range_to, imported_from, imported_to, started_by, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
      [stamp, ...scopeArgs(scope), market.id, input.localDate, market.timezone, range.from, range.to, stamp ? importRange.from : null,
        stamp ? importRange.to : null, personId, startedAt],
    );
    const context = { id, actor: currentActor, now, marketId: market.id, currency: market.currency, scope };
    const importedNew = stamp
      ? await importObservations(tx, scope, { runId: id, seq: stamp, reportedAt, appliedAt: now }, report.observations) : 0;
    const matched = await matchObservations(tx, context, range, stamp ? importRange.from : range.from, platformFin);
    await findMissingProvider(tx, context, range);
    const ledger = await ledgerBalances(tx, market, range);
    const openExceptions = await listExceptions(tx, currentActor, { marketId: market.id, status: 'open', includeUnattributed: platformFin, scope });
    await tx.query(`UPDATE reconciliation_runs SET finished_at = $2, matched_count = $3, exception_count = $4, imported_new = $5 WHERE id = $1`,
      [id, deps.clock.now(), matched, openExceptions.length, importedNew]);
    // Grant locks prevent revocation during the transaction. The grant can still expire during the final write.
    const { actor: finalActor } = await lockActorAuthority(tx, personId, () => deps.clock.now());
    requireAnyRole(finalActor, ['FIN'], market.id);
    if (platformFin) requireAnyRole(finalActor, ['FIN'], null);
    return {
      runId: id, marketId: market.id, localDate: input.localDate, timeZone: market.timezone, rangeFrom: range.from, rangeTo: range.to,
      imported: stamp !== null, importedFrom: stamp ? importRange.from : null, importedTo: stamp ? importRange.to : null,
      importedNew, matched, openExceptions, ledger,
    };
  });
}

export async function exceptionMarket(tx: Tx, exceptionId: string) {
  const { rows: [exception] } = await tx.query<{ marketId: string | null }>(
    'SELECT market_id AS "marketId" FROM reconciliation_exceptions WHERE id = $1', [exceptionId],
  );
  if (!exception) throw err.notFound('exception_not_found');
  return exception.marketId;
}

export async function explainException(tx: Tx, actor: Actor, input: {
  exceptionId: string; explanation: string; feeCorrectionMinor?: number; now: Date;
}) {
  const { rows: [e] } = await tx.query<{
    id: string; marketId: string | null; orderId: string | null; attemptId: string | null; movementId: string | null;
    revision: string | null; kind: ExceptionKind; status: ExceptionStatus;
  }>(
    `SELECT id, market_id AS "marketId", seller_order_id AS "orderId", payment_attempt_id AS "attemptId",
       movement_id AS "movementId", revision_seq::text AS revision, kind, status
     FROM reconciliation_exceptions WHERE id = $1 FOR UPDATE`, [input.exceptionId],
  );
  if (!e) throw err.notFound('exception_not_found');
  requireAnyRole(actor, ['FIN'], e.marketId);
  if (e.status !== 'open') throw err.conflict(e.status === 'explained' ? 'already_explained' : 'reconciliation_exception_resolved');

  const delta = input.feeCorrectionMinor ?? 0;
  let journalId: string | null = null;
  if (delta) {
    if (e.kind === 'currency_mismatch') throw err.invalid('no_fee_correction_across_currencies');
    if (e.kind !== 'net_mismatch' || !e.orderId || !e.attemptId || !e.movementId || !e.revision) {
      throw err.invalid('fee_correction_requires_verified_charge');
    }
    const { rows: [observed] } = await tx.query<Observation>(
      `${currentObservationSelect} WHERE m.id = $1 AND m.effective_import_seq = $2 AND m.payment_attempt_id = $3`,
      [e.movementId, e.revision, e.attemptId],
    );
    if (!observed) throw err.conflict('stale_provider_observation');
    const order = await lockOrder(tx, e.orderId);
    const attempt = await getAttempt(tx, e.attemptId, true);
    if (observed.kind !== 'charge' || attempt.status !== 'succeeded' || attempt.sellerOrderId !== order.id
      || observed.provider !== attempt.provider || observed.account !== attempt.account || observed.environment !== attempt.environment
      || observed.objectId !== attempt.providerObjectId || observed.currency !== attempt.currency || observed.amountMinor !== attempt.amountMinor) {
      throw err.conflict('stale_provider_observation');
    }
    const current = await effectiveProcessingFee(tx, attempt);
    if (current === null || delta !== observed.feeMinor - current) throw err.invalid('fee_correction_amount_mismatch');
    const observationKey = `${e.movementId}:${e.revision}`;
    ({ journalId } = await postJournal(tx, {
      economicEventKey: `recon-fee-correction:${observationKey}`, kind: 'reconciliation_correction', sellerOrderId: order.id,
      currency: order.currency, memo: input.explanation, providerRef: observed.transactionId, now: input.now,
      postings: [{ account: ACCOUNTS.processingExpense, amountMinor: delta }, { account: ACCOUNTS.processorClearing, amountMinor: -delta }],
    }));
    if (order.status === 'canceled' && order.cancelReason === 'maker_canceled' && await hasFulfillmentCapture(tx, order.id, attempt.id)) {
      await chargeMakerProcessorCost(tx, { order, feeMinor: observed.feeMinor, now: input.now, observationKey });
    }
  }
  await tx.query(
    `UPDATE reconciliation_exceptions SET status = 'explained', explanation = $2, correction_journal_id = $3,
       resolved_at = $4, resolved_by = $5 WHERE id = $1`, [e.id, input.explanation, journalId, input.now, actor.personId],
  );
  await recordAudit(tx, {
    actorId: actor.personId, action: 'reconciliation.explained', subjectType: 'reconciliation_exception',
    subjectId: e.id, marketId: e.marketId, reason: input.explanation, after: { feeCorrectionMinor: delta }, at: input.now,
  });
  return { id: e.id, status: 'explained', correctionJournalId: journalId };
}
