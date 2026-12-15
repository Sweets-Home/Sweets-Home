import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

export const reference = z.string().min(1).max(200).refine(v => v.trim() === v);
const id = z.uuid().refine(v => v.toLowerCase() === v);
export const command = z.strictObject({ allocationId: id, attemptId: id, replaces: id.nullable() });
export type PayoutCommand = z.infer<typeof command>;

export const batch = z.strictObject({
  allocationId: id, makerId: id, marketId: id, itemsDigest: z.string().regex(/^[0-9a-f]{64}$/),
  amountMinor: z.int().positive(), currency: z.string().regex(/^[A-Z]{3}$/), runAt: z.date(),
  destination: reference, eligible: z.boolean(), held: z.boolean(), destinationVerified: z.boolean(),
  // Transaction-local authority only. Never persist this as part of a provider instruction.
  schedulerExpiresAt: z.date().nullish(),
});
export type ExecutionBatch = z.infer<typeof batch>;
export type Scope = Omit<ExecutionBatch, 'destination' | 'eligible' | 'held' | 'destinationVerified' | 'schedulerExpiresAt'> &
  { provider: 'fake'; environment: 'test'; account: string };
export type Instruction = Scope & PayoutCommand & { operationKey: string; destination: string };

export const reportSchema = z.discriminatedUnion('kind', [
  z.strictObject({ id: reference, kind: z.literal('paid') }),
  z.strictObject({ id: reference, kind: z.literal('failed') }),
  z.strictObject({ id: reference, kind: z.literal('returned'), balanceRef: reference,
    amountMinor: z.int().positive(), currency: z.string().regex(/^[A-Z]{3}$/) }),
  z.strictObject({ id: reference, kind: z.literal('destinationVerified'), destination: reference }),
]);
type Report = z.infer<typeof reportSchema>;
type Snapshot = { instruction: Instruction; payoutRef: string; reports: Report[] };
export const fakeRef = (attemptId: string) => 'fake_payout:' + attemptId;

/** Separate test double, like FakePaymentProvider. Never bind report() to request data. */
export class FakePayoutProvider {
  private readonly receipts = new Map<string, Snapshot>();
  beforeDispatch?: (input: Readonly<Instruction>) => Promise<void>;
  loseNextResponse = false;
  constructor(readonly account: string) {}

  async dispatch(input: Instruction, authorize: () => Promise<void>, unchanged: () => boolean) {
    await this.beforeDispatch?.(structuredClone(input));
    if (!unchanged()) throw new Error('Payout evidence changed');
    await authorize();
    // Cover reports that arrived during COMMIT. A committed marker with no
    // receipt remains uncertain and follows the normal lookup-only path.
    if (!unchanged()) throw new Error('Payout evidence changed');
    const prior = this.receipts.get(input.operationKey);
    if (prior && !isDeepStrictEqual(prior.instruction, input)) throw new Error('Payout key conflict');
    if (!prior) this.receipts.set(input.operationKey, {
      instruction: structuredClone(input), payoutRef: fakeRef(input.attemptId), reports: [],
    });
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw new Error('Fake payout response lost');
    }
  }

  report(key: string, fact: Report) {
    const receipt = this.receipts.get(key);
    if (!receipt) throw new Error('Unknown fake payout');
    receipt.reports.push(reportSchema.parse(fact));
  }

  /** A local, synchronous check over the append-only fake receipt. No provider
   * operations are needed inside a transaction while checking for later reports. */
  observe(key: string) {
    const snapshot = this.lookup(key);
    const receipt = this.receipts.get(key);
    return { snapshot, unchanged: () => !!receipt && isDeepStrictEqual(receipt, snapshot) };
  }

  lookup(key: string) {
    return structuredClone(this.receipts.get(key));
  }
}
