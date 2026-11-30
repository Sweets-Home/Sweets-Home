import type { StaffRole } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { err } from '../../platform/errors';

export interface Grant { id: string; role: StaffRole; marketId: string | null; expiresAt: Date | null }
export interface Actor { personId: string; grants: Grant[] }

const grantColumns = 'id, role, market_id AS "marketId", expires_at AS "expiresAt"';

export async function loadActor(db: Queryable, personId: string, now: Date): Promise<Actor> {
  const person = await db.query('SELECT 1 FROM persons WHERE id = $1', [personId]);
  if (!person.rowCount) throw err.unauthenticated();
  const { rows } = await db.query<Grant>(
    `SELECT ${grantColumns} FROM role_grants
     WHERE person_id = $1 AND revoked_at IS NULL AND granted_at <= $2
       AND (expires_at IS NULL OR $2 < expires_at)
     ORDER BY role, id`,
    [personId, now],
  );
  return { personId, grants: rows };
}

/** Privileged commands hold the current grant rows until commit, and sample time after waiting for locks. */
export async function lockActorAuthority(tx: Tx, personId: string, serverNow: () => Date) {
  const { rows } = await tx.query<Grant & { grantedAt: Date }>(
    `SELECT ${grantColumns}, granted_at AS "grantedAt" FROM role_grants
     WHERE person_id = $1 AND revoked_at IS NULL ORDER BY id FOR SHARE`,
    [personId],
  );
  const now = serverNow();
  const grants = rows.filter((grant) => grant.grantedAt <= now && (!grant.expiresAt || now < grant.expiresAt));
  return { actor: { personId, grants }, now };
}

/** A platform grant (marketId null) covers every market. A market grant covers only that market. */
export function hasRole(actor: Actor, role: StaffRole, marketId: string | null): boolean {
  return actor.grants.some((g) => g.role === role && (g.marketId === null || g.marketId === marketId));
}

export function requireAnyRole(actor: Actor, roles: readonly StaffRole[], marketId: string | null): StaffRole {
  const role = roles.find((r) => hasRole(actor, r, marketId));
  if (!role) throw err.forbidden('missing_grant', { required: roles });
  return role;
}
