import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runStripeTestProof, verifyStripeProofEvent } from '../../src/modules/payments/stripe-test-proof';

const now = 1_800_000_000_000;
const testKey = 'sk_test_' + 'SyntheticPlaceholderOnly0123456789';
const webhookSecret = 'whsec_' + 'SyntheticPlaceholderOnly0123456789';
const account = 'acct_FixturePlatform';
const paymentIntentId = 'pi_FixturePayment';
const chargeId = 'ch_FixtureCharge';
const refundId = 're_FixtureRefund';
const transactionId = 'txn_FixtureBalance';
const eventId = 'evt_FixtureEvent';
const runId = '64d83e25-1d15-41fc-abed-99456d76e1b2';
const privateValues = {
  client_secret: paymentIntentId + '_secret_Synthetic',
  token: testKey,
  signing_secret: webhookSecret,
  email: 'fixture-person@example.test',
};
const credentials = () => ({ key: testKey, webhookSecret, account });

function payment(overrides: Record<string, unknown> = {}) {
  return {
    ...privateValues, object: 'payment_intent', id: paymentIntentId, livemode: false,
    amount: 2120, amount_received: 2120, currency: 'usd', status: 'succeeded',
    latest_charge: chargeId, metadata: { f5_proof_run: runId }, ...overrides,
  };
}

function charge(overrides: Record<string, unknown> = {}) {
  return {
    ...privateValues, object: 'charge', id: chargeId, livemode: false, amount: 2120,
    amount_captured: 2120, amount_refunded: 0, currency: 'usd', status: 'succeeded',
    payment_intent: paymentIntentId, captured: true, paid: true,
    balance_transaction: {
      object: 'balance_transaction', id: transactionId, source: chargeId,
      amount: 2120, fee: 91, net: 2029, currency: 'usd',
    },
    ...overrides,
  };
}

function refund(overrides: Record<string, unknown> = {}) {
  return {
    ...privateValues, object: 'refund', id: refundId, charge: chargeId,
    payment_intent: paymentIntentId, amount: 2120, currency: 'usd', status: 'succeeded',
    metadata: { f5_proof_run: runId }, ...overrides,
  };
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    ...privateValues, object: 'event', id: eventId, type: 'payment_intent.succeeded',
    livemode: false, data: { object: payment() }, ...overrides,
  };
}

function signed(value: unknown, milliseconds = now) {
  const body = Buffer.from(JSON.stringify(value));
  const seconds = Math.floor(milliseconds / 1000);
  const digest = createHmac('sha256', webhookSecret).update(`${seconds}.`).update(body).digest('hex');
  return { body, header: `t=${seconds},v1=${digest}` };
}

const scratch: string[] = [];

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), 'sweets-f5-proof-'));
  scratch.push(dir);
  const stateFile = join(dir, 'proof.json');
  const calls: { url: URL; init: RequestInit }[] = [];
  const inbox: { body: Buffer; header: string }[] = [];
  let readInbox: ((body: Buffer, signature: string) => boolean) | undefined;
  let clock = now;
  let serverClock = now;
  const routes = new Map<string, (init: RequestInit) => Response>();
  const reply = (method: string, path: string, value: () => unknown) => {
    routes.set(`${method} ${path}`, () => Response.json(value(), { headers: { date: new Date(serverClock).toUTCString() } }));
  };
  reply('GET', '/v1/account', () => ({ ...privateValues, object: 'account', id: account }));
  reply('POST', '/v1/payment_intents', payment);
  reply('GET', `/v1/payment_intents/${paymentIntentId}`, payment);
  reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [payment()] }));
  reply('GET', `/v1/charges/${chargeId}`, charge);
  reply('POST', '/v1/refunds', refund);
  reply('GET', '/v1/refunds', () => ({ object: 'list', has_more: false, data: [refund()] }));
  reply('GET', `/v1/refunds/${refundId}`, refund);
  reply('GET', `/v1/events/${eventId}`, event);
  const fetch = vi.fn(async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    expect(url.origin).toBe('https://api.stripe.com');
    expect(init.redirect).toBe('error');
    const respond = routes.get(`${init.method} ${url.pathname}`);
    if (!respond) throw new Error('Unexpected synthetic request');
    if (url.pathname === '/v1/payment_intents' && inbox.length > 0) {
      for (const { body, header } of inbox.splice(0)) readInbox?.(body, header);
    }
    return respond(init);
  });
  const close = vi.fn(async () => {});
  const listen = vi.fn(async (receive: (body: Buffer, signature: string) => boolean) => {
    readInbox = receive;
    return close;
  });
  const deps = { credentials: vi.fn(credentials), fetch, listen, now: () => clock, sleep: async () => {}, newRunId: () => runId };
  return {
    stateFile, calls, inbox, deps, reply, routes, close,
    start: () => runStripeTestProof(['--founder-approved-test', 'start', stateFile], deps),
    resume: () => runStripeTestProof(['--founder-approved-test', 'resume', stateFile], deps),
    advance: (ms: number) => { clock += ms; serverClock += ms; },
    advanceServerClock: (ms: number) => { serverClock += ms; },
    posts: (path: string) => calls.filter(({ url, init }) => url.pathname === path && init.method === 'POST'),
  };
}

afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function expectRedacted(value: unknown) {
  const serialized = JSON.stringify(value);
  for (const secret of [...Object.values(privateValues), account, 'attacker.example', 'authorization', 'billing_details']) {
    expect(serialized).not.toContain(secret);
  }
}

describe('Stripe founder proof offline gates', () => {
  it('imports and defaults offline and refuses other modes before reading credentials or fetching', async () => {
    const h = await harness();
    const processFetch = vi.fn(() => { throw new Error('Network disabled'); });
    vi.stubGlobal('fetch', processFetch);
    vi.resetModules();
    const imported = await import('../../src/modules/payments/stripe-test-proof');
    expect(await imported.runStripeTestProof([], h.deps)).toEqual({ status: 'offline' });
    for (const args of [['--live', 'start', h.stateFile], ['start', h.stateFile], ['--founder-approved-test', 'live', h.stateFile], ['--founder-approved-test', 'start', h.stateFile, 'extra']]) {
      expect(await runStripeTestProof(args, h.deps)).toEqual({ status: 'refused', reason: 'invalid_command' });
    }
    expect(h.deps.credentials).not.toHaveBeenCalled();
    expect(h.deps.fetch).not.toHaveBeenCalled();
    expect(h.deps.listen).not.toHaveBeenCalled();
    expect(processFetch).not.toHaveBeenCalled();
  });

  it('rejects live, restricted, malformed, or missing credentials before any transport', async () => {
    const h = await harness();
    const valid = credentials();
    for (const supplied of [
      { ...valid, key: testKey.replace('test', 'live') },
      { ...valid, key: testKey.replace(/^sk/, 'rk') },
      { ...valid, key: testKey + '\n' },
      { ...valid, key: 'sk_test_' },
      { ...valid, webhookSecret: '' },
      { ...valid, account: 'not-an-account' },
    ]) {
      h.deps.credentials.mockReturnValue(supplied);
      expect(await h.start()).toEqual({ status: 'refused', reason: 'invalid_credentials' });
    }
    expect(h.deps.fetch).not.toHaveBeenCalled();
    expect(h.deps.listen).not.toHaveBeenCalled();
  });

  it('refuses redirects and an unexpected account before starting the listener or posting', async () => {
    const h = await harness();
    h.routes.set('GET /v1/account', () => new Response(testKey, {
      status: 307, headers: { location: 'https://attacker.example/' + testKey },
    }));
    const redirected = await h.start();
    expect(redirected).toEqual({ status: 'refused', reason: 'stripe_redirect' });
    expectRedacted(redirected);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0].url.href).toBe('https://api.stripe.com/v1/account');
    h.reply('GET', '/v1/account', () => ({ object: 'account', id: 'acct_Different' }));
    expect(await h.start()).toEqual({ status: 'refused', reason: 'account_mismatch' });
    expect(h.calls).toHaveLength(2);
    expect(h.deps.listen).not.toHaveBeenCalled();
  });
});

describe('Stripe proof signed snapshots', () => {
  const verify = ({ body, header }: ReturnType<typeof signed>) =>
    verifyStripeProofEvent(body, header, webhookSecret, account, runId, now);

  it('accepts valid raw bytes and potentially multiple v1 signatures with an allowlisted result', () => {
    const proofEvent = signed(event({ account }));
    expect(verify({ ...proofEvent, header: `${proofEvent.header},v1=${'0'.repeat(64)}` })).toEqual({
      eventId, paymentIntentId, chargeId,
    });
  });

  it('rejects body tampering, invalid headers, stale and future signatures, wrong account, wrong run and live delivery', () => {
    const original = signed(event());
    expect(verify({ ...original, body: Buffer.concat([original.body, Buffer.from(' ')]) })).toBeNull();
    expect(verify({ ...original, header: original.header + ',t=1800000000' })).toBeNull();
    expect(verify(signed(event(), now - 301_000))).toBeNull();
    expect(verify(signed(event(), now + 301_000))).toBeNull();
    expect(verify(signed(event({ account: 'acct_Different' })))).toBeNull();
    expect(verify(signed(event({ livemode: true })))).toBeNull();
    expect(verify(signed(event({ data: { object: payment({ livemode: true }) } })))).toBeNull();
    expect(verify(signed(event({ data: { object: payment({ metadata: { f5_proof_run: 'different' } }) } })))).toBeNull();
  });
});

describe('Stripe proof identities and recovery with an offline transport', () => {
  it('matches replay, captured charge, actual-shaped fee/net, refund and provider event in one run', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    const result = await h.start();
    expect(result).toEqual({
      status: 'complete', runId, paymentIntentId, chargeId, sameKeyReplay: true,
      balance: { transactionId, amountMinor: 2120, feeMinor: 91, netMinor: 2029, currency: 'usd' },
      refund: { status: 'succeeded', id: refundId, amountMinor: 2120, currency: 'usd' },
      signedEvent: { status: 'verified', id: eventId, type: 'payment_intent.succeeded' },
    });
    expectRedacted(result);
    const [create, replay] = h.posts('/v1/payment_intents');
    expect(h.posts('/v1/payment_intents')).toHaveLength(2);
    const createHeaders = new Headers(create.init.headers);
    expect(createHeaders.get('idempotency-key')).toBe(`f5-proof:${runId}:charge`);
    expect(new Headers(replay.init.headers).get('idempotency-key')).toBe(createHeaders.get('idempotency-key'));
    expect(replay.init.body).toEqual(create.init.body);
    expect(Object.fromEntries(new URLSearchParams(String(create.init.body)))).toMatchObject({
      confirm: 'true', amount: '2120', currency: 'usd', payment_method: 'pm_card_visa',
      'allowed_payment_method_types[]': 'card', 'metadata[f5_proof_run]': runId,
    });
    const [createRefund] = h.posts('/v1/refunds');
    expect(new Headers(createRefund.init.headers).get('idempotency-key')).toBe(`f5-proof:${runId}:refund`);
    expect(Object.fromEntries(new URLSearchParams(String(createRefund.init.body)))).toEqual({
      charge: chargeId, amount: '2120', 'metadata[f5_proof_run]': runId,
    });
    expect(h.close).toHaveBeenCalledTimes(1);
    const journal = await readFile(h.stateFile, 'utf8');
    for (const secret of Object.values(privateValues)) expect(journal).not.toContain(secret);
    expect(await h.resume()).toEqual(result);
    expect(h.posts('/v1/payment_intents')).toHaveLength(2);
    expect(h.posts('/v1/refunds')).toHaveLength(1);
    expect(await h.start()).toEqual({ status: 'refused', reason: 'local_state' });
  });

  it('completes against the pinned Endive request contract which rejects the removed method field', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    h.reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [] }));
    h.routes.set('POST /v1/payment_intents', (init) => {
      const params = new URLSearchParams(String(init.body));
      const version = new Headers(init.headers).get('stripe-version');
      if ([...params.keys()].some((key) => key === 'payment_method_types' || key.startsWith('payment_method_types['))) {
        return Response.json({ error: { code: 'payment_method_types_no_longer_supported' } }, { status: 400 });
      }
      if (version !== '2026-11-18.endive' || params.getAll('allowed_payment_method_types[]').join(',') !== 'card') {
        return Response.json({ error: { code: 'invalid_request' } }, { status: 400 });
      }
      return Response.json(payment());
    });
    expect(await h.start()).toMatchObject({ status: 'complete', sameKeyReplay: true });
    expect(h.posts('/v1/payment_intents')).toHaveLength(2);
    expect(h.posts('/v1/refunds')).toHaveLength(1);
  });

  it('holds the original proof and cannot complete after an interrupted contradictory replay', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    let sends = 0;
    h.routes.set('POST /v1/payment_intents', () => ++sends === 1
      ? Response.json(payment())
      : Response.json({ error: privateValues }, { status: 503 }));
    expect(await h.start()).toMatchObject({
      status: 'incomplete', reason: 'replay_unconfirmed', chargeId, sameKeyReplay: false,
      refund: { status: 'succeeded', id: refundId }, signedEvent: { status: 'verified', id: eventId },
    });

    const conflict = 'ch_Conflicting';
    h.reply('POST', '/v1/payment_intents', () => payment({ latest_charge: conflict }));
    h.routes.set(`GET /v1/payment_intents/${paymentIntentId}`, () => Response.json({ error: privateValues }, { status: 503 }));
    const interrupted = await h.resume();
    const heldJournal = await readFile(h.stateFile, 'utf8');

    h.routes.delete('POST /v1/payment_intents');
    const callsBeforeLastResume = h.calls.length;
    const last = await h.resume();
    expect(last).toMatchObject({
      status: 'incomplete', reason: 'replay_mismatch', chargeId, sameKeyReplay: false,
      refund: { status: 'succeeded', id: refundId }, signedEvent: { status: 'verified', id: eventId },
    });
    expect(interrupted).toEqual(last);
    expectRedacted(last);
    expect(JSON.parse(heldJournal)).toMatchObject({
      chargeId, replayMismatch: true, conflictingReplayChargeId: conflict,
      refundStatus: 'succeeded', providerMatched: true,
    });
    expect(JSON.parse(heldJournal)).not.toHaveProperty('sameKeyReplay');
    expect(await readFile(h.stateFile, 'utf8')).toBe(heldJournal);
    expect(h.calls.slice(callsBeforeLastResume).map(({ url }) => url.pathname)).toEqual(['/v1/account']);
    expect(h.posts('/v1/refunds')).toHaveLength(1);
  });

  it('refuses contradictory retained charge IDs before taking a completed-run shortcut', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    expect(await h.start()).toMatchObject({ status: 'complete' });
    const saved = JSON.parse(await readFile(h.stateFile, 'utf8'));
    expect(saved).toMatchObject({ chargeId, replayChargeId: chargeId, sameKeyReplay: true });
    saved.replayChargeId = 'ch_Conflicting';
    const contradictory = JSON.stringify(saved);
    await writeFile(h.stateFile, contradictory, { mode: 0o600 });
    const callsBeforeResume = h.calls.length;
    expect(await h.resume()).toEqual({ status: 'refused', reason: 'local_state' });
    expect(h.calls).toHaveLength(callsBeforeResume);
    expect(await readFile(h.stateFile, 'utf8')).toBe(contradictory);
  });

  it('refuses the older request format while preserving an ambiguous run and sending no provider request', async () => {
    const h = await harness();
    const previous = JSON.stringify({ version: 1, runId, account, chargeSentAt: now }) + '\n';
    await writeFile(h.stateFile, previous, { mode: 0o600 });
    expect(await h.resume()).toEqual({ status: 'refused', reason: 'legacy_journal' });
    expect(h.calls).toHaveLength(0);
    expect(h.deps.listen).not.toHaveBeenCalled();
    expect(await readFile(h.stateFile, 'utf8')).toBe(previous);
  });

  it('stops on a live-mode response before reconciliation, replay or refund', async () => {
    const h = await harness();
    h.reply('POST', '/v1/payment_intents', () => payment({ livemode: true }));
    const result = await h.start();
    expect(result).toMatchObject({ status: 'incomplete', reason: 'charge_inconsistent', sameKeyReplay: false });
    expectRedacted(result);
    expect(await h.resume()).toMatchObject({ status: 'incomplete', reason: 'charge_inconsistent' });
    expect(h.posts('/v1/payment_intents')).toHaveLength(1);
    expect(h.posts('/v1/refunds')).toHaveLength(0);
    expect(h.calls.some(({ url }) => url.pathname.endsWith('/search'))).toBe(false);
  });

  it('does not turn a valid fixture HMAC or a different provider event into proof', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    h.reply('GET', `/v1/events/${eventId}`, () => event({ data: { object: payment({ latest_charge: 'ch_Unrelated' }) } }));
    expect(await h.start()).toMatchObject({
      status: 'incomplete', reason: 'event_unavailable', refund: { status: 'succeeded' },
      signedEvent: { status: 'pending_provider_match' },
    });
  });

  it('leaves the delayed fee and refund explicit and finishes by read-only retrieval on resume', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    h.reply('GET', `/v1/charges/${chargeId}`, () => charge({ balance_transaction: null }));
    h.reply('POST', '/v1/refunds', () => refund({ status: 'pending' }));
    h.reply('GET', `/v1/refunds/${refundId}`, () => refund({ status: 'pending' }));
    const partial = await h.start();
    expect(partial).toMatchObject({
      status: 'incomplete', reason: 'refund_pending', balance: null,
      refund: { status: 'pending', id: refundId }, signedEvent: { status: 'verified', id: eventId },
    });
    expectRedacted(partial);
    expect(h.calls.filter(({ url }) => url.pathname === `/v1/charges/${chargeId}`)).toHaveLength(3);
    h.reply('GET', `/v1/charges/${chargeId}`, charge);
    h.reply('GET', `/v1/refunds/${refundId}`, refund);
    expect(await h.resume()).toMatchObject({ status: 'complete', balance: { netMinor: 2029 }, refund: { status: 'succeeded' } });
    expect(h.posts('/v1/refunds')).toHaveLength(1);
  });

  it('rejects an incoherent balance and a refund for a different captured object', async () => {
    const h = await harness();
    h.reply('GET', `/v1/charges/${chargeId}`, () => charge({
      balance_transaction: { ...charge().balance_transaction, net: 7, source: 'ch_Unrelated' },
    }));
    h.reply('POST', '/v1/refunds', () => refund({ charge: 'ch_Unrelated' }));
    h.reply('GET', '/v1/refunds', () => ({ object: 'list', has_more: false, data: [refund({ charge: 'ch_Unrelated' })] }));
    expect(await h.start()).toMatchObject({
      status: 'incomplete', reason: 'refund_unconfirmed', balance: null, refund: { status: 'unknown' },
    });
  });

  it('records an ambiguous send before dispatch, redacts transport and HTTP errors, and reuses the original parameters', async () => {
    const h = await harness();
    h.routes.set('POST /v1/payment_intents', () => { throw new Error(JSON.stringify(privateValues)); });
    h.routes.set('GET /v1/payment_intents/search', () => Response.json({ error: privateValues }, { status: 503 }));
    const lost = await h.start();
    expect(lost).toMatchObject({ status: 'incomplete', reason: 'charge_unconfirmed', runId, refund: { status: 'not_started' } });
    expectRedacted(lost);
    const [original] = h.posts('/v1/payment_intents');
    expect(h.posts('/v1/payment_intents')).toHaveLength(1);
    expect(JSON.parse(await readFile(h.stateFile, 'utf8'))).toMatchObject({ runId, chargeSentAt: now });
    h.inbox.push(signed(event()));
    h.reply('POST', '/v1/payment_intents', payment);
    expect(await h.resume()).toMatchObject({ status: 'complete', runId });
    for (const { init } of h.posts('/v1/payment_intents')) {
      expect(new Headers(init.headers).get('idempotency-key')).toBe(new Headers(original.init.headers).get('idempotency-key'));
      expect(init.body).toEqual(original.init.body);
    }
  });

  it('after expiry reconciles the original charge and refund without dispatching either again', async () => {
    const h = await harness();
    h.inbox.push(signed(event()));
    h.routes.set('POST /v1/refunds', () => { throw new Error(JSON.stringify(privateValues)); });
    h.reply('GET', '/v1/refunds', () => ({ object: 'list', has_more: false, data: [] }));
    const lost = await h.start();
    expect(lost).toMatchObject({ status: 'incomplete', reason: 'refund_unconfirmed', sameKeyReplay: true, refund: { status: 'unknown' } });
    expectRedacted(lost);
    h.advance(24 * 60 * 60 * 1000);
    h.reply('GET', '/v1/refunds', () => ({ object: 'list', has_more: false, data: [refund()] }));
    expect(await h.resume()).toMatchObject({ status: 'complete', runId, refund: { id: refundId, status: 'succeeded' } });
    expect(h.posts('/v1/payment_intents')).toHaveLength(2);
    expect(h.posts('/v1/refunds')).toHaveLength(1);
    expect(h.calls.find(({ url }) => url.pathname === '/v1/refunds' && url.searchParams.has('charge'))?.url.searchParams.get('charge')).toBe(chargeId);
  });

  it('recovers a unique expired ambiguous charge by metadata even when the local clock has not moved', async () => {
    const h = await harness();
    h.routes.set('POST /v1/payment_intents', () => { throw new Error(testKey); });
    h.reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [] }));
    expect(await h.start()).toMatchObject({ status: 'incomplete', reason: 'charge_unconfirmed' });
    h.advanceServerClock(24 * 60 * 60 * 1000 - 60_000);
    h.reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [payment()] }));
    expect(await h.resume()).toMatchObject({
      status: 'incomplete', reason: 'replay_unconfirmed', runId, chargeId, refund: { id: refundId, status: 'succeeded' },
    });
    expect(h.posts('/v1/payment_intents')).toHaveLength(1);
  });

  it('keeps the observed replay evidence across a delayed charge lookup and expiration', async () => {
    const h = await harness();
    h.reply('GET', `/v1/payment_intents/${paymentIntentId}`, () => payment({
      status: 'processing', amount_received: 0, latest_charge: null,
    }));
    expect(await h.start()).toMatchObject({
      status: 'incomplete', reason: 'charge_pending', sameKeyReplay: true,
      chargeId: null, refund: { status: 'not_started' },
    });
    h.advanceServerClock(24 * 60 * 60 * 1000);
    h.reply('GET', `/v1/payment_intents/${paymentIntentId}`, payment);
    expect(await h.resume()).toMatchObject({
      status: 'incomplete', reason: 'event_unavailable', sameKeyReplay: true, chargeId, refund: { status: 'succeeded' },
    });
    expect(h.posts('/v1/payment_intents')).toHaveLength(2);
  });

  it('never creates a new charge based on an expired ambiguous search or hides a replay mismatch', async () => {
    const h = await harness();
    h.routes.set('POST /v1/payment_intents', () => Response.json({ error: privateValues }, { status: 500 }));
    h.reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [] }));
    expect(await h.start()).toMatchObject({ status: 'incomplete', reason: 'charge_unconfirmed' });
    h.advance(24 * 60 * 60 * 1000);
    h.reply('GET', '/v1/payment_intents/search', () => ({ object: 'search_result', has_more: false, data: [payment(), payment({ id: 'pi_Unrelated' })] }));
    const partial = await h.resume();
    expect(partial).toMatchObject({ status: 'incomplete', reason: 'charge_unconfirmed', runId });
    expect(h.posts('/v1/payment_intents')).toHaveLength(1);
    expect(h.calls.find(({ url }) => url.pathname.endsWith('/search'))?.url.searchParams.get('query')).toBe(`metadata['f5_proof_run']:'${runId}'`);
    const other = await harness();
    let first = true;
    other.reply('POST', '/v1/payment_intents', () => {
      if (first) { first = false; return payment(); }
      return payment({ id: 'pi_Unrelated' });
    });
    expect(await other.start()).toMatchObject({ status: 'incomplete', reason: 'replay_mismatch', sameKeyReplay: false });
    expect(other.posts('/v1/refunds')).toHaveLength(0);
  });
});
