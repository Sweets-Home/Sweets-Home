import { expect, it, vi } from 'vitest';
import { createApiClient, PayoutRunTarget, QueuedPayoutRun, ScheduledPayoutRun } from '../src';

// Synthetic #205 pilot receipt. Neither a seal nor an initial queue entry proves a transfer.
const marketId = '00000000-0000-4000-8000-000000000101';
const makerId = '00000000-0000-4000-8000-000000000501';
const batchId = '00000000-0000-4000-8000-000000000901';
const other = '00000000-0000-4000-8000-000000000999';
const runDate = '2026-12-16';
const cutoffAt = '2026-12-16T05:00:00.000Z';
const runAt = '2026-12-16T14:00:00.000Z';
const timezone = 'America/New_York';
const preview = { makerId, marketId, currency: 'USD', runDate, netMinor: 4160, cutoffAt, runAt } as const;
const target = { ...preview, timezone };
const scheduled = { ...preview, batchId, state: 'scheduled', scheduledAt: cutoffAt } as const;
const queued = { ...scheduled, state: 'queued', attemptId: batchId, queuedAt: '2026-12-16T14:01:00.000Z' } as const;
const sealKey = { idempotencyKey: 'pilot-schedule-01' };
const startKey = { idempotencyKey: 'pilot-start-01' };

function setup(token: string | null = 'synthetic') {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const newKey = vi.fn(() => 'unexpected');
  const checkResponse = vi.fn();
  const { ops } = createApiClient({ baseUrl: 'https://example.test/', getToken: () => token, fetchImpl: fetch, newKey, checkResponse });
  const reply = (value: unknown, status = 200) => fetch.mockResolvedValueOnce(Response.json(value, { status }));
  return { ops, fetch, reply, newKey, checkResponse };
}

it('sends only the three server fields and separates scheduled and queued Finance receipts', async () => {
  const { ops, fetch, reply, newKey, checkResponse } = setup();
  reply(scheduled);
  const seal = await ops.schedulePayoutRun(target, sealKey);
  expect(seal).toEqual(scheduled);
  reply(queued, 202);
  const result = await ops.startPayoutRun({ ...seal, timezone }, startKey);
  expect(result.attemptId).toBe(seal.batchId);
  expect(result).toEqual(queued);
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [index, action, key] of [[0, 'schedule', sealKey], [1, 'start', startKey]] as const) {
    const [url, init] = fetch.mock.calls[index];
    expect(url).toBe('https://example.test/v1/ops/payout-runs');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ makerId, runDate, action });
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic');
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(key.idempotencyKey);
  }
  expect(checkResponse.mock.calls).toEqual([[{ status: 200, authenticated: true }], [{ status: 202, authenticated: true }]]);
  expect(newKey).not.toHaveBeenCalled();
});

it('supports a single start at the inclusive run instant and millisecond receipt times', async () => {
  const { ops, reply } = setup();
  const exact = { ...queued, scheduledAt: runAt, queuedAt: runAt };
  reply(exact, 202);
  expect(await ops.startPayoutRun(target, startKey)).toEqual(exact);
  const later = { ...scheduled, scheduledAt: '2026-12-16T13:59:59.999Z' };
  reply(later);
  expect(await ops.schedulePayoutRun(target, sealKey)).toEqual(later);
});

it('binds the market-local date independently from the UTC date', async () => {
  const { ops, reply } = setup();
  const late = { ...scheduled, runAt: '2026-12-17T03:30:00.000Z' };
  reply(late);
  expect(await ops.schedulePayoutRun({ ...target, runAt: late.runAt }, sealKey)).toEqual(late);
  expect(PayoutRunTarget.safeParse({ ...target, runAt: late.runAt, timezone: 'UTC' }).success).toBe(false);
});

it('rejects untrusted fields, invalid dates, unsafe amounts, missing authentication or unusable keys before transport', async () => {
  const { ops, fetch, newKey } = setup();
  for (const patch of [
    { marketId: 'wrong' }, { makerId: null }, { currency: 'EUR' }, { timezone: 'invalid/zone' },
    { runDate: '2026-02-30' }, { runDate: '0000-01-01' }, { runDate: '2026-12-17' }, { cutoffAt: runAt },
    { netMinor: 0 }, { netMinor: -1 }, { netMinor: 1.5 }, { netMinor: 2 ** 53 }, { action: 'start' },
    { grantId: other }, { account: 'override' }, { attemptId: other }, { batchId: other },
  ]) {
    const input = { ...target, ...patch } as typeof target;
    await expect(ops.schedulePayoutRun(input, sealKey)).rejects.toMatchObject({ status: 422, code: 'invalid_request' });
    await expect(ops.startPayoutRun(input, startKey)).rejects.toMatchObject({ status: 422, code: 'invalid_request' });
  }
  await expect(ops.startPayoutRun({ ...queued, timezone } as never, startKey)).rejects.toMatchObject({ code: 'invalid_request' });
  for (const key of [undefined, 'short', ' leading-key', 'invalid,key', 'x'.repeat(201), 'control\nkey']) {
    await expect(ops.schedulePayoutRun(target, { idempotencyKey: key! })).rejects.toMatchObject({ code: 'idempotency_key_required' });
  }
  await expect(ops.startPayoutRun(target, undefined!)).rejects.toMatchObject({ code: 'idempotency_key_required' });
  expect(fetch).not.toHaveBeenCalled();
  expect(newKey).not.toHaveBeenCalled();
  const signedOut = setup(null);
  await expect(signedOut.ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });
  expect(signedOut.fetch).not.toHaveBeenCalled();
});

it('checks identity, amount and the reviewed window even on a successful response', async () => {
  const { ops, reply } = setup();
  for (const patch of [{ makerId: other }, { marketId: other }, { runDate: '2026-12-17' }, { netMinor: 4159 },
    { cutoffAt: '2026-12-15T05:00:00.000Z' }, { runAt: '2026-12-16T13:00:00.000Z' }]) {
    reply({ ...scheduled, ...patch });
    await expect(ops.schedulePayoutRun(target, sealKey)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ ...queued, ...patch }, 202);
    await expect(ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  }
  for (const patch of [{ batchId: other, attemptId: other }, { scheduledAt: runAt }]) {
    reply({ ...queued, ...patch }, 202);
    await expect(ops.startPayoutRun({ ...scheduled, timezone }, startKey)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  }
});

it('requires exact status, state, initial attempt proof and timestamps without settlement fields', async () => {
  const { ops, reply } = setup();
  for (const patch of [
    { netMinor: 0 }, { netMinor: 2 ** 53 }, { netMinor: 4.16 }, { currency: 'EUR' }, { batchId: 'external' },
    { cutoffAt: runAt, scheduledAt: runAt }, { scheduledAt: '2026-12-16T04:59:59.999Z' },
    { scheduledAt: '2026-12-16T14:00:00.001Z' }, { runAt: '2026-12-16T14:00:00Z' },
    { state: 'paid' }, { providerRef: 'foreign' }, { bankArrivalAt: runAt },
  ]) {
    expect(ScheduledPayoutRun.safeParse({ ...scheduled, ...patch }).success).toBe(false);
    expect(QueuedPayoutRun.safeParse({ ...queued, ...patch }).success).toBe(false);
  }
  for (const patch of [{ attemptId: other }, { attemptId: undefined }, { queuedAt: undefined },
    { queuedAt: '2026-12-16T13:59:59.999Z' }, { queuedAt: 'bad' }, { replaces: other }]) {
    reply({ ...queued, ...patch }, 202);
    await expect(ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ status: 0, code: 'invalid_response' });
  }
  for (const [body, status] of [[scheduled, 202], [queued, 200], [{ ...scheduled, attemptId: batchId }, 200]] as const) {
    reply(body, status);
    await expect(ops.schedulePayoutRun(target, sealKey)).rejects.toMatchObject({ status: 0, code: 'invalid_response' });
  }
  for (const [body, status] of [[scheduled, 202], [queued, 200]] as const) {
    reply(body, status);
    await expect(ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ status: 0, code: 'invalid_response' });
  }
});

it('keeps the original key for caller-driven recovery and surfaces refusals without a fallback command', async () => {
  const { ops, reply, fetch, newKey } = setup();
  fetch.mockRejectedValueOnce(new Error('lost response'));
  await expect(ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ status: 0, code: 'network_error' });
  expect(fetch).toHaveBeenCalledTimes(1);
  reply(queued, 202);
  expect(await ops.startPayoutRun(target, startKey)).toEqual(queued);
  for (const [code, status] of [['payout_not_due', 409], ['payout_run_not_found', 404], ['payout_run_unavailable', 503]] as const) {
    reply({ error: { code } }, status);
    await expect(ops.startPayoutRun(target, startKey)).rejects.toMatchObject({ status, code });
  }
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(startKey.idempotencyKey);
    expect(JSON.parse(String(init?.body))).toEqual({ makerId, runDate, action: 'start' });
  }
  expect(newKey).not.toHaveBeenCalled();
});
