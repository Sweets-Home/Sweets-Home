import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Stripe from 'stripe';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contractConfiguration, runStripeContract, type ContractDependencies } from '../../src/modules/payments/stripe-contract';
import * as contractModule from '../../src/modules/payments/stripe-contract';
import { StripePaymentProvider } from '../../src/modules/payments/stripe-provider';
import { StripeTransport } from '../../src/modules/payments/stripe/transport';

const runId = '27b035a1-595d-4fe2-889b-349a2e4fbe07';
const source = 'a'.repeat(40);
const directories: string[] = [];
afterEach(async () => { for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true }); });

async function fixture(options: { lostCharge?: boolean; lostRefund?: boolean; wrongReplay?: boolean; pendingRefund?: boolean; fee?: number; providerDate?: string | null; allocate?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'ocp-contract-unit-'));
  directories.push(directory);
  let time = Date.parse('2026-12-10T12:00:00Z');
  let providerTime = time;
  const calls: { method: string; path: string; key: string | null; params: URLSearchParams }[] = [];
  const customers = new Map<string, string>();
  const methods = new Map<string, string>();
  const payments = new Map<string, Record<string, unknown>>();
  let creates = 0;
  let refunds = 0;
  let lose = options.lostCharge ?? false;
  let loseRefund = options.lostRefund ?? false;
  const balance = { object: 'balance_transaction', id: 'txn_capture', type: 'charge', amount: 2120,
    fee: options.fee ?? 91, net: 2120 - (options.fee ?? 91), currency: 'usd', created: time / 1000, source: 'ch_success' };
  const charge = { object: 'charge', id: 'ch_success', livemode: false, payment_intent: 'pi_success',
    paid: true, captured: true, amount: 2120, amount_captured: 2120, amount_refunded: 0, currency: 'usd', balance_transaction: balance };
  const refund = () => ({ object: 'refund', id: 're_success', livemode: false,
    status: options.pendingRefund ? 'pending' : 'succeeded', amount: 2120, currency: 'usd', charge: 'ch_success',
    payment_intent: payments.get('pi_success'), metadata: { remedy_key: `contract:${runId}:full-refund`,
      operation_key: `contract:${runId}:refund`, refund_attempt_id: runId } });
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const params = new URLSearchParams(String(init?.body ?? ''));
    calls.push({ method, path: url.pathname, key: new Headers(init?.headers).get('idempotency-key'), params });
    let body: unknown;
    let status = 200;
    if (url.pathname === '/v1/account') body = { id: 'acct_fixture', object: 'account' };
    else if (url.pathname === '/v1/customers') {
      const id = `cus_${customers.size + 1}`;
      customers.set(id, params.get('metadata[contract_run]')!);
      body = { object: 'customer', id, livemode: false, metadata: { contract_run: runId } };
    } else if (url.pathname === '/v1/payment_methods') {
      const id = `pm_${methods.size + 1}`;
      methods.set(id, params.get('card[token]')!);
      body = { object: 'payment_method', id, livemode: false, customer: null, type: 'card', card: { last4: '4242' } };
    } else if (/\/payment_methods\/pm_\d+\/attach$/.test(url.pathname)) {
      body = { object: 'payment_method', id: url.pathname.split('/')[3], livemode: false,
        customer: params.get('customer'), type: 'card', card: { last4: '4242' } };
    } else if (url.pathname === '/v1/payment_intents' && method === 'POST') {
      const success = params.get('amount') === '2120';
      const id = success ? 'pi_success' : 'pi_decline';
      if (!payments.has(id)) {
        creates++;
        payments.set(id, { object: 'payment_intent', id, livemode: false,
          amount: success ? 2120 : 500, amount_received: success ? 2120 : 0, currency: 'usd',
          customer: params.get('customer'), payment_method: success ? params.get('payment_method') : null,
          status: success ? 'succeeded' : 'requires_payment_method', latest_charge: success ? charge : null,
          metadata: Object.fromEntries([...params].filter(([key]) => key.startsWith('metadata[')).map(([key, value]) => [key.slice(9, -1), value])),
          last_payment_error: success ? null : { code: 'card_declined', decline_code: 'generic_decline' }, client_secret: `${id}_secret_NEVER_OUTPUT` });
      } else if (options.wrongReplay && success) body = { ...payments.get(id), id: 'pi_other', latest_charge: {
        ...charge, id: 'ch_other', payment_intent: 'pi_other', balance_transaction: { ...balance, source: 'ch_other' },
      } };
      body ??= payments.get(id);
      if (success && lose) { lose = false; throw new Error('SECRET_RESPONSE_MUST_NOT_ESCAPE'); }
      if (!success) { status = 402; body = { error: { type: 'card_error', code: 'card_declined', decline_code: 'generic_decline', payment_intent: body } }; }
    } else if (url.pathname.startsWith('/v1/payment_intents/')) body = payments.get(url.pathname.split('/')[3]);
    else if (url.pathname === '/v1/refunds' && method === 'POST') {
      refunds = 1; charge.amount_refunded = 2120; body = refund();
      if (loseRefund) { loseRefund = false; throw new Error('SECRET_REFUND_RESPONSE_MUST_NOT_ESCAPE'); }
    }
    else if (url.pathname === '/v1/refunds/re_success') body = refund();
    else if (url.pathname === '/v1/charges') body = { object: 'list', has_more: false, data: url.searchParams.get('payment_intent') === 'pi_success' ? [charge] : [] };
    else if (url.pathname === '/v1/balance_transactions') body = { object: 'list', has_more: false, data: [
      { ...balance, source: charge },
      ...(refunds ? [{ ...balance, id: 'txn_refund', type: 'refund', amount: -2120, fee: 0, net: -2120, source: refund() }] : []),
    ] };
    else throw new Error(`Unmatched offline route: ${method} ${url.pathname}`);
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json',
      ...(options.providerDate === null ? {} : { date: options.providerDate ?? new Date(providerTime).toUTCString() }) } });
  });
  const deps: ContractDependencies = {
    directory, source, now: () => time, sleep: async () => {}, newRunId: () => runId, provenance: 'offline-fixture',
    connect: vi.fn(async () => ({
      provider: await StripePaymentProvider.create('sk_test_fixture', 'whsec_fixture', Stripe.createFetchHttpClient(fetch)),
      fixtures: await StripeTransport.connect('sk_test_fixture', Stripe.createFetchHttpClient(fetch)), expectedAccount: 'acct_fixture',
    })),
  };
  if (options.allocate !== false) {
    expect((await runStripeContract(['--allocate'], deps)).status).toBe('ALLOCATED');
  }
  const args = ['--resume', '--execute-test-only', '--run', runId];
  const resume = ['--resume', '--execute-test-only', '--run', runId];
  return { deps, args, resume, calls, directory,
    advance: (ms: number) => { time += ms; providerTime += ms; },
    advanceProviderOnly: (ms: number) => { providerTime += ms; }, normalizeReplay: () => { options.wrongReplay = false; },
    counts: () => ({ creates, refunds }) };
}

describe('founder-run integrated Stripe contract (offline safety tests)', () => {
  const validEnvironment = { APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', STRIPE_CONTRACT_ACCOUNT: 'acct_fixture' };
  it.each([
    { APP_ENV: 'production' }, { PAYMENT_PROVIDER: 'fake' }, { STRIPE_SECRET_KEY: 'sk_live_fixture' },
    { STRIPE_SECRET_KEY: '' }, { STRIPE_WEBHOOK_SECRET: '' }, { STRIPE_CONTRACT_ACCOUNT: '' },
    { RESTORE_FENCE: '1' }, { RESTORE_FENCE: 'true' }, { WORKER_FENCED: 'true' }, { WORKER_FENCED: '1' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' }, { NODE_TLS_REJECT_UNAUTHORIZED: 'false' },
  ])('rejects absent, live, fake, fenced or insecure configuration without revealing values: %j', invalid => {
    expect(() => contractConfiguration({ ...validEnvironment, ...invalid }, source)).toThrow(/^account_unverified$/);
  });
  it('requires explicit opt-in and a UUID before connecting or creating a journal', async () => {
    const f = await fixture();
    expect((await runStripeContract(['--run', runId], f.deps)).status).toBe('BLOCKED');
    expect((await runStripeContract(['--execute-test-only', '--run', '../escape'], f.deps)).status).toBe('BLOCKED');
    expect(f.deps.connect).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });
  it('executes both cases through the actual adapter, with same-key replay, fee and full refund observations', async () => {
    const f = await fixture();
    const result = await runStripeContract(f.args, f.deps);
    expect(result).toMatchObject({ status: 'PASS', provenance: 'offline-fixture', source, runId,
      cases: { chargeReplayRefund: 'PASS', declinedCharge: 'PASS' }, refs: { charge: 'pi_success', decline: 'pi_decline', refund: 're_success' } });
    expect(f.counts()).toEqual({ creates: 2, refunds: 1 });
    const chargePosts = f.calls.filter(c => c.path === '/v1/payment_intents' && c.params.get('amount') === '2120');
    expect(chargePosts).toHaveLength(2);
    expect(chargePosts[0].key).toBe(chargePosts[1].key);
    expect(chargePosts[0].params.toString()).toBe(chargePosts[1].params.toString());
    expect(JSON.stringify(result)).not.toMatch(/_secret_|sk_test_|whsec_|NEVER_OUTPUT/);
    expect(await readFile(join(f.directory, `${runId}.json`), 'utf8')).not.toMatch(/_secret_|sk_test_|whsec_/);
  });
  it('refuses a foreign provider account without issuing any writes', async () => {
    const f = await fixture();
    const connect = f.deps.connect;
    f.deps.connect = async () => ({ ...await connect(), expectedAccount: 'acct_other' });
    expect((await runStripeContract(f.args, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toEqual([]);
  });
  it('retains an unknown charge then resumes the same identity within the replay window', async () => {
    const f = await fixture({ lostCharge: true });
    const first = await runStripeContract(f.args, f.deps);
    expect(first).toMatchObject({ status: 'BLOCKED', reason: 'provider_or_contract_unverified' });
    expect(JSON.stringify(first)).not.toContain('SECRET_RESPONSE');
    const resumed = await runStripeContract(f.resume, f.deps);
    expect(resumed.status).toBe('PASS');
    expect(f.counts()).toEqual({ creates: 2, refunds: 1 });
  });
  it('never re-dispatches an unknown create after retention and never silently starts a new run', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    f.advance(24 * 60 * 60 * 1000);
    const before = f.calls.filter(c => c.method === 'POST').length;
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
    expect(f.counts()).toEqual({ creates: 1, refunds: 0 });
  });
  it('blocks source changes on resume before network access', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    const before = f.calls.length;
    expect((await runStripeContract(f.resume, { ...f.deps, source: 'b'.repeat(40) })).status).toBe('BLOCKED');
    expect(f.calls).toHaveLength(before);
  });
  it.each([{ wrongReplay: true }, { fee: 0 }, { pendingRefund: true }])('cannot pass incomplete or inconsistent network results and still refunds the owned capture: %j', async options => {
    const f = await fixture(options);
    expect((await runStripeContract(f.args, f.deps)).status).not.toBe('PASS');
    expect(f.counts().refunds).toBe(1);
  });
  it('resumes an unknown refund using its original key and dispatch guard', async () => {
    const f = await fixture({ lostRefund: true });
    expect((await runStripeContract(f.args, f.deps)).status).toBe('BLOCKED');
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('PASS');
    const posts = f.calls.filter(c => c.path === '/v1/refunds' && c.method === 'POST');
    expect(posts).toHaveLength(2);
    expect(posts[0].key).toBe(posts[1].key);
    expect(posts[0].params.toString()).toBe(posts[1].params.toString());
    expect(f.counts()).toEqual({ creates: 2, refunds: 1 });
  });
  it('blocks an unknown refund after retention without another POST', async () => {
    const f = await fixture({ lostRefund: true });
    await runStripeContract(f.args, f.deps);
    f.advance(24 * 60 * 60 * 1000);
    const before = f.calls.filter(c => c.method === 'POST').length;
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('admits only one concurrent run for the same journal', async () => {
    const f = await fixture();
    const results = await Promise.all([runStripeContract(f.args, f.deps), runStripeContract(f.args, f.deps)]);
    expect(results.map(r => r.status).sort()).toEqual(['BLOCKED', 'PASS']);
    expect(f.counts()).toEqual({ creates: 2, refunds: 1 });
  });
  it('rechecks a completed journal without issuing further POSTs', async () => {
    const f = await fixture();
    expect((await runStripeContract(f.args, f.deps)).status).toBe('PASS');
    const before = f.calls.filter(c => c.method === 'POST').length;
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('PASS');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('rejects the legacy caller-supplied start command before connecting', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    const before = f.calls.length;
    expect((await runStripeContract(['--start', '--execute-test-only', '--run', runId], f.deps)).status).toBe('BLOCKED');
    expect(f.calls).toHaveLength(before);
  });
  it.each([null, 'not-a-provider-date'])('never dispatches without a valid authenticated provider date: %j', async providerDate => {
    const f = await fixture({ providerDate });
    expect((await runStripeContract(f.args, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toEqual([]);
  });
  it('refuses a provider clock moving backwards on resume', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    f.advanceProviderOnly(-60 * 60 * 1000);
    const before = f.calls.filter(c => c.method === 'POST').length;
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('review regression: a missing resume journal blocks before connecting and never resets retention', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    f.advance(25 * 60 * 60 * 1000);
    const missing = join(f.directory, 'different-checkout');
    const before = f.calls.length;
    const result = await runStripeContract(['--resume', '--execute-test-only', '--run', runId], { ...f.deps, directory: missing });
    expect(result).toMatchObject({ status: 'BLOCKED', reason: 'local_state_unverified' });
    expect(f.calls).toHaveLength(before);
  });
  it('second review regression: repeating the original network invocation after journal loss never sends another POST', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    f.advance(25 * 60 * 60 * 1000);
    const before = f.calls.filter(c => c.method === 'POST').length;
    const result = await runStripeContract(f.args, { ...f.deps, directory: join(f.directory, 'lost-journal') });
    expect(result.status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('second review regression: allocation alone has no network capability, even when repeated after a missing journal', async () => {
    const f = await fixture({ allocate: false });
    const result = await runStripeContract(['--allocate'], f.deps);
    expect(result).toMatchObject({ status: 'ALLOCATED', provenance: 'offline-allocation', cases: { chargeReplayRefund: 'PENDING', declinedCharge: 'PENDING' } });
    expect(f.deps.connect).not.toHaveBeenCalled();
    await runStripeContract(['--allocate'], { ...f.deps, directory: join(f.directory, 'another-checkout') });
    expect(f.deps.connect).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });
  it('review regression: authenticated provider time prevents replay despite a slow or corrected host clock', async () => {
    const f = await fixture({ lostCharge: true });
    await runStripeContract(f.args, f.deps);
    f.advanceProviderOnly(25 * 60 * 60 * 1000);
    const before = f.calls.filter(c => c.method === 'POST').length;
    expect((await runStripeContract(f.resume, f.deps)).status).toBe('BLOCKED');
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('review regression: a conflicting replay identity is permanent, observable and cannot later become PASS', async () => {
    const f = await fixture({ wrongReplay: true });
    expect((await runStripeContract(f.args, f.deps)).status).toBe('FAIL');
    f.normalizeReplay();
    const before = f.calls.filter(c => c.method === 'POST').length;
    const result = await runStripeContract(f.resume, f.deps);
    expect(result).toMatchObject({ status: 'FAIL', refs: { conflictingReplay: 'pi_other' } });
    expect(f.calls.filter(c => c.method === 'POST')).toHaveLength(before);
  });
  it('review regression: source binding rejects dirty domain/dependencies and allows only private evidence artifacts', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'ocp-contract-unit-source-'));
    directories.push(directory);
    const modulePath = join(directory, 'apps/api/src/modules/payments/stripe-contract.ts');
    await mkdir(join(directory, 'apps/api/src/modules/payments'), { recursive: true });
    await mkdir(join(directory, 'packages/domain/src'), { recursive: true });
    await writeFile(modulePath, 'export {};\n');
    await writeFile(join(directory, 'packages/domain/src/index.ts'), 'export {};\n');
    await writeFile(join(directory, 'packages/domain/package.json'), '{"name":"@sah/domain","type":"module","exports":"./src/index.ts"}\n');
    await writeFile(join(directory, '.gitignore'), 'node_modules/\n');
    await mkdir(join(directory, 'node_modules/@sah'), { recursive: true });
    const domainLink = join(directory, 'node_modules/@sah/domain');
    await symlink(join(directory, 'packages/domain'), domainLink, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(directory, 'package-lock.json'), '{}\n');
    const git = (args: string[]) => execFileSync('git', ['-C', directory, ...args], { stdio: 'ignore' });
    git(['init', '--quiet']); git(['add', '.']);
    git(['-c', 'user.name=Synthetic QA', '-c', 'user.email=qa@example.test', 'commit', '--quiet', '-m', 'Synthetic source fixture']);
    const verify = (contractModule as unknown as { verifiedContractSource: (root: string, entry: string) => string }).verifiedContractSource;
    expect(verify(directory, modulePath)).toMatch(/^[a-f0-9]{40}$/);
    for (const path of ['packages/domain/src/index.ts', 'package-lock.json']) {
      await writeFile(join(directory, path), 'changed\n');
      expect(() => verify(directory, modulePath)).toThrow('source_changed');
      git(['checkout', '--', path]);
    }
    await mkdir(join(directory, 'evidence/runs'), { recursive: true });
    await writeFile(join(directory, 'evidence/runs/private-artifact.txt'), 'synthetic\n');
    expect(verify(directory, modulePath)).toMatch(/^[a-f0-9]{40}$/);
    if (process.platform !== 'win32') {
      // Real case-sensitive filesystem observation; executed by required Linux CI, not claimed on Windows.
      const twin = join(dirname(directory), basename(directory).toUpperCase());
      directories.push(twin);
      const twinEntry = join(twin, 'apps/api/src/modules/payments/stripe-contract.ts');
      await mkdir(dirname(twinEntry), { recursive: true });
      await writeFile(twinEntry, 'export const differentCheckout = true;\n');
      await mkdir(join(twin, 'node_modules/@sah'), { recursive: true });
      await symlink(join(directory, 'packages/domain'), join(twin, 'node_modules/@sah/domain'), 'dir');
      expect(() => verify(directory, twinEntry)).toThrow('source_changed');
    }
    const external = await mkdtemp(join(tmpdir(), 'ocp-contract-unit-external-'));
    directories.push(external);
    await writeFile(join(external, 'package.json'), '{"name":"@sah/domain","exports":"./index.ts"}\n');
    await writeFile(join(external, 'index.ts'), 'export {};\n');
    await unlink(domainLink);
    await symlink(external, domainLink, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => verify(directory, modulePath)).toThrow('source_changed');
    await unlink(domainLink);
    await symlink(join(directory, 'packages/domain'), domainLink, process.platform === 'win32' ? 'junction' : 'dir');
    await writeFile(join(directory, 'packages/domain/src/untracked.ts'), 'export {};\n');
    expect(() => verify(directory, modulePath)).toThrow('source_changed');
  });
});
