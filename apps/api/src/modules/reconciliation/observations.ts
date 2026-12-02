import type { Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import type { ProviderScope, ProviderTransaction } from '../payments/provider';

export interface Observation extends ProviderTransaction, ProviderScope {
  movementId: string;
  observationId: string;
  importSeq: string;
  revisionSeq: string;
  paymentAttemptId: string | null;
  refundAttemptId: string | null;
}

export interface ImportStamp {
  runId: string;
  seq: string;
  reportedAt: Date;
  appliedAt: Date;
}

const maxStoredMinor = 2_147_483_647;
const isScopedId = (id: string) => typeof id === 'string' && id.trim() === id && id.length > 0 && id.length <= 255 && !id.includes('\0');

export function validatedObservation(observed: ProviderTransaction): ProviderTransaction {
  const { transactionId, objectId, kind, amountMinor, feeMinor, netMinor, createdAt } = observed;
  const currency = typeof observed.currency === 'string' ? observed.currency.toUpperCase() : '';
  if (!isScopedId(transactionId) || !isScopedId(objectId) || !/^[A-Z]{3}$/.test(currency)
    || !(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())
    || !Number.isInteger(amountMinor) || Math.abs(amountMinor) > maxStoredMinor
    || !Number.isInteger(feeMinor) || feeMinor < 0 || feeMinor > maxStoredMinor
    || !Number.isSafeInteger(netMinor) || amountMinor !== feeMinor + netMinor
    || !((kind === 'charge' && amountMinor > 0) || (kind === 'refund' && amountMinor < 0))) {
    throw err.invalid('invalid_provider_balance_observation');
  }
  return { transactionId, objectId, kind, amountMinor, feeMinor, netMinor, currency, createdAt };
}

/** Reject the full batch before writing any evidence or moving money. */
export function validatedReport(transactions: ProviderTransaction[], range: { from: Date; to: Date }) {
  const observations = new Map<string, { data: ProviderTransaction; hash: string }>();
  for (const transaction of transactions) {
    const data = validatedObservation(transaction);
    if (data.createdAt < range.from || data.createdAt >= range.to) throw err.invalid('provider_balance_observation_outside_import');
    const identity = digest([data.currency, data.transactionId]);
    const hash = digest({ ...data, createdAt: data.createdAt.toISOString() });
    if (observations.has(identity) && observations.get(identity)?.hash !== hash) {
      throw err.invalid('conflicting_provider_balance_observations');
    }
    observations.set(identity, { data, hash });
  }
  return [...observations.values()];
}

/** Every import confirms its payload. Effective revisions change only for a newer, different payload. */
export async function importObservations(
  tx: Tx, scope: ProviderScope, stamp: ImportStamp, report: ReturnType<typeof validatedReport>,
) {
  let importedNew = 0;
  for (const { data, hash } of report) {
    const scopeArgs = [scope.provider, scope.account, scope.environment, data.currency, data.transactionId];
    await tx.query(
      `INSERT INTO provider_balance_movements (provider, provider_account, environment, currency, transaction_id)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, provider_account, environment, currency, transaction_id) DO NOTHING`, scopeArgs,
    );
    const { rows: [movement] } = await tx.query<{ id: string }>(
      `SELECT id FROM provider_balance_movements
       WHERE provider = $1 AND provider_account = $2 AND environment = $3 AND currency = $4 AND transaction_id = $5`, scopeArgs,
    );
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO provider_balance_observations (movement_id, object_id, kind, amount_minor,
         fee_minor, net_minor, provider_created_at, observation_digest, first_run_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (movement_id, observation_digest) DO NOTHING RETURNING id`,
      [movement.id, data.objectId, data.kind, data.amountMinor, data.feeMinor, data.netMinor, data.createdAt, hash, stamp.runId],
    );
    importedNew += inserted.rowCount ?? 0;
    const observation = inserted.rows[0] ?? (await tx.query<{ id: string }>(
      'SELECT id FROM provider_balance_observations WHERE movement_id = $1 AND observation_digest = $2', [movement.id, hash],
    )).rows[0];
    await tx.query(
      `INSERT INTO provider_observation_confirmations (movement_id, observation_id, import_id, reported_at, import_seq)
       VALUES ($1, $2, $3, $4, $5)`, [movement.id, observation.id, stamp.runId, stamp.reportedAt, stamp.seq],
    );
    const { rows: [current] } = await tx.query<{ revision: string }>(
      `UPDATE provider_balance_movements m
       SET latest_import_seq = fresh.import_seq,
         effective_import_seq = CASE WHEN EXISTS (
           SELECT 1 FROM provider_observation_confirmations old
           WHERE old.movement_id = m.id AND old.import_seq = m.latest_import_seq AND old.observation_id = fresh.observation_id
         ) THEN m.effective_import_seq ELSE fresh.import_seq END
       FROM provider_observation_confirmations fresh
       WHERE m.id = $1 AND fresh.movement_id = m.id AND fresh.import_seq = $2 AND (
         m.latest_import_seq IS NULL OR EXISTS (
           SELECT 1 FROM provider_observation_confirmations old WHERE old.movement_id = m.id AND old.import_seq = m.latest_import_seq
             AND (old.reported_at, old.import_seq, old.observation_id) < (fresh.reported_at, fresh.import_seq, fresh.observation_id)
         )
       ) RETURNING m.effective_import_seq::text AS revision`, [movement.id, stamp.seq],
    );
    if (current?.revision === stamp.seq) {
      await tx.query(
        `UPDATE reconciliation_exceptions SET status = 'resolved', explanation = 'Superseded by a newer provider report', resolved_at = $3
         WHERE movement_id = $1 AND revision_seq <> $2 AND status = 'open'`, [movement.id, stamp.seq, stamp.appliedAt],
      );
    }
  }
  return importedNew;
}

export const currentObservationSelect = `SELECT m.id AS "movementId", o.id AS "observationId", m.transaction_id AS "transactionId",
    m.provider, m.provider_account AS account, m.environment, m.currency, o.object_id AS "objectId", o.kind, o.amount_minor AS "amountMinor", o.fee_minor AS "feeMinor",
    o.net_minor AS "netMinor", o.provider_created_at AS "createdAt", c.import_seq::text AS "importSeq",
    m.effective_import_seq::text AS "revisionSeq", m.payment_attempt_id AS "paymentAttemptId", m.refund_attempt_id AS "refundAttemptId"
  FROM provider_balance_movements m JOIN provider_observation_confirmations c
    ON c.movement_id = m.id AND c.import_seq = m.latest_import_seq
  JOIN provider_balance_observations o ON o.movement_id = m.id AND o.id = c.observation_id`;
