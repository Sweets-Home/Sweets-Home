'use client';

import { useId, useState, type ReactNode } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';

export function useMoneyScope() {
  const api = useApi();
  const { build, market, marketId, mode, person, restoring, backendError, isSessionCurrent } = api;
  if (mode !== 'real' || !person || restoring || backendError || build?.status !== 'ok' ||
      !['sandbox', 'test'].includes(build.environment) || market?.id !== marketId || !isSessionCurrent()) return null;
  return { person, market, maker: api.ownedMaker, scope: api.storage.scope };
}

export function MoneyPanel({ heading, button, children }: { heading: string; button: string; children: ReactNode }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  return <section className="panel resolution" aria-label={heading}>
    <div className="between"><h2>{heading}</h2>
      <button type="button" className="secondary" aria-expanded={open} aria-controls={id}
        onClick={() => setOpen(!open)}>{button}</button>
    </div>
    <div id={id} hidden={!open}>{open && <div className="resolution-browser">{children}</div>}</div>
  </section>;
}

export function MoneyRow({ label, amount, currency = 'USD' }: { label: string; amount: number; currency?: string }) {
  const { money } = useLocale();
  return <p className="between">{label} <strong>{money(amount, currency)}</strong></p>;
}
