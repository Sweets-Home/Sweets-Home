export const STAFF_ROLES = ['OWN', 'ADM', 'OPS', 'SUP', 'LEAD', 'COMP', 'FIN'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
