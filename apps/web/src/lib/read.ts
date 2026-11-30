'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

export function useRead<T>(load: (() => Promise<T>) | null) {
  const sequence = useRef(0);
  const [state, setState] = useState<{ source: typeof load; value: T | null; error: unknown; pending: boolean }>({
    source: null, value: null, error: null, pending: false,
  });
  const reload = useCallback(async () => {
    if (!load) return;
    const current = ++sequence.current;
    setState((previous) => ({ source: load, value: previous.source === load ? previous.value : null, error: null, pending: true }));
    try {
      const value = await load();
      if (current === sequence.current) setState({ source: load, value, error: null, pending: false });
    } catch (error) {
      if (current === sequence.current) {
        setState((previous) => ({ source: load, value: previous.source === load ? previous.value : null, error, pending: false }));
      }
    }
  }, [load]);
  useEffect(() => {
    void reload();
    return () => { sequence.current++; };
  }, [reload]);
  return {
    value: state.source === load ? state.value : null,
    error: state.source === load ? state.error : null,
    pending: load != null && (state.source !== load || state.pending),
    reload,
  };
}
