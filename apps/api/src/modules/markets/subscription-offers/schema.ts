import { z } from 'zod';
import { err } from '../../../platform/errors';

export const uuid = z.uuid().toLowerCase();
const instant = z.iso.datetime({ offset: true })
  .refine(v => !/\.\d{4}/.test(v) && Number.isFinite(Date.parse(v)))
  .transform(v => new Date(v).toISOString())
  .refine(v => /^\d{4}-/.test(v) && !v.startsWith('0000'));

// Version one deliberately admits only the signed USD schedule. No entitlement switches.
const window = {
  currency: z.literal('USD'), regularMinor: z.literal(2999),
  opensAt: instant, endsAt: instant, qualifiesFrom: instant, qualifiesUntil: instant,
};
const terms = z.discriminatedUnion('kind', [
  z.strictObject({
    ...window, kind: z.literal('paid'), introMinor: z.literal(1999), introMonths: z.literal(3),
  }),
  z.strictObject({
    ...window, kind: z.literal('grant'), freeMonths: z.int().positive().max(120000),
    grantStartsAt: instant, grantEndsAt: instant,
  }),
]).refine(t =>
  t.opensAt < t.endsAt && t.qualifiesFrom < t.qualifiesUntil &&
  t.opensAt < t.qualifiesUntil && t.qualifiesFrom < t.endsAt &&
  (t.kind === 'paid' || (t.endsAt <= t.grantStartsAt && t.grantStartsAt < t.grantEndsAt)));

const scope = {
  offerRef: uuid, marketId: uuid.nullable(), makerId: uuid.nullable(),
  reason: z.string().trim().min(1).max(500).refine(s => !s.includes('\0')),
};
const command = z.discriminatedUnion('action', [
  z.strictObject({ ...scope, action: z.literal('draft'), expectedVersion: z.int().min(0).max(2147483646), terms }),
  z.strictObject({ ...scope, action: z.enum(['approve', 'reject', 'publish', 'retire']), expectedVersion: z.int().positive().max(2147483647) }),
]).refine(c => (!c.makerId || !!c.marketId) &&
  (c.action !== 'draft' || c.terms.kind !== 'grant' || !!c.makerId));

export type Terms = z.infer<typeof terms>;
export type Command = z.infer<typeof command>;

export function parseCommand(input: unknown, key: string): Command {
  const result = command.safeParse(input);
  if (!result.success || typeof key !== 'string' || key.length < 8 || key.length > 200 || /[,\0]/.test(key) || !key.trim()) {
    throw err.invalid('invalid_offer_command');
  }
  return result.data;
}

export function schedule(t: Terms) {
  return t.kind === 'paid'
    ? { ...t, renewal: 'monthly', introEligibility: 'first_paid_enrollment' }
    : { ...t, renewal: 'basic_unless_opt_in' };
}

export const cutoff = (t: Terms) => new Date(t.endsAt < t.qualifiesUntil ? t.endsAt : t.qualifiesUntil);
