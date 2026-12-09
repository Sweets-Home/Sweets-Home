import { ApiError } from '@sah/contracts';
import { useLayoutEffect, useRef, useState } from 'react';
import { useApi } from './api';

/** One form operation, retired synchronously by close or session changes and on layout cleanup. */
export function usePaymentOperation(isViewCurrent?: () => boolean) {
  const { scope, isScopeCurrent, paymentClient } = useApi();
  const active = useRef<symbol | null>(null);
  const [pendingScope, setPendingScope] = useState<symbol | null>(null);
  useLayoutEffect(() => () => { active.current = null; }, [scope]);

  function cancel() {
    active.current = null;
    setPendingScope(null);
  }

  function start(check?: () => void) {
    if (active.current || !isScopeCurrent() || isViewCurrent?.() === false) return;
    const id = Symbol('payment operation');
    active.current = id;
    setPendingScope(scope);
    const current = () => active.current === id && isScopeCurrent() && isViewCurrent?.() !== false;
    const guard = () => {
      if (!current()) throw new ApiError(409, 'payment_action_unavailable');
      check?.();
    };
    return {
      current,
      guard,
      client: () => {
        guard();
        return paymentClient(guard);
      },
      finish: () => { if (active.current === id) cancel(); },
    };
  }

  return { pending: pendingScope === scope, start, cancel };
}
