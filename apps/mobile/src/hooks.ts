import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';

/** Keep the subscription when the callback changes and refresh on foreground entry. */
export function usePolling(fn: () => void, intervalMs: number | null): void {
  const callback = useRef(fn);
  useLayoutEffect(() => { callback.current = fn; }, [fn]);
  useEffect(() => {
    if (intervalMs === null) return;
    let state = AppState.currentState;
    const interval = setInterval(() => {
      if (state === 'active' || state === null) callback.current();
    }, intervalMs);
    const subscription = AppState.addEventListener('change', (next) => {
      const enteringForeground = next === 'active' && state !== 'active';
      state = next;
      if (enteringForeground) callback.current();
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

/** Latest request wins. A response for a replaced client or unmounted screen is ignored. */
export function useSandboxResource<T>(
  load: () => Promise<T>, intervalMs: number | null, initial: T | null = null,
): Resource<T> {
  const [result, setResult] = useState<(Resource<T> & { load: typeof load }) | null>(null);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const current = ++request.current;
    try {
      const data = await load();
      if (current === request.current) setResult({ load, data, error: null });
    } catch (error) {
      if (current === request.current) {
        setResult((previous) => ({ load, data: previous?.load === load ? previous.data : initial, error }));
      }
    }
  }, [initial, load]);

  useLayoutEffect(() => () => { request.current += 1; }, [refresh]);
  useEffect(() => { if (initial === null) void refresh(); }, [initial, refresh]);
  usePolling(refresh, intervalMs);
  return result?.load === load ? result : { data: initial, error: null };
}
