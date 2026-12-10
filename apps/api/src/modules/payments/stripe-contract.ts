import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { Config } from '../../config';
import { createPaymentProvider } from '../../platform/payment-factory';
import { systemClock } from '../../platform/clock';
import type { ChargeRequest, ChargeSnapshot, PaymentProvider, RefundSnapshot } from './provider';
import { StripeTransport } from './stripe/transport';

// Founder-only, standalone contract. No application database, orders, stock or webhooks are changed.
// Bump this version if a dispatched request/key or journal interpretation changes.
const version = 3;
const step = z.enum(['success-customer', 'success-method', 'success-attach', 'decline-customer', 'decline-method', 'decline-attach', 'charge', 'decline', 'refund']);
const ref = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9]+$`));
const sides = (prefix: string) => z.strictObject({ success: ref(prefix).optional(), decline: ref(prefix).optional() });
const journalSchema = z.strictObject({
  version: z.literal(version), runId: z.uuidv4(), source: z.string().regex(/^[a-f0-9]{40}$/),
  startedAt: z.number().int().positive(), account: ref('acct').optional(),
  providerStartedAt: z.number().int().positive().optional(), lastProviderAt: z.number().int().positive().optional(),
  sent: z.partialRecord(step, z.number().int().positive()),
  customers: sides('cus'), methods: sides('pm'), attached: z.strictObject({ success: z.boolean(), decline: z.boolean() }),
  charge: ref('pi').optional(), decline: ref('pi').optional(), refund: ref('re').optional(),
  replayVerified: z.boolean(), conflictingReplay: ref('pi').optional(),
});
type Journal = z.infer<typeof journalSchema>;
type Step = z.infer<typeof step>;
type Side = 'success' | 'decline';
type Connection = { provider: PaymentProvider; fixtures: StripeTransport; expectedAccount: string };
export type ContractDependencies = {
  directory: string; source: string; now: () => number; sleep: (ms: number) => Promise<void>;
  newRunId: () => string;
  provenance: 'stripe-sdk-default-network' | 'offline-fixture'; connect: () => Promise<Connection>;
};
type Reason = 'invalid_command' | 'local_state_unverified' | 'source_changed' | 'account_unverified'
  | 'retention_expired' | 'provider_time_unverified' | 'contract_assertion_failed' | 'provider_or_contract_unverified';
class ContractFailure extends Error {
  constructor(readonly reason: Reason, readonly failed = false) { super(reason); }
}
function requireThat(value: unknown): asserts value {
  if (!value) throw new ContractFailure('contract_assertion_failed', true);
}
function object(value: unknown): Record<string, unknown> {
  requireThat(value !== null && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}
function command(args: string[]) {
  if (args.length === 1 && args[0] === '--allocate') return { allocate: true, runId: undefined } as const;
  if (args.length !== 4 || args[0] !== '--resume' || args[1] !== '--execute-test-only'
    || args[2] !== '--run' || !z.uuidv4().safeParse(args[3]).success) {
    throw new ContractFailure('invalid_command');
  }
  return { allocate: false, runId: args[3] } as const;
}

function samePath(left: string, right: string) {
  const a = resolve(left), b = resolve(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Bind all tracked runtime/dependency inputs and reject untracked source, without reading private files. */
export function verifiedContractSource(directory = process.cwd(), entry = fileURLToPath(import.meta.url)): string {
  try {
    const git = (args: string[]) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const root = git(['rev-parse', '--show-toplevel']);
    if (!samePath(root, directory) || !samePath(entry, resolve(root, 'apps/api/src/modules/payments/stripe-contract.ts'))) throw new Error();
    // A reused node_modules junction must not silently load another checkout's workspace source.
    const domainEntry = createRequire(pathToFileURL(entry)).resolve('@sah/domain');
    if (!samePath(realpathSync(domainEntry), realpathSync(resolve(root, 'packages/domain/src/index.ts')))) throw new Error();
    git(['ls-files', '--error-unmatch', 'apps/api/src/modules/payments/stripe-contract.ts']);
    // Only untracked run artifacts may be added. Tracked evidence/source changes also invalidate the build.
    git(['diff', '--exit-code', 'HEAD']);
    if (git(['status', '--porcelain', '--untracked-files=all', '--', '.', ':(exclude)evidence'])) throw new Error();
    const source = git(['rev-parse', 'HEAD']);
    if (!/^[a-f0-9]{40}$/.test(source)) throw new Error();
    return source;
  } catch { throw new ContractFailure('source_changed'); }
}

/** Pure validation for the founder-owned process. Never return these values in evidence. */
export function contractConfiguration(env: NodeJS.ProcessEnv, source: string): { config: Config; expectedAccount: string } {
  if (!['test', 'sandbox'].includes(env.APP_ENV ?? '') || env.PAYMENT_PROVIDER !== 'stripe'
    || ![undefined, '0'].includes(env.RESTORE_FENCE) || ![undefined, 'false'].includes(env.WORKER_FENCED)
    || ![undefined, '1'].includes(env.NODE_TLS_REJECT_UNAUTHORIZED)
    || !/^sk_test_[A-Za-z0-9_]+$/.test(env.STRIPE_SECRET_KEY ?? '') || !/^whsec_[A-Za-z0-9_]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? '')
    || !ref('acct').safeParse(env.STRIPE_CONTRACT_ACCOUNT).success) throw new ContractFailure('account_unverified');
  return { expectedAccount: env.STRIPE_CONTRACT_ACCOUNT!, config: {
    APP_ENV: 'test', PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET: env.STRIPE_WEBHOOK_SECRET,
    DATABASE_URL: 'unused', DEV_TOKEN_SECRET: 'unused', HANDOFF_CODE_SECRET: 'unused', BUILD_ID: source, CORS_ORIGINS: '',
  } };
}

export async function runStripeContract(args: string[], deps: ContractDependencies) {
  let journal: Journal | undefined;
  let locked = false;
  let lockPath = '';
  const cases: { chargeReplayRefund: 'PASS' | 'PENDING'; declinedCharge: 'PASS' | 'PENDING' } = {
    chargeReplayRefund: 'PENDING', declinedCharge: 'PENDING',
  };
  const observations: Record<string, string | number> = {};
  const report = (status: 'PASS' | 'FAIL' | 'BLOCKED' | 'ALLOCATED', reason?: Reason) => ({
    status, ...(reason && { reason }), provenance: status === 'ALLOCATED' ? 'offline-allocation' : deps.provenance, source: deps.source,
    runId: journal?.runId, account: journal?.account, startedAt: journal?.startedAt, endedAt: deps.now(), cases,
    providerTime: { source: 'authenticated-stripe-response-date', startedAt: journal?.providerStartedAt, lastObservedAt: journal?.lastProviderAt },
    refs: { charge: journal?.charge, decline: journal?.decline, refund: journal?.refund, conflictingReplay: journal?.conflictingReplay }, observations,
  });
  try {
    const instruction = command(args);
    const runId = instruction.allocate ? deps.newRunId() : instruction.runId;
    if (!z.uuidv4().safeParse(runId).success) throw new ContractFailure('invalid_command');
    if (!/^[a-f0-9]{40}$/.test(deps.source)) throw new ContractFailure('source_changed');
    await mkdir(deps.directory, { recursive: true });
    const path = resolve(deps.directory, `${runId}.json`);
    lockPath = `${path}.lock`;
    // A crash retains the lock for human reconciliation; an ambiguous second launch never dispatches.
    try { await mkdir(lockPath); locked = true; } catch { throw new ContractFailure('local_state_unverified'); }
    if (instruction.allocate) {
      journal = { version, runId, source: deps.source, startedAt: deps.now(), sent: {}, customers: {}, methods: {},
        attached: { success: false, decline: false }, replayVerified: false };
      try {
        const file = await open(path, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(journal)); await file.sync(); } finally { await file.close(); }
      } catch { throw new ContractFailure('local_state_unverified'); }
      // Allocation has no provider capability. Every network invocation below requires this existing journal.
      return report('ALLOCATED');
    } else {
      try { journal = journalSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
      catch { throw new ContractFailure('local_state_unverified'); }
    }
    const state = journal;
    if (state.runId !== runId || state.source !== deps.source) throw new ContractFailure('source_changed');
    async function save() {
      const parsed = journalSchema.parse(state);
      const temporary = `${path}.tmp`;
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(parsed)); await file.sync(); } finally { await file.close(); }
      await rename(temporary, path);
    }
    const { provider, fixtures, expectedAccount } = await deps.connect();
    if (!ref('acct').safeParse(expectedAccount).success || provider.name !== 'stripe' || provider.environment !== 'test'
      || provider.account !== expectedAccount || fixtures.account !== expectedAccount || (state.account && state.account !== expectedAccount)) {
      throw new ContractFailure('account_unverified');
    }
    state.account = expectedAccount;
    await save();
    async function stripeNow() {
      const response = object(await fixtures.read('/v1/account'));
      const headers = object(response.lastResponse).headers;
      const date = headers instanceof Headers ? headers.get('date') : object(headers).date;
      const time = typeof date === 'string' ? Date.parse(date) : NaN;
      // This is the authenticated default Stripe transport response, never host Date.now or a fallback.
      if (!Number.isSafeInteger(time) || time <= 0 || (state.lastProviderAt !== undefined && time < state.lastProviderAt)) {
        throw new ContractFailure('provider_time_unverified');
      }
      state.providerStartedAt ??= time;
      state.lastProviderAt = time;
      await save();
      return time;
    }
    async function sending(phase: Step) {
      const prior = state.sent[phase];
      const now = await stripeNow();
      if (!Number.isSafeInteger(now) || (prior !== undefined && (now < prior || now - prior >= provider.createReplayWindowMs))) {
        throw new ContractFailure('retention_expired');
      }
      if (prior === undefined) { state.sent[phase] = now; await save(); }
    }
    async function fixturePost(phase: Step, route: string, params: Record<string, unknown>) {
      await sending(phase);
      return object(await fixtures.post(route, params, `contract:${runId}:${phase}`));
    }
    async function prepare(side: Side) {
      if (!state.customers[side]) {
        const customer = await fixturePost(`${side}-customer`, '/v1/customers', {
          email: `contract-${runId}-${side}@example.test`, metadata: { contract_run: runId },
        });
        requireThat(customer.object === 'customer' && customer.livemode === false && object(customer.metadata).contract_run === runId);
        state.customers[side] = ref('cus').parse(customer.id); await save();
      }
      if (!state.methods[side]) {
        // Official synthetic fixtures; the decline-after-attach card saves successfully, then fails at charge.
        const method = await fixturePost(`${side}-method`, '/v1/payment_methods', {
          type: 'card', card: { token: side === 'success' ? 'tok_visa' : 'tok_chargeCustomerFail' }, metadata: { contract_run: runId },
        });
        requireThat(method.object === 'payment_method' && method.livemode === false && method.type === 'card');
        state.methods[side] = ref('pm').parse(method.id); await save();
      }
      if (!state.attached[side]) {
        const method = await fixturePost(`${side}-attach`, `/v1/payment_methods/${state.methods[side]}/attach`, { customer: state.customers[side] });
        requireThat(method.id === state.methods[side] && method.customer === state.customers[side] && method.livemode === false);
        state.attached[side] = true; await save();
      }
    }
    function request(side: Side): ChargeRequest {
      return { operationKey: `contract:${runId}:${side === 'success' ? 'charge' : 'decline'}`,
        amountMinor: side === 'success' ? 2120 : 500, currency: 'USD', customerRef: state.customers[side]!, paymentMethodRef: state.methods[side]!,
        metadata: { attempt_id: `${runId}:${side}`, seller_order_id: `${runId}:${side}`, operation_id: runId, contract_run: runId } };
    }
    function verifyPayment(snapshot: ChargeSnapshot, side: Side) {
      const req = request(side);
      requireThat(snapshot.account === expectedAccount && snapshot.environment === 'test' && snapshot.currency === 'USD'
        && snapshot.amountMinor === req.amountMinor && snapshot.operationKey === req.operationKey);
    }
    async function chargeList(paymentId: string) {
      const result: Record<string, unknown>[] = [];
      for await (const row of fixtures.list('/v1/charges', new URLSearchParams({ payment_intent: paymentId }), 10)) result.push(object(row));
      requireThat(result.every(row => row.object === 'charge' && row.livemode === false && row.payment_intent === paymentId));
      return result;
    }
    async function poll<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
      let value = await read();
      for (let i = 0; i < 4 && !ready(value); ++i) { await deps.sleep(1000); value = await read(); }
      return value;
    }
    async function transactions() {
      const to = await stripeNow();
      return provider.listTransactions({ from: new Date(state.providerStartedAt! - 60_000), to: new Date(to + 1000) });
    }
    await prepare('success');
    let chargeProblem: unknown;
    try {
      if (!state.charge) {
        await sending('charge');
        const charge = await provider.createCharge(request('success'));
        state.charge = ref('pi').parse(charge.objectId); await save();
        verifyPayment(charge, 'success'); requireThat(charge.status === 'succeeded');
      }
      const original = await provider.retrievePayment(state.charge);
      verifyPayment(original, 'success'); requireThat(original.status === 'succeeded');
      if (state.conflictingReplay) throw new ContractFailure('contract_assertion_failed', true);
      if (!state.replayVerified) {
        await sending('charge'); // Persisted original dispatch, never a new key after retention.
        const replay = await provider.replayCreate(request('success'), request('success').operationKey);
        if (replay.objectId !== state.charge) {
          state.conflictingReplay = ref('pi').parse(replay.objectId); await save();
          throw new ContractFailure('contract_assertion_failed', true);
        }
        verifyPayment(replay, 'success'); requireThat(replay.status === 'succeeded');
        state.replayVerified = true; await save();
      }
      const charges = await chargeList(state.charge);
      requireThat(charges.length === 1 && charges[0].paid === true && charges[0].captured === true && charges[0].amount_captured === 2120);
      observations.chargeObjectId = ref('ch').parse(charges[0].id);
      const capture = await poll(() => provider.retrievePayment(state.charge!), value => value.feeMinor !== null);
      verifyPayment(capture, 'success'); requireThat(capture.feeMinor !== null && capture.feeMinor > 0 && capture.feeMinor < 2120);
      const movements = await poll(transactions,
        rows => rows.some(row => row.objectId === state.charge && row.kind === 'charge'));
      const matching = movements.filter(row => row.objectId === state.charge && row.kind === 'charge');
      requireThat(matching.length === 1 && matching[0].amountMinor === 2120 && matching[0].currency === 'USD'
        && matching[0].feeMinor === capture.feeMinor && matching[0].amountMinor - matching[0].feeMinor === matching[0].netMinor);
      Object.assign(observations, { captureTransactionId: ref('txn').parse(matching[0].transactionId), amountMinor: 2120, feeMinor: matching[0].feeMinor, netMinor: matching[0].netMinor });
    } catch (error) { chargeProblem = error; }
    // Refund the known, verified, run-owned successful charge even if replay or fee assertions fail.
    if (state.charge) {
      const owned = object(await fixtures.read(`/v1/payment_intents/${state.charge}`));
      requireThat(owned.id === state.charge && owned.livemode === false && owned.status === 'succeeded' && owned.amount_received === 2120
        && owned.amount === 2120 && owned.currency === 'usd' && owned.customer === state.customers.success && owned.payment_method === state.methods.success
        && Object.entries({ ...request('success').metadata, operation_key: request('success').operationKey })
          .every(([key, value]) => object(owned.metadata)[key] === value));
      const refundRequest = { chargeObjectId: state.charge, amountMinor: 2120, currency: 'USD', remedyKey: `contract:${runId}:full-refund`,
        refundAttemptId: runId, operationKey: `contract:${runId}:refund` };
      function verifyRefund(value: RefundSnapshot) {
        requireThat(value.account === expectedAccount && value.environment === 'test' && value.chargeObjectId === state.charge
          && value.amountMinor === 2120 && value.currency === 'USD' && value.remedyKey === refundRequest.remedyKey
          && value.refundAttemptId === runId && value.operationKey === refundRequest.operationKey);
      }
      if (!state.refund) {
        const refund = await provider.createRefund(refundRequest, { assertCanDispatch: () => sending('refund') });
        verifyRefund(refund); state.refund = ref('re').parse(refund.objectId); await save();
      }
      const refund = await poll(() => provider.retrieveRefund(state.refund!), value => value.status !== 'pending');
      verifyRefund(refund); requireThat(refund.status === 'succeeded');
      const movements = await poll(transactions,
        rows => rows.some(row => row.objectId === state.refund && row.kind === 'refund'));
      const matching = movements.filter(row => row.objectId === state.refund && row.kind === 'refund');
      requireThat(matching.length === 1 && matching[0].amountMinor === -2120 && matching[0].currency === 'USD'
        && matching[0].amountMinor - matching[0].feeMinor === matching[0].netMinor);
      observations.refundTransactionId = ref('txn').parse(matching[0].transactionId);
      const charges = await chargeList(state.charge);
      requireThat(charges.length === 1 && charges[0].amount_refunded === 2120);
    }
    if (chargeProblem) throw chargeProblem;
    cases.chargeReplayRefund = 'PASS';
    await prepare('decline');
    if (!state.decline) {
      await sending('decline');
      const decline = await provider.createCharge(request('decline'));
      state.decline = ref('pi').parse(decline.objectId); await save();
      verifyPayment(decline, 'decline'); requireThat(decline.status === 'failed' && decline.failureCode !== null);
    }
    const declined = await provider.retrievePayment(state.decline);
    verifyPayment(declined, 'decline'); requireThat(declined.status === 'failed' && declined.failureCode !== null);
    const declines = await chargeList(state.decline);
    requireThat(declines.every(row => row.paid === false && row.captured === false && row.amount_captured === 0));
    observations.declineCapturedMinor = 0;
    cases.declinedCharge = 'PASS';
    return report('PASS');
  } catch (error) {
    // Never expose SDK errors, response bodies, client secrets, tokens, headers or credentials.
    return report(error instanceof ContractFailure && error.failed ? 'FAIL' : 'BLOCKED',
      error instanceof ContractFailure ? error.reason : 'provider_or_contract_unverified');
  } finally {
    if (locked) await rmdir(lockPath).catch(() => {});
  }
}

async function main() {
  try {
    // Validate opt-in before looking at private configuration or touching the network.
    command(process.argv.slice(2));
    const source = verifiedContractSource();
    const result = await runStripeContract(process.argv.slice(2), {
      source, directory: process.platform === 'win32' ? resolve(process.env.LOCALAPPDATA ?? resolve(homedir(), 'AppData/Local'), 'OnlineCookPortal/stripe-contract-journals')
        : resolve(homedir(), '.local/state/online-cook-portal/stripe-contract-journals'), now: Date.now, sleep, newRunId: randomUUID,
      provenance: 'stripe-sdk-default-network', connect: async () => {
        const { config, expectedAccount } = contractConfiguration(process.env, source);
        const provider = await createPaymentProvider(config, systemClock);
        return { provider, fixtures: await StripeTransport.connect(config.STRIPE_SECRET_KEY!), expectedAccount };
      },
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exitCode = result.status === 'PASS' || result.status === 'ALLOCATED' ? 0 : 1;
  } catch {
    process.stdout.write('{"status":"BLOCKED","reason":"command_configuration_or_source_unverified"}\n');
    process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
