import type { Me } from '@sah/contracts';
import type { StaffRole } from '@sah/domain';

export const staffRoles = {
  marketControls: ['OWN', 'OPS'],
  financeReview: ['OWN', 'FIN', 'LEAD'],
  checkoutAttention: ['OPS'],
  platformJobs: ['OWN', 'FIN'],
  reconciliation: ['FIN'],
  timeline: ['OWN', 'OPS', 'SUP', 'LEAD', 'FIN', 'COMP'],
  moneyTrail: ['OWN', 'FIN', 'OPS'],
} as const satisfies Record<string, readonly StaffRole[]>;

export function hasStaffRole(
  grants: Me['grants'], roles: readonly StaffRole[], marketId: string | null, now = Date.now(),
) {
  return grants.some((grant) => roles.some((role) => role === grant.role)
    && (grant.marketId === null || grant.marketId === marketId)
    && (grant.expiresAt === null || Date.parse(grant.expiresAt) > now));
}

export function canOpenOps(person: Me | null, marketId: string, _real?: boolean) {
  return Boolean(person && hasStaffRole(person.grants, staffRoles.timeline, marketId));
}
