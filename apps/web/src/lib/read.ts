'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

type ReloadOptions<T> = { background?: boolean; task?: () => Promise<T> };

export function useRead<T>(load: (() => Promise<T>) | null) {
  const source = useRef<typeof load>(null);
  const inProgress = useRef<Promise<void> | null>(null);
  const [state, setState] = useState<{ source: typeof load; value: T | null; error: unknown; pending: boolean; settled: number }>({
    source: null, value: null, error: null, pending: false, settled: 0,
  });
  const reload = useCallback(({ background = false, task }: ReloadOptions<T> = {}) => {
    if (!load || source.current !== load) return Promise.resolve();
    const operation = task ?? load;
    if (background && inProgress.current) return inProgress.current;
    setState((previous) => previous.source === load ? { ...previous, pending: true }
      : { source: load, value: null, error: null, pending: true, settled: previous.settled });
    const current = Promise.resolve().then(async () => {
      if (inProgress.current !== current) return;
      try {
        const value = await operation();
        if (inProgress.current === current) setState((previous) => ({
          source: load, value, error: null, pending: false, settled: previous.settled + 1,
        }));
      } catch (error) {
        if (inProgress.current === current) setState((previous) => ({
          ...previous, error, pending: false, settled: previous.settled + 1,
        }));
      } finally {
        if (inProgress.current === current) inProgress.current = null;
      }
    });
    inProgress.current = current;
    return current;
  }, [load]);
  useEffect(() => {
    source.current = load;
    void reload();
    return () => { source.current = null; inProgress.current = null; };
  }, [load, reload]);
  return {
    value: state.source === load ? state.value : null,
    error: state.source === load ? state.error : null,
    pending: load != null && (state.source !== load || state.pending),
    settled: state.settled,
    reload,
  };
}
