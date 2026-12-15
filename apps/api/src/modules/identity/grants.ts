import type { StaffRole } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { recordAudit } from '../../platform/audit';
import type { Clock } from '../../platform/clock';
import { err } from '../../platform/errors';
import { lockActorAuthority, requireAnyRole, type Actor } from './actor';

interface GrantTime { now: Date; clock?: Clock }
const GRANT_MANAGERS = ['ADM', 'OWN'] as const;

function requireGrantAuthority(actor: Actor, role: StaffRole, marketId: string | null): void {
  requireAnyRole(actor, GRANT_MANAGERS, marketId);
  if (role === 'OWN') throw err.forbidden('owner_grant_requires_approval');
  if (role === 'FIN') throw err.forbidden('finance_grant_requires_approval');
  if (role === 'ADM') requireAnyRole(actor, ['OWN'], null);
}

/** Serialize grant mutations so reciprocal revocations cannot acquire each other's grant locks. */
export async function lockGrantAdministration(tx: Tx): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('role-grants:administration', 0))");
}

export async function grantRole(tx: Tx, grantor: Actor, input: GrantTime & {
  personId: string; role: StaffRole; marketId: string | null; expiresAt: Date | null;
}): Promise<string> {
  requireGrantAuthority(grantor, input.role, input.marketId);
  if (input.personId.toLowerCase() === grantor.personId.toLowerCase()) throw err.forbidden('self_grant_forbidden');
  await lockGrantAdministration(tx);
  const person = await tx.query('SELECT 1 FROM persons WHERE id = $1 FOR KEY SHARE', [input.personId]);
  if (!person.rowCount) throw err.notFound('person_not_found');
  if (input.marketId) {
    const market = await tx.query('SELECT 1 FROM markets WHERE id = $1 FOR KEY SHARE', [input.marketId]);
    if (!market.rowCount) throw err.notFound('market_not_found');
  }
  const { actor, now } = await lockActorAuthority(tx, grantor.personId, () => input.clock?.now() ?? input.now);
  requireGrantAuthority(actor, input.role, input.marketId);
  if (input.expiresAt && !(now < input.expiresAt)) throw err.invalid('invalid_grant_expiry');

  const { rows: [grant] } = await tx.query<{ id: string }>(
    `INSERT INTO role_grants (person_id, role, market_id, granted_by, granted_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [input.personId, input.role, input.marketId, grantor.personId, now, input.expiresAt],
  );
  await recordAudit(tx, {
    actorId: grantor.personId, action: 'grant.created', subjectType: 'person', subjectId: input.personId,
    marketId: input.marketId, after: { grantId: grant.id, role: input.role, marketId: input.marketId, expiresAt: input.expiresAt },
    at: now,
  });
  return grant.id;
}

export async function revokeGrant(tx: Tx, revoker: Actor, input: GrantTime & {
  grantId: string; reason: string;
}): Promise<void> {
  if (!revoker.grants.some(({ role }) => role === 'ADM' || role === 'OWN')) {
    throw err.forbidden('missing_grant', { required: GRANT_MANAGERS });
  }
  // Determine the target scope under the lock before authorizing the action.
  await lockGrantAdministration(tx);
  const { rows: [grant] } = await tx.query<{
    personId: string; marketId: string | null; role: StaffRole; revokedAt: Date | null;
  }>(
    `SELECT person_id AS "personId", market_id AS "marketId", role, revoked_at AS "revokedAt"
     FROM role_grants WHERE id = $1 FOR UPDATE`,
    [input.grantId],
  );
  if (!grant) throw err.notFound('grant_not_found');
  const { actor, now } = await lockActorAuthority(tx, revoker.personId, () => input.clock?.now() ?? input.now);
  requireGrantAuthority(actor, grant.role, grant.marketId);
  if (grant.revokedAt) return;
  await tx.query(
    'UPDATE role_grants SET revoked_at = $2, revoked_by = $3, revoke_reason = $4 WHERE id = $1',
    [input.grantId, now, revoker.personId, input.reason],
  );
  await recordAudit(tx, {
    actorId: revoker.personId, action: 'grant.revoked', subjectType: 'person', subjectId: grant.personId,
    marketId: grant.marketId, before: { grantId: input.grantId, role: grant.role }, reason: input.reason, at: now,
  });
}
