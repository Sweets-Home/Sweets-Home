import type { StaffRole } from '@sah/domain';
import type { Tx } from '../../db/pool';
import { err } from '../../platform/errors';
import type { Actor } from '../identity/actor';

interface Signature {
  personId: string;
  role: StaffRole;
  slot: number;
  decision: 'approve' | 'reject';
  grantId: string;
  grantMarketId: string | null;
  grantExpiresAt: Date | null;
  decidedAt: Date;
}
interface SigningGrant {
  id: string;
  personId: string;
  role: StaffRole;
  marketId: string | null;
  grantedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
}

export async function signaturesAt(tx: Tx, requestId: string, revision: number) {
  const { rows } = await tx.query<Signature>(
    `SELECT person_id AS "personId", role, slot_index AS slot, decision, grant_id AS "grantId",
       grant_market_id AS "grantMarketId", grant_expires_at AS "grantExpiresAt", decided_at AS "decidedAt"
     FROM approval_decisions WHERE request_id = $1 AND revision = $2`, [requestId, revision],
  );
  return rows;
}

export function selectSigningGrant(actor: Actor, roles: StaffRole[], marketId: string) {
  for (const role of roles) {
    const grant = actor.grants.find((entry) => entry.role === role && (entry.marketId === null || entry.marketId === marketId));
    if (grant) return grant;
  }
  throw err.forbidden('no_eligible_approval_slot');
}

/** Lock original grants in one stable order. A different grant with the same person and role cannot replace a signature. */
export async function lockSigningGrants(tx: Tx, signatures: Signature[]) {
  if (signatures.length === 0) return new Map<string, SigningGrant>();
  const { rows } = await tx.query<SigningGrant>(
    `SELECT id, person_id AS "personId", role, market_id AS "marketId", granted_at AS "grantedAt",
       expires_at AS "expiresAt", revoked_at AS "revokedAt"
     FROM role_grants WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE`, [signatures.map(({ grantId }) => grantId)],
  );
  return new Map(rows.map((grant) => [grant.id, grant]));
}

export function signaturesAreCurrent(signatures: Signature[], grants: Map<string, SigningGrant>, marketId: string, now: Date) {
  return signatures.every((signature) => {
    const grant = grants.get(signature.grantId);
    return grant && grant.personId === signature.personId && grant.role === signature.role
      && grant.marketId === signature.grantMarketId && (grant.marketId === null || grant.marketId === marketId)
      && grant.grantedAt <= signature.decidedAt && signature.decidedAt <= now
      && !grant.revokedAt && (!grant.expiresAt || now < grant.expiresAt)
      && (!signature.grantExpiresAt || now < signature.grantExpiresAt);
  });
}
