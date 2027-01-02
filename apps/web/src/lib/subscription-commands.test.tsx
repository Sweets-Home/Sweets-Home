import { ApiError, createApiClient, subscriptionFixtures as f } from '@sah/contracts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { recoveryStore, useSubscriptionCommand } from './subscription-commands';

const scope = 'test-scope';
const actorId = f.admin.actorId;
const Command = z.strictObject({ kind: z.literal('save'), text: z.string() });
type Command = z.infer<typeof Command>;
const command: Command = { kind: 'save', text: 'first' };
const lost = new ApiError(0, 'network_error');

/** A minimal Web Locks stand-in shared by every hook, as one origin shares the real one. */
function locks() {
  const held = new Set<string>();
  return { request: async (name: string, options: { ifAvailable: boolean }, work: (lock: object | null) => Promise<unknown>) => {
    expect(options.ifAvailable).toBe(true);
    if (held.has(name)) return work(null);
    held.add(name);
    try { return await work({ name }); } finally { held.delete(name); }
  } };
}
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { locks: locks() }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const tab = (send: (command: Command, key: string) => Promise<unknown>, actor: string | null = actorId, slot?: 'stop') =>
  renderHook(({ who }) => useSubscriptionCommand({ scope, actorId: who, schema: Command, send, slot }), { initialProps: { who: actor } });

it('records the command before it is sent and removes it after a definite answer', async () => {
  const send = vi.fn(async (_: Command, key: string) => {
    expect(localStorage.length).toBe(1);
    expect(localStorage.getItem(localStorage.key(0)!)).toContain(key);
    return 'ok';
  });
  const { result } = tab(send);
  let reply;
  await act(async () => { reply = await result.current.submit(command); });
  expect(reply).toEqual({ status: 'done', result: 'ok' });
  expect(result.current.pending).toBeNull();
  expect(localStorage.length).toBe(0);
});

it.each([
  ['a lost reply', lost], ['a server failure', new ApiError(500, 'internal_error')],
  ['an ended session', new ApiError(401, 'unauthenticated')], ['an unknown outcome', new ApiError(409, 'subscription_unknown')],
  ['a pending outcome', new ApiError(409, 'subscription_pending')], ['a reconciliation hold', new ApiError(409, 'subscription_reconcile')],
])('keeps the exact command and key after %s', async (_, error) => {
  const send = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce('ok');
  const { result } = tab(send);
  await act(async () => { expect(await result.current.submit(command)).toMatchObject({ status: 'unconfirmed' }); });
  expect(result.current.pending).toEqual(command);
  await act(async () => { expect(await result.current.submit({ ...command, text: 'second' })).toEqual({ status: 'blocked' }); });
  expect(send).toHaveBeenCalledTimes(1);
  await act(async () => { expect(await result.current.replay()).toEqual({ status: 'done', result: 'ok' }); });
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
});

it.each([[403, 'forbidden'], [404, 'not_found'], [409, 'offer_version_changed'], [422, 'invalid_request']])(
  'releases the command after a definite %s', async (status, code) => {
    const { result } = tab(vi.fn().mockRejectedValue(new ApiError(status, code)));
    await act(async () => { expect(await result.current.submit(command)).toMatchObject({ status: 'rejected', error: { code } }); });
    expect(result.current.pending).toBeNull();
  });

it('keeps an unconfirmed command when a replay is refused for want of a fresh read', async () => {
  const send = vi.fn().mockRejectedValueOnce(lost).mockRejectedValueOnce(new ApiError(409, 'subscription_read_required'));
  const { result } = tab(send);
  await act(async () => { await result.current.submit(command); });
  await act(async () => { expect(await result.current.replay()).toMatchObject({ status: 'unconfirmed' }); });
  expect(result.current.pending).toEqual(command);
});

it('survives a reload and shows the same command in another tab', async () => {
  const first = tab(vi.fn().mockRejectedValue(lost));
  await act(async () => { await first.result.current.submit(command); });
  const key = localStorage.key(0)!;
  first.unmount();
  const send = vi.fn().mockResolvedValue('ok');
  const second = tab(send);
  expect(second.result.current.pending).toEqual(command);
  const saved = localStorage.getItem(key);
  localStorage.removeItem(key);
  await act(async () => { window.dispatchEvent(new StorageEvent('storage', { key, oldValue: saved, newValue: null })); });
  expect(second.result.current.pending).toBeNull();
  await act(async () => { expect(await second.result.current.replay()).toEqual({ status: 'changed' }); });
  expect(send).not.toHaveBeenCalled();
});

it('lets only one of two tabs send at a time', async () => {
  let finish = (_: string) => {};
  const slow = tab(vi.fn(() => new Promise(resolve => { finish = resolve; })));
  const send = vi.fn();
  const other = tab(send);
  let running: Promise<unknown>;
  await act(async () => { running = slow.result.current.submit(command); });
  await act(async () => { expect(await other.result.current.submit(command)).toEqual({ status: 'busy' }); });
  await act(async () => { expect(await other.result.current.replay()).toEqual({ status: 'busy' }); });
  await act(async () => { finish('ok'); await running; });
  expect(send).not.toHaveBeenCalled();
});

it('does not replay a different command that replaced the one on screen', async () => {
  const send = vi.fn().mockRejectedValue(lost);
  const { result } = tab(send);
  await act(async () => { await result.current.submit(command); });
  const key = localStorage.key(0)!;
  const shown = result.current.replay;
  localStorage.setItem(key, JSON.stringify({ key: 'another-key-1', command: { ...command, text: 'other' } }));
  await act(async () => { expect(await shown()).toEqual({ status: 'changed' }); });
  expect(send).toHaveBeenCalledTimes(1);
});

it('separates accounts and stop requests, and never shows one account the other command', async () => {
  const first = tab(vi.fn().mockRejectedValue(lost));
  await act(async () => { await first.result.current.submit(command); });
  first.rerender({ who: f.approver.actorId });
  expect(first.result.current).toMatchObject({ pending: null, occupied: false });
  expect(tab(vi.fn(), actorId, 'stop').result.current.occupied).toBe(false);
  first.rerender({ who: null as never });
  expect(first.result.current).toMatchObject({ pending: null, occupied: false });
});

it('blocks new commands behind an unreadable or foreign record instead of dropping it', async () => {
  const first = tab(vi.fn().mockRejectedValue(lost));
  await act(async () => { await first.result.current.submit(command); });
  const key = localStorage.key(0)!;
  first.unmount();
  for (const value of ['not json', JSON.stringify({ key: 'valid-key-1', command: { kind: 'enroll' } })]) {
    localStorage.setItem(key, value);
    const send = vi.fn();
    const { result, unmount } = tab(send);
    expect(result.current).toMatchObject({ pending: null, occupied: true });
    await act(async () => { expect(await result.current.submit(command)).toEqual({ status: 'blocked' }); });
    expect(send).not.toHaveBeenCalled();
    expect(localStorage.getItem(key)).toBe(value);
    unmount();
  }
});

it.each(['signed out', 'no locks', 'no storage'])('sends nothing when there is %s', async (missing) => {
  if (missing === 'no locks') vi.stubGlobal('navigator', {});
  if (missing === 'no storage') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  const send = vi.fn();
  const { result } = tab(send, missing === 'signed out' ? null : actorId);
  await act(async () => { expect(await result.current.submit(command)).toEqual({ status: 'unavailable' }); });
  expect(send).not.toHaveBeenCalled();
});

it('shares recovery fingerprints across reloads and keeps working when storage is denied', () => {
  const store = recoveryStore(scope);
  store.set('a', '1');
  expect(recoveryStore(scope).get('a')).toBe('1');
  expect(recoveryStore('other').get('a')).toBeUndefined();
  store.delete('a');
  expect(recoveryStore(scope).get('a')).toBeUndefined();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
  store.set('b', '2');
  expect(store.get('b')).toBe('2');
  expect(store.get('missing')).toBeUndefined();
});

it('recovers a lost decision with the real client after a reload, only after a fresh read', async () => {
  const replies: (() => Response)[] = [];
  const calls: { method: string; key: string | null; body: unknown }[] = [];
  const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const fetchImpl = (async (_: string, init: RequestInit) => {
    calls.push({ method: init.method ?? 'GET', key: new Headers(init.headers).get('idempotency-key'), body: init.body });
    const reply = replies.shift();
    if (!reply) throw new TypeError('offline');
    return reply();
  }) as unknown as typeof fetch;
  const Reject = z.strictObject({ reason: z.string() });
  const open = () => {
    const { subscriptions } = createApiClient({ baseUrl: 'https://api.test', getToken: () => 'token', fetchImpl, subscriptionRecovery: recoveryStore(scope) });
    const hook = renderHook(() => useSubscriptionCommand({ scope, actorId: f.approver.actorId, schema: Reject,
      send: ({ reason }, idempotencyKey) => subscriptions.decide(f.approver, f.ownerCatalog.items[0], { action: 'reject', reason }, { idempotencyKey }) }));
    return { ...hook, read: () => subscriptions.offers(f.approver) };
  };
  const before = open();
  await act(async () => { expect(await before.result.current.submit({ reason: 'Wrong dates' })).toMatchObject({ status: 'unconfirmed' }); });
  before.unmount();

  const after = open();
  await act(async () => { expect(await after.result.current.replay()).toMatchObject({ status: 'unconfirmed' }); });
  expect(calls).toHaveLength(1);
  replies.push(json(f.rejectedCatalog), json(f.rejection));
  await after.read();
  await act(async () => { expect(await after.result.current.replay()).toMatchObject({ status: 'done' }); });
  expect(calls.map(c => c.method)).toEqual(['POST', 'GET', 'POST']);
  expect(calls[2]).toEqual(calls[0]);
  expect(localStorage.length).toBe(0);
});
