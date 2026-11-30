import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';

/** Keep the subscription when the callback changes and refresh on foreground entry. */
export function usePolling(fn: () => void, intervalMs: number | null, onForeground = fn): void {
  const callbacks = useRef({ interval: fn, foreground: onForeground });
  useLayoutEffect(() => {
    callbacks.current = { interval: fn, foreground: onForeground };
  }, [fn, onForeground]);
  useEffect(() => {
    if (intervalMs === null) return;
    let state = AppState.currentState;
    const interval = setInterval(() => {
      if (state === 'active' || state === null) callbacks.current.interval();
    }, intervalMs);
    const subscription = AppState.addEventListener('change', (next) => {
      const enteringForeground = next === 'active' && state !== 'active';
      state = next;
      if (enteringForeground) callbacks.current.foreground();
    });
    return () => {
      clearInterval(interval);
      subscription.remove();
    };
  }, [intervalMs]);
}

/** Pass a stable status key when the wording can change while the status stays the same. */
export function useAnnounce(message: string | null, status: string | null = message): void {
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    if (message && status !== lastStatus.current) AccessibilityInfo.announceForAccessibility(message);
    lastStatus.current = message ? status : null;
  }, [message, status]);
}

interface Resource<T> {
  data: T | null;
  error: unknown;
}

/** Skip interval ticks during a load. Foreground entry can supersede an outstanding request. */
export function useSandboxResource<T>(
  load: () => Promise<T>, intervalMs: number | null, initial: T | null = null,
): Resource<T> {
  const [result, setResult] = useState<(Resource<T> & { load: typeof load }) | null>(null);
  const pending = useRef<symbol | null>(null);
  const refresh = useCallback(async () => {
    const request = Symbol('sandbox refresh');
    pending.current = request;
    try {
      const data = await load();
      if (pending.current === request) setResult({ load, data, error: null });
    } catch (error) {
      if (pending.current === request) {
        setResult((previous) => ({ load, data: previous?.load === load ? previous.data : initial, error }));
      }
    } finally {
      if (pending.current === request) pending.current = null;
    }
  }, [initial, load]);

  useLayoutEffect(() => () => { pending.current = null; }, [refresh]);
  useEffect(() => { if (initial === null) void refresh(); }, [initial, refresh]);
  usePolling(() => { if (pending.current === null) void refresh(); }, intervalMs, refresh);
  return result?.load === load ? result : { data: initial, error: null };
}
