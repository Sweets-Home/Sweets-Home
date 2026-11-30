import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const stripeOrigin = 'https://api.stripe.com';
const stripeVersion = '2026-11-18.endive';
// Bump the journal version whenever a persisted run's POST request or key format changes.
const journalVersion = 2;
const amountMinor = 2120;
const currency = 'usd';
const runMetadata = 'f5_proof_run';
const eventType = 'payment_intent.succeeded';
const webhookPath = '/f5-stripe-proof';
const webhookPort = 4242;
const maximumBodyBytes = 64 * 1024;
const maximumReplayAgeMs = 24 * 60 * 60 * 1000 - 60_000;
const pollAttempts = 3;
const lookupPauseMs = 1000;

function stripeId(prefix: string) {
  return z.string().regex(new RegExp(`^${prefix}_[a-zA-Z0-9]{1,128}$`));
}

function replayMatchesCapturedCharge(replayChargeId?: string, chargeId?: string) {
  return !replayChargeId || !chargeId || replayChargeId === chargeId;
}

const runIdSchema = z.uuidv4();
const accountIdSchema = stripeId('acct');
const paymentIntentIdSchema = stripeId('pi');
const chargeIdSchema = stripeId('ch');
const refundIdSchema = stripeId('re');
const eventIdSchema = stripeId('evt');
const transactionIdSchema = stripeId('txn');
const balanceSchema = z.strictObject({
  transactionId: transactionIdSchema,
  amountMinor: z.literal(amountMinor),
  currency: z.literal(currency),
  feeMinor: z.int().min(1).max(amountMinor),
  netMinor: z.int().min(0).max(amountMinor),
}).refine((balance) => balance.amountMinor === balance.feeMinor + balance.netMinor);

const journalSchema = z.strictObject({
  version: z.literal(journalVersion),
  runId: runIdSchema,
  account: accountIdSchema,
  chargeSentAt: z.int().positive().optional(),
  chargeInconsistent: z.literal(true).optional(),
  paymentIntentId: paymentIntentIdSchema.optional(),
  chargeId: chargeIdSchema.optional(),
  replayMismatch: z.literal(true).optional(),
  sameKeyReplay: z.literal(true).optional(),
  replayChargeId: chargeIdSchema.optional(),
  conflictingReplayChargeId: chargeIdSchema.optional(),
  balance: balanceSchema.optional(),
  refundSentAt: z.int().positive().optional(),
  refundId: refundIdSchema.optional(),
  refundStatus: z.enum(['pending', 'succeeded', 'failed']).optional(),
  signedEventId: eventIdSchema.optional(),
  providerMatched: z.literal(true).optional(),
}).refine((journal) =>
  (!(journal.paymentIntentId || journal.chargeInconsistent) || !!journal.chargeSentAt)
  && (!journal.chargeId || !!journal.paymentIntentId)
  && (!(journal.sameKeyReplay || journal.replayMismatch) || !!journal.paymentIntentId)
  && !(journal.sameKeyReplay && journal.replayMismatch)
  && (!journal.replayChargeId || (!!journal.sameKeyReplay
    && replayMatchesCapturedCharge(journal.replayChargeId, journal.chargeId)))
  && (!journal.conflictingReplayChargeId || !!journal.replayMismatch)
  && (!(journal.balance || journal.refundSentAt || journal.signedEventId) || !!journal.chargeId)
  && (!journal.refundId || !!journal.refundSentAt)
  && (!!journal.refundId === !!journal.refundStatus)
  && (!journal.providerMatched || !!journal.signedEventId));

type JournalState = z.infer<typeof journalSchema>;
type JsonObject = Record<string, unknown>;
type ReceiveEvent = (body: Buffer, signature: string) => boolean;
type Dependencies = {
  credentials: () => { key?: string; webhookSecret?: string; account?: string };
  fetch: (url: URL, init: RequestInit) => Promise<Response>;
  listen: (receive: ReceiveEvent) => Promise<() => Promise<void>>;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
  newRunId: () => string;
};
type Failure =
  | 'invalid_command' | 'invalid_credentials' | 'account_mismatch' | 'stripe_redirect'
  | 'stripe_unavailable' | 'stripe_time_unavailable' | 'local_state' | 'legacy_journal' | 'listener_unavailable'
  | 'charge_unconfirmed' | 'charge_pending' | 'charge_inconsistent'
  | 'replay_unconfirmed' | 'replay_mismatch' | 'balance_unavailable' | 'refund_unconfirmed'
  | 'refund_pending' | 'refund_failed' | 'event_unavailable' | 'proof_error';

class ProofFailure extends Error {
  constructor(readonly reason: Failure) { super(reason); }
}

function fail(reason: Failure): never {
  throw new ProofFailure(reason);
}

function object(value: unknown): JsonObject {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  return {};
}

function paymentIntent(value: unknown, runId: string) {
  const pi = object(value);
  if (pi.object !== 'payment_intent' || pi.livemode !== false || pi.currency !== currency
    || pi.amount !== amountMinor || object(pi.metadata)[runMetadata] !== runId
    || !paymentIntentIdSchema.safeParse(pi.id).success) return null;
  return pi;
}

function parseEvent(value: unknown, account: string, runId: string) {
  const event = object(value);
  if (event.object !== 'event' || event.type !== eventType || event.livemode !== false
    || (event.account !== undefined && event.account !== null && event.account !== account)) return null;
  const eventId = eventIdSchema.safeParse(event.id);
  const pi = paymentIntent(object(event.data).object, runId);
  if (!eventId.success || !pi || pi.status !== 'succeeded' || pi.amount_received !== amountMinor) return null;
  const chargeId = chargeIdSchema.safeParse(pi.latest_charge);
  if (!chargeId.success) return null;
  return { eventId: eventId.data, paymentIntentId: paymentIntentIdSchema.parse(pi.id), chargeId: chargeId.data };
}

export function verifyStripeProofEvent(
  body: Buffer, header: string, secret: string, account: string, runId: string, nowMs: number,
) {
  if (header.length > 8192 || body.length > maximumBodyBytes) return null;
  const parts = header.split(',').map((part) => part.trim());
  const timestamps = parts.filter((part) => part.startsWith('t='));
  if (timestamps.length !== 1 || !/^t=[0-9]{1,11}$/.test(timestamps[0])) return null;
  const timestamp = timestamps[0].slice(2);
  if (!Number.isFinite(nowMs) || Math.abs(Math.floor(nowMs / 1000) - Number(timestamp)) > 300) return null;
  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
  const valid = parts.some((part) => /^v1=[0-9a-fA-F]{64}$/.test(part)
    && timingSafeEqual(expected, Buffer.from(part.slice(3), 'hex')));
  if (!valid) return null;
  try {
    return parseEvent(JSON.parse(body.toString('utf8')), account, runId);
  } catch {
    return null;
  }
}

function validatedCredentials(deps: Dependencies) {
  const { key, webhookSecret, account } = deps.credentials();
  if (!key || !/^sk_test_[a-zA-Z0-9]{16,256}$/.test(key) || !webhookSecret
    || !/^whsec_[a-zA-Z0-9]{16,256}$/.test(webhookSecret)
    || !accountIdSchema.safeParse(account).success) fail('invalid_credentials');
  return { key, webhookSecret, account: accountIdSchema.parse(account) };
}

function createStripeClient(deps: Dependencies, key: string) {
  async function request(path: string, params = new URLSearchParams(), idempotencyKey?: string) {
    const url = new URL(path, stripeOrigin);
    if (url.origin !== stripeOrigin || url.username || url.password || !url.pathname.startsWith('/v1/')) {
      fail('stripe_redirect');
    }
    if (!idempotencyKey) url.search = params.toString();
    const headers = new Headers({ Authorization: `Bearer ${key}`, 'Stripe-Version': stripeVersion });
    if (idempotencyKey) {
      headers.set('Content-Type', 'application/x-www-form-urlencoded');
      headers.set('Idempotency-Key', idempotencyKey);
    }
    let response: Response;
    try {
      response = await deps.fetch(url, {
        method: idempotencyKey ? 'POST' : 'GET', headers, redirect: 'error', cache: 'no-store',
        body: idempotencyKey ? params.toString() : undefined,
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      fail('stripe_unavailable');
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) fail('stripe_redirect');
    if (!response.ok) fail('stripe_unavailable');
    try {
      return {
        body: object(await response.json()),
        date: Date.parse(response.headers.get('date') ?? ''),
      };
    } catch {
      fail('stripe_unavailable');
    }
  }

  const read = async (path: string, params?: URLSearchParams) => (await request(path, params)).body;
  const post = async (path: string, params: URLSearchParams, key: string) => (await request(path, params, key)).body;
  return { request, read, post };
}

type StripeClient = ReturnType<typeof createStripeClient>;

async function whenStripeAvailable<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ProofFailure && error.reason === 'stripe_unavailable') return null;
    throw error;
  }
}

async function persistState(path: string, state: JournalState) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(journalSchema.parse(state)) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    fail('local_state');
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

async function startJournal(path: string, account: string, newRunId: () => string) {
  try {
    const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing) fail('local_state');
    const started = journalSchema.parse({ version: journalVersion, runId: newRunId(), account });
    await persistState(path, started);
    return started;
  } catch {
    fail('local_state');
  }
}

async function readJournal(path: string, account: string) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size > 8192 || (stat.mode & 0o077) !== 0) fail('local_state');
    const raw = object(JSON.parse(await readFile(path, 'utf8')));
    if (raw.version === 1) fail('legacy_journal');
    const saved = journalSchema.parse(raw);
    if (saved.account !== account) fail('account_mismatch');
    return saved;
  } catch (error) {
    if (error instanceof ProofFailure) throw error;
    fail('local_state');
  }
}

type Save = (patch: Partial<JournalState>) => Promise<void>;

function inReplayWindow(sentAt: number, now: number) {
  const elapsed = now - sentAt;
  return elapsed >= 0 && elapsed < maximumReplayAgeMs;
}

function chargeParams(runId: string) {
  return new URLSearchParams({
    amount: String(amountMinor), currency, payment_method: 'pm_card_visa',
    'allowed_payment_method_types[]': 'card', confirm: 'true', capture_method: 'automatic',
    [`metadata[${runMetadata}]`]: runId,
  });
}

async function findOriginalPayment(client: StripeClient, runId: string) {
  const query = new URLSearchParams({ query: `metadata['${runMetadata}']:'${runId}'`, limit: '2' });
  const matches = await whenStripeAvailable(() => client.read('/v1/payment_intents/search', query));
  if (matches?.object !== 'search_result' || matches.has_more !== false
    || !Array.isArray(matches.data) || matches.data.length !== 1) return null;
  return paymentIntent(matches.data[0], runId);
}

async function observeCharge(client: StripeClient, state: JournalState, save: Save, time: () => number, deps: Dependencies) {
  const { runId } = state;
  const send = () => client.post('/v1/payment_intents', chargeParams(runId), `f5-proof:${runId}:charge`);
  let paymentId = state.paymentIntentId;
  const sentAt = state.chargeSentAt ?? time();
  if (!paymentId) {
    if (!state.chargeSentAt) await save({ chargeSentAt: sentAt });
    const response = inReplayWindow(sentAt, time()) ? await whenStripeAvailable(send) : null;
    const accepted = paymentIntent(response, runId);
    if (response && !accepted) {
      await save({ chargeInconsistent: true });
      fail('charge_inconsistent');
    }
    const pi = accepted ?? await findOriginalPayment(client, runId);
    if (!pi) fail('charge_unconfirmed');
    paymentId = paymentIntentIdSchema.parse(pi.id);
    await save({ paymentIntentId: paymentId });
  }

  let replayChargeId = state.replayChargeId;
  if (!state.sameKeyReplay && inReplayWindow(sentAt, time())) {
    const response = await whenStripeAvailable(send);
    if (response) {
      const replay = paymentIntent(response, runId);
      const replayId = chargeIdSchema.nullable().safeParse(replay?.latest_charge);
      if (!replay || replay.id !== paymentId || !replayId.success) {
        await save({ replayMismatch: true });
        fail('replay_mismatch');
      }
      replayChargeId = replayId.data ?? undefined;
      if (!replayMatchesCapturedCharge(replayChargeId, state.chargeId)) {
        await save({ replayMismatch: true, conflictingReplayChargeId: replayChargeId });
        fail('replay_mismatch');
      }
      await save({ sameKeyReplay: true, replayChargeId });
    }
  }

  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    const path = `/v1/payment_intents/${paymentId}`;
    const response = await whenStripeAvailable(() => client.read(path));
    const pi = paymentIntent(response, runId);
    if (response && (!pi || pi.id !== paymentId)) {
      await save({ chargeInconsistent: true });
      fail('charge_inconsistent');
    }
    if (pi?.status === 'succeeded') {
      const charge = chargeIdSchema.safeParse(pi.latest_charge);
      if (!charge.success || pi.amount_received !== amountMinor || (state.chargeId && state.chargeId !== charge.data)) {
        await save({ chargeInconsistent: true });
        fail('charge_inconsistent');
      }
      if (!replayMatchesCapturedCharge(replayChargeId, charge.data)) {
        await save({
          replayMismatch: true, conflictingReplayChargeId: replayChargeId,
          sameKeyReplay: undefined, replayChargeId: undefined,
        });
        fail('replay_mismatch');
      }
      await save({ chargeId: charge.data });
      return { paymentIntentId: paymentId, chargeId: charge.data };
    }
    if (pi && pi.status !== 'processing') fail('charge_unconfirmed');
    if (attempt + 1 < pollAttempts) await deps.sleep(lookupPauseMs);
  }
  fail('charge_pending');
}

function capturedCharge(value: JsonObject, ids: { chargeId: string; paymentIntentId: string }) {
  return value.object === 'charge' && value.id === ids.chargeId && value.payment_intent === ids.paymentIntentId
    && value.livemode === false && value.currency === currency && value.status === 'succeeded'
    && value.amount === amountMinor && value.amount_captured === amountMinor
    && value.captured === true && value.paid === true && z.int().min(0).max(amountMinor).safeParse(value.amount_refunded).success;
}

async function observeBalance(
  client: StripeClient, ids: { chargeId: string; paymentIntentId: string }, state: JournalState, save: Save, deps: Dependencies,
) {
  const params = new URLSearchParams({ 'expand[]': 'balance_transaction' });
  let amountRefunded: number | undefined;
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    const charge = await whenStripeAvailable(() => client.read(`/v1/charges/${ids.chargeId}`, params));
    if (charge) {
      if (!capturedCharge(charge, ids)) {
        await save({ chargeInconsistent: true });
        fail('charge_inconsistent');
      }
      amountRefunded = z.number().parse(charge.amount_refunded);
      if (state.balance) return amountRefunded;
      const bt = object(charge.balance_transaction);
      const balance = balanceSchema.safeParse({
        transactionId: bt.id, amountMinor: bt.amount, currency: bt.currency, feeMinor: bt.fee, netMinor: bt.net,
      });
      if (balance.success && bt.object === 'balance_transaction' && bt.source === ids.chargeId) {
        await save({ balance: balance.data });
        return amountRefunded;
      }
    }
    if (attempt + 1 < pollAttempts) await deps.sleep(lookupPauseMs);
  }
  if (amountRefunded === undefined) fail('charge_unconfirmed');
  return amountRefunded;
}

function matchedRefund(value: unknown, state: JournalState) {
  const refund = object(value);
  if (refund.object !== 'refund' || (refund.livemode !== undefined && refund.livemode !== false)
    || refund.charge !== state.chargeId || refund.payment_intent !== state.paymentIntentId
    || refund.currency !== currency || refund.amount !== amountMinor
    || object(refund.metadata)[runMetadata] !== state.runId) return null;
  const id = refundIdSchema.safeParse(refund.id);
  if (!id.success || (state.refundId && state.refundId !== id.data)) return null;
  switch (refund.status) {
    case 'pending':
    case 'requires_action':
      return { refundId: id.data, refundStatus: 'pending' } as const;
    case 'succeeded':
      return { refundId: id.data, refundStatus: 'succeeded' } as const;
    case 'failed':
    case 'canceled':
      return { refundId: id.data, refundStatus: 'failed' } as const;
    default:
      return null;
  }
}

async function findOriginalRefund(client: StripeClient, state: JournalState, chargeId: string) {
  const params = new URLSearchParams({ charge: chargeId, limit: '100' });
  const matches = await whenStripeAvailable(() => client.read('/v1/refunds', params));
  if (matches?.object !== 'list' || matches.has_more !== false || !Array.isArray(matches.data)) return null;
  const found = matches.data.filter((refund) => object(object(refund).metadata)[runMetadata] === state.runId);
  return found.length === 1 ? matchedRefund(found[0], state) : null;
}

async function observeRefund(
  client: StripeClient, chargeId: string, amountRefunded: number, state: JournalState,
  save: Save, time: () => number, deps: Dependencies,
) {
  if (state.refundStatus === 'succeeded' || state.refundStatus === 'failed') return;
  let refundId = state.refundId;
  if (!refundId) {
    const sentAt = state.refundSentAt ?? time();
    if (!state.refundSentAt) {
      if (amountRefunded !== 0) fail('refund_unconfirmed');
      await save({ refundSentAt: sentAt });
    }
    const params = new URLSearchParams({ charge: chargeId, amount: String(amountMinor), [`metadata[${runMetadata}]`]: state.runId });
    let refund = state.refundSentAt ? await findOriginalRefund(client, state, chargeId) : null;
    if (!refund && amountRefunded === 0 && inReplayWindow(sentAt, time())) {
      const response = await whenStripeAvailable(() => client.post('/v1/refunds', params, `f5-proof:${state.runId}:refund`));
      refund = matchedRefund(response, state) ?? await findOriginalRefund(client, state, chargeId);
    }
    if (!refund) fail('refund_unconfirmed');
    await save(refund);
    if (refund.refundStatus !== 'pending') return;
    refundId = refund.refundId;
  }
  for (let attempt = 0; attempt < pollAttempts; attempt++) {
    const response = await whenStripeAvailable(() => client.read(`/v1/refunds/${refundId}`));
    const refund = matchedRefund(response, { ...state, refundId });
    if (response && !refund) fail('refund_unconfirmed');
    if (refund && refund.refundStatus !== 'pending') {
      await save(refund);
      return;
    }
    if (attempt + 1 < pollAttempts) await deps.sleep(lookupPauseMs);
  }
}

type SignedEvent = NonNullable<ReturnType<typeof parseEvent>>;

async function observeEvent(
  client: StripeClient, state: JournalState, save: Save, mailbox: ReadonlyMap<string, SignedEvent>,
  deps: Dependencies, attempts: number,
) {
  if (state.providerMatched) return;
  const candidates = new Set(state.signedEventId ? [state.signedEventId] : []);
  for (let attempt = 0; attempt < attempts; attempt++) {
    for (const event of mailbox.values()) {
      if (event.paymentIntentId === state.paymentIntentId && event.chargeId === state.chargeId) candidates.add(event.eventId);
    }
    if (!state.signedEventId && candidates.size === 1) {
      const signedEventId = [...candidates][0];
      await save({ signedEventId });
    }
    if (candidates.size === 1) {
      const eventId = [...candidates][0];
      const fromApi = await whenStripeAvailable(() => client.read(`/v1/events/${eventId}`));
      const event = parseEvent(fromApi, state.account, state.runId);
      if (event?.eventId === eventId && event.paymentIntentId === state.paymentIntentId && event.chargeId === state.chargeId) {
        await save({ signedEventId: eventId, providerMatched: true });
        return;
      }
    }
    if (attempt + 1 < attempts) await deps.sleep(lookupPauseMs);
  }
}

function summarize(state: JournalState, reason = unfinished(state)) {
  const refundStatus = state.refundStatus ?? (state.refundSentAt ? 'unknown' : 'not_started');
  const signedEvent = state.providerMatched
    ? { status: 'verified', id: state.signedEventId, type: eventType }
    : { status: state.signedEventId ? 'pending_provider_match' : 'pending_signature' };
  return {
    ...(reason ? { status: 'incomplete', reason } : { status: 'complete' }),
    runId: state.runId,
    paymentIntentId: state.paymentIntentId ?? null,
    chargeId: state.chargeId ?? null,
    sameKeyReplay: !!state.sameKeyReplay,
    balance: state.balance ?? null,
    refund: state.refundId
      ? { status: refundStatus, id: state.refundId, amountMinor, currency }
      : { status: refundStatus },
    signedEvent,
  };
}

function unfinished(state: JournalState): Failure | undefined {
  if (state.replayMismatch || !replayMatchesCapturedCharge(state.replayChargeId, state.chargeId)) return 'replay_mismatch';
  if (state.chargeInconsistent) return 'charge_inconsistent';
  if (!state.paymentIntentId || !state.chargeId) return 'charge_unconfirmed';
  if (state.refundStatus === 'pending') return 'refund_pending';
  if (state.refundStatus === 'failed') return 'refund_failed';
  if (state.refundStatus !== 'succeeded') return 'refund_unconfirmed';
  if (!state.sameKeyReplay) return 'replay_unconfirmed';
  if (!state.balance) return 'balance_unavailable';
  if (!state.providerMatched) return 'event_unavailable';
  return undefined;
}

export async function runStripeTestProof(args: string[], deps: Dependencies) {
  if (args.length === 0) return { status: 'offline' };
  const [approval, mode, file] = args;
  if (args.length !== 3 || approval !== '--founder-approved-test'
    || (mode !== 'start' && mode !== 'resume') || !file || file.startsWith('-')) {
    return { status: 'refused', reason: 'invalid_command' };
  }

  const path = resolve(file);
  const lock = `${path}.lock`;
  let state: JournalState | undefined;
  let locked = false;
  let closeListener: (() => Promise<void>) | undefined;
  try {
    const credentials = validatedCredentials(deps);
    try {
      await mkdir(lock, { mode: 0o700 });
      locked = true;
    } catch {
      fail('local_state');
    }
    const resumed = mode === 'resume' ? await readJournal(path, credentials.account) : null;
    const client = createStripeClient(deps, credentials.key);
    const { body: account, date } = await client.request('/v1/account');
    const accountObservedAt = deps.now();
    if (account.object !== 'account' || account.id !== credentials.account) fail('account_mismatch');
    // Stripe's HTTPS response clock bounds retention across invocations, even if the local clock changed.
    if (!Number.isSafeInteger(date) || date <= 0) fail('stripe_time_unavailable');
    const time = () => {
      const elapsed = deps.now() - accountObservedAt;
      if (!Number.isSafeInteger(elapsed) || elapsed < 0) fail('stripe_time_unavailable');
      return date + elapsed;
    };

    state = resumed ?? await startJournal(path, credentials.account, deps.newRunId);
    const save: Save = async (patch) => {
      const next = { ...state!, ...patch };
      await persistState(path, next);
      state = next;
    };

    const gap = unfinished(state);
    if (!gap || gap === 'replay_mismatch' || gap === 'charge_inconsistent') return summarize(state, gap);

    const mailbox = new Map<string, SignedEvent>();
    const runId = state.runId;
    if (!state.providerMatched) {
      try {
        closeListener = await deps.listen((raw, signature) => {
          const event = verifyStripeProofEvent(raw, signature, credentials.webhookSecret, credentials.account, runId, deps.now());
          if (!event || (mailbox.size >= 8 && !mailbox.has(event.eventId))) return false;
          mailbox.set(event.eventId, event);
          return true;
        });
      } catch {
        fail('listener_unavailable');
      }
    }

    const ids = await observeCharge(client, state, save, time, deps);
    await observeEvent(client, state, save, mailbox, deps, 1);
    const amountRefunded = await observeBalance(client, ids, state, save, deps);
    try {
      await observeRefund(client, ids.chargeId, amountRefunded, state, save, time, deps);
    } finally {
      await observeEvent(client, state, save, mailbox, deps, pollAttempts);
    }
    return summarize(state);
  } catch (error) {
    const reason = error instanceof ProofFailure ? error.reason : 'proof_error';
    return state ? summarize(state, reason) : { status: 'refused', reason };
  } finally {
    if (closeListener) await closeListener().catch(() => {});
    if (locked) await rmdir(lock).catch(() => {});
  }
}

async function listenOnLoopback(receive: ReceiveEvent) {
  const server = createServer({
    maxHeaderSize: 8192, headersTimeout: 4000, requestTimeout: 5000, connectionsCheckingInterval: 500,
  }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== webhookPath) {
      response.writeHead(404).end();
      return;
    }
    const signature = request.headers['stripe-signature'];
    if (typeof signature !== 'string') {
      response.writeHead(400).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maximumBodyBytes) {
          request.destroy();
          return;
        }
        chunks.push(chunk);
      }
      response.writeHead(receive(Buffer.concat(chunks), signature) ? 204 : 400).end();
    } catch {
      response.destroy();
    }
  });
  await new Promise<void>((ready, reject) => {
    server.once('error', reject);
    server.listen(webhookPort, '127.0.0.1', ready);
  });
  return () => new Promise<void>((closed) => {
    server.close(() => closed());
    server.closeAllConnections();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await runStripeTestProof(process.argv.slice(2), {
    credentials: () => {
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') fail('invalid_credentials');
      return {
        key: process.env.STRIPE_TEST_PROOF_KEY,
        webhookSecret: process.env.STRIPE_TEST_PROOF_WEBHOOK_SECRET,
        account: process.env.STRIPE_TEST_PROOF_ACCOUNT,
      };
    },
    fetch: (url, init) => fetch(url, init),
    listen: listenOnLoopback,
    now: Date.now,
    sleep,
    newRunId: randomUUID,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = result.status === 'offline' || result.status === 'complete' ? 0 : result.status === 'refused' ? 2 : 1;
}
