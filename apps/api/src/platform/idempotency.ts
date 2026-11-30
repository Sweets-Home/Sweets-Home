import { createHash } from 'node:crypto';
import type { Tx } from '../db/pool';
import { err } from './errors';

export interface CommandResult { statusCode: number; body: unknown }

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).filter((k) => obj[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

export function digest(body: unknown): string {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

/**
 * Runs handler once per (actor, verb, key). A DomainError thrown by the handler rolls the
 * transaction back and records nothing, so the client may retry the same key.
 */
export async function runIdempotent(
  tx: Tx,
  cmd: { actorId: string; verb: string; key: string; body: unknown; now: Date },
  handler: () => Promise<CommandResult>,
): Promise<CommandResult & { replayed: boolean }> {
  const bodyDigest = digest(cmd.body);
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${cmd.actorId}:${cmd.verb}:${cmd.key}`]);
  const prior = await tx.query<{ body_digest: string; status_code: number; response: unknown }>(
    'SELECT body_digest, status_code, response FROM commands WHERE actor_id = $1 AND verb = $2 AND idempotency_key = $3',
    [cmd.actorId, cmd.verb, cmd.key],
  );
  if (prior.rowCount) {
    if (prior.rows[0].body_digest !== bodyDigest) throw err.conflict('idempotency_key_reused');
    return { statusCode: prior.rows[0].status_code, body: prior.rows[0].response, replayed: true };
  }
  const result = await handler();
  await tx.query(
    `INSERT INTO commands (actor_id, verb, idempotency_key, body_digest, status_code, response, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [cmd.actorId, cmd.verb, cmd.key, bodyDigest, result.statusCode, JSON.stringify(result.body ?? null), cmd.now],
  );
  return { ...result, replayed: false };
}
