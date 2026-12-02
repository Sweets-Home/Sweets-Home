import { assertMinor } from './money';
import type { StaffRole } from './roles';

function sandboxSlots(amountMinor: number): StaffRole[][] {
  assertMinor(amountMinor, 'approval aggregate');
  if (amountMinor <= 0) throw new RangeError('approval aggregate must be positive');
  if (amountMinor <= 1500) return [['SUP', 'LEAD', 'OWN']];
  if (amountMinor <= 7500) return [['LEAD', 'OWN']];
  return [['LEAD', 'OWN'], ['FIN']];
}

/** Sandbox USD thresholds. Each slot requires a distinct person. */
export function manualRefundApprovalSlots(amountMinor: number): StaffRole[][] {
  const slots = sandboxSlots(amountMinor);
  return amountMinor > 25000 ? [['OWN'], ['FIN']] : slots;
}

export function goodwillApprovalSlots(amountMinor: number): StaffRole[][] {
  return sandboxSlots(amountMinor);
}
