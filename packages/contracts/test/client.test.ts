import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient, fixtureIntent, fixtureNeedsAttention, fixtureOffer, fixtureProcessing, pollCheckoutReceipt } from '../src';

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('createApiClient', () => {
  it('adds bearer authentication and idempotency keys to writes, and keeps reads free of write headers', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, { now: '2026-12-07T15:00:00.000Z' }));
    const client = createApiClient({
      baseUrl: 'http://api.test/', getToken: () => 'token', fetchImpl, newKey: () => 'test-key',
    });
    await client.dev.advanceClock(1000);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, 'http://api.test/v1/dev/clock/advance', {
      method: 'POST',
      headers: { accept: 'application/json', authorization: 'Bearer token', 'idempotency-key': 'test-key', 'content-type': 'application/json' },
      body: '{"ms":1000}',
    });
    await client.dev.clock();
    expect(fetchImpl).toHaveBeenNthCalledWith(2, 'http://api.test/v1/dev/clock', {
      method: 'GET', headers: { accept: 'application/json', authorization: 'Bearer token' },
    });
  });

  it('sends the supplied checkout key and finds recent checkouts by digest', async () => {
    const result = fixtureIntent();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(201, result))
      .mockResolvedValueOnce(json(200, { matches: [result], since: result.createdAt, serverNow: result.createdAt }));
    const newKey = vi.fn(() => 'unused-key');
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl, newKey });
    const { offerId, digest } = fixtureOffer();
    const body = { clientIntentId: result.clientIntentId, marketId: result.marketId, basketDigest: result.basketDigest, offers: [{ offerId, digest }] };
    expect(await client.checkout(body, { idempotencyKey: 'original-key' })).toEqual(result);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({
      headers: { 'idempotency-key': 'original-key' }, body: JSON.stringify(body),
    });
    expect(newKey).not.toHaveBeenCalled();

    expect((await client.recentIntents(result.basketDigest)).matches).toEqual([result]);
    expect(fetchImpl.mock.calls[1][0]).toBe(`http://api.test/v1/checkout-intents/recent?digest=${result.basketDigest}`);
  });

  it('preserves structured API errors, and handles non-JSON and failed requests', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(409, { error: { code: 'insufficient_stock', messageKey: 'errors.insufficient_stock', available: 0 } }))
      .mockResolvedValueOnce(new Response('proxy outage', { status: 502 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl });
    const failure = await client.discovery('m1').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: 'insufficient_stock', details: { available: 0 } });
    await expect(client.health()).rejects.toMatchObject({ status: 502, code: 'internal_error' });
    await expect(client.health()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  });

  it('projects only the owned maker identity and preserves typed transport denials', async () => {
    const id = '00000000-0000-4000-8000-000000000001';
    const personId = '00000000-0000-4000-8000-000000000002';
    const marketId = '00000000-0000-4000-8000-000000000003';
    const denial = new ApiError(401, 'unauthenticated');
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(200, { id, personId, marketId, kitchenAddress: { line1: 'Private' } }))
      .mockRejectedValueOnce(denial);
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => 'token', fetchImpl });
    await expect(client.ownedMaker()).resolves.toEqual({ id, personId, marketId });
    expect(fetchImpl).toHaveBeenCalledWith('http://api.test/v1/makers/me', expect.objectContaining({
      method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer token' }),
    }));
    await expect(client.me()).rejects.toBe(denial);
  });

  it('validates successes instead of passing unchecked data to callers', async () => {
    const client = createApiClient({
      baseUrl: 'http://api.test', getToken: () => null,
      fetchImpl: async () => json(200, { status: 'ok', build: 42, environment: 'test' }),
    });
    await expect(client.health()).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('follows the processing lookup and stops on needs_attention', async () => {
    const receipt = fixtureProcessing();
    const terminal = fixtureNeedsAttention();
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, terminal));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => 'token', fetchImpl });
    const result = await pollCheckoutReceipt(client, receipt);
    expect(result).toEqual(terminal);
    expect(fetchImpl.mock.calls[0][0]).toBe(`http://api.test${receipt.lookup}`);
    expect(await pollCheckoutReceipt(client, result)).toBe(result);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retains the lookup and claim when the next processing view omits them', async () => {
    const processing = fixtureProcessing();
    const receipt = { ...processing, claimedBy: processing.clientIntentId };
    const { lookup: _lookup, ...view } = processing;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(200, view))
      .mockResolvedValueOnce(json(200, { ...processing, status: 'complete', pendingMakers: [] }));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl });
    const nextReceipt = await pollCheckoutReceipt(client, receipt);
    expect(nextReceipt).toMatchObject({ lookup: receipt.lookup, claimedBy: receipt.claimedBy });
    expect(await pollCheckoutReceipt(client, nextReceipt)).toMatchObject({ status: 'complete', claimedBy: receipt.claimedBy });
    expect(fetchImpl.mock.calls[1][0]).toBe(fetchImpl.mock.calls[0][0]);
  });

  it.each([
    '//example.test/intent',
    '/health',
    '/v1/checkout-intents/someone-elses-intent',
    '/v1/checkout-intents/../health',
  ])('refuses the unrelated receipt lookup %s before requesting a bearer token', async (lookup) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const getToken = vi.fn(() => 'token');
    const client = createApiClient({ baseUrl: 'http://api.test', getToken, fetchImpl });
    await expect(pollCheckoutReceipt(client, fixtureProcessing({ lookup }))).rejects.toMatchObject({
      code: 'invalid_checkout_lookup',
    });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects a receipt ID that names the recent-intents endpoint', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const getToken = vi.fn(() => 'token');
    const client = createApiClient({ baseUrl: 'http://api.test', getToken, fetchImpl });
    const receipt = fixtureProcessing({ clientIntentId: 'recent', lookup: '/v1/checkout-intents/recent' });

    await expect(pollCheckoutReceipt(client, receipt)).rejects.toMatchObject({ code: 'invalid_checkout_lookup' });
    expect(getToken).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    { sessionId: 'another-session' },
    { basketDigest: 'f'.repeat(64) },
    { paymentMethodRef: 'pm_unrelated' },
  ])('rejects a same-ID receipt whose immutable purchase values differ (%#)', async (patch) => {
    const receipt = fixtureProcessing();
    const fetchImpl = vi.fn<typeof fetch>(async () => json(200, { ...fixtureNeedsAttention(), ...patch }));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => 'token', fetchImpl });

    await expect(pollCheckoutReceipt(client, receipt)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(receipt.status).toBe('processing');
  });

  it('rejects a different intent from the expected route and can still poll the original receipt', async () => {
    const receipt = fixtureProcessing();
    const answer = fixtureNeedsAttention();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(200, fixtureIntent({ clientIntentId: 'other-intent' })))
      .mockResolvedValueOnce(json(200, answer));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => 'token', fetchImpl });

    await expect(pollCheckoutReceipt(client, receipt)).rejects.toMatchObject({ code: 'checkout_identity_mismatch' });
    expect(receipt.status).toBe('processing');
    expect(await pollCheckoutReceipt(client, receipt)).toEqual(answer);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `http://api.test${receipt.lookup}`, `http://api.test${receipt.lookup}`,
    ]);
  });
});
