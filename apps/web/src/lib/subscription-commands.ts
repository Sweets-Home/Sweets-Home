'use client';

import { ApiError, newIdempotencyKey, type SubscriptionRecovery } from '@sah/contracts';
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { z } from 'zod';

/**
 * Keeps the contract client's recovery fingerprints for every tab and reload
 * of one backend. Reads keep working if storage is denied. Commands do not:
 * useSubscriptionCommand refuses to send anything it cannot record first.
 */
export function recoveryStore(scope: string): SubscriptionRecovery {
  const memory = new Map<string, string>();
  const name = (key: string) => scope + ':subscription:' + key;
  return {
    get(key) {
      if (memory.has(key)) return memory.get(key);
      try { return localStorage.getItem(name(key)) ?? undefined; } catch { return undefined; }
    },
    set(key, value) {
      try { localStorage.setItem(name(key), value); memory.delete(key); } catch { memory.set(key, value); }
      return memory;
    },
    delete(key) {
      const held = memory.delete(key);
      try { localStorage.removeItem(name(key)); } catch { /* The entry was never stored. */ }
      return held;
    },
  };
}

export type CommandOutcome<R> =
  | { status: 'done'; result: R }
  /** The server answered no. Nothing is outstanding. */
  | { status: 'rejected'; error: ApiError }
  /** The command may have been saved. Read again, then replay the same one. */
  | { status: 'unconfirmed'; error: ApiError }
  /** An earlier command is outstanding, another tab is sending, or the record on screen was replaced. */
  | { status: 'blocked' | 'busy' | 'changed' }
  /** No account, storage or cross-tab lock. Nothing was sent. */
  | { status: 'unavailable' };

const Saved = z.strictObject({ key: z.string().min(8), command: z.unknown() });
const unsettled = ['subscription_unknown', 'subscription_reconcile', 'subscription_pending'];
const definite = (error: ApiError) => [403, 404, 409, 422].includes(error.status) && !unsettled.includes(error.code);

// The storage event reaches other tabs only, so tell this tab directly.
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => { listeners.delete(listener); window.removeEventListener('storage', listener); };
}
function stored(name: string | null) {
  try { return name === null ? null : localStorage.getItem(name); } catch { return null; }
}
function decode<C>(raw: string | null, schema: z.ZodType<C>) {
  try {
    const { key, command } = Saved.parse(JSON.parse(raw!));
    return { key, command: schema.parse(command) };
  } catch { return null; }
}

/**
 * Sends one explicit command at a time for an account. The command and its key
 * are saved before sending and removed only after a definite answer, so a lost
 * reply, reload or second tab can only repeat the same request. Nothing is ever
 * repeated automatically. An unreadable record blocks new commands.
 *
 * The saved text stays on this device, under this account, until it is settled.
 * `stop` has its own record because ending a renewal must not wait for a payment.
 */
export function useSubscriptionCommand<C, R>({ scope, actorId, schema, send, slot = 'main' }: {
  scope: string; actorId: string | null; schema: z.ZodType<C>;
  send: (command: C, idempotencyKey: string) => Promise<R>; slot?: 'main' | 'stop';
}) {
  const name = actorId && [scope, 'subscription-command', actorId, slot].join(':');
  const raw = useSyncExternalStore(subscribe, () => stored(name), () => null);
  const saved = useMemo(() => decode(raw, schema), [raw, schema]);

  const run = useCallback(async (command: C | null): Promise<CommandOutcome<R>> => {
    if (!name || typeof navigator === 'undefined' || !navigator.locks) return { status: 'unavailable' };
    return navigator.locks.request(name, { ifAvailable: true }, async (lock): Promise<CommandOutcome<R>> => {
      if (!lock) return { status: 'busy' };
      const current = stored(name);
      let key: string;
      let body: C;
      if (command === null) {
        // Replay exactly what this screen shows, never a record that replaced it.
        if (!saved || current !== raw) { notify(); return { status: 'changed' }; }
        ({ key, command: body } = saved);
      } else {
        if (current !== null) { notify(); return { status: 'blocked' }; }
        key = newIdempotencyKey();
        body = command;
        try { localStorage.setItem(name, JSON.stringify({ key, command })); } catch { return { status: 'unavailable' }; }
        notify();
      }
      const settle = () => { localStorage.removeItem(name); notify(); };
      try {
        const result = await send(body, key);
        settle();
        return { status: 'done', result };
      } catch (e) {
        const error = e instanceof ApiError ? e : new ApiError(0, 'network_error');
        // On a replay this refusal only means that nobody has read again yet.
        if (!definite(error) || (command === null && error.code === 'subscription_read_required')) return { status: 'unconfirmed', error };
        settle();
        return { status: 'rejected', error };
      }
    });
  }, [name, raw, saved, send]);

  return {
    /** The command awaiting confirmation, if this screen understands it. */
    pending: saved?.command ?? null,
    /** True while any command, including another screen's, is outstanding. */
    occupied: raw !== null,
    submit: useCallback((command: C) => run(command), [run]),
    replay: useCallback(() => run(null), [run]),
  };
}
