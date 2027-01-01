import { Subscriptions as S, type Market, type Me } from '@sah/contracts';
import { z } from 'zod';
import type { useApi } from '../../lib/api';

// Pass the current API context on every render. Neither actor nor market comes
// from the response or a role selector. This slice accepts fixtures only.
export type StaffSession = Pick<ReturnType<typeof useApi>, 'marketId' | 'mode' | 'restoring' | 'isSessionCurrent'> & {
  person: Pick<Me, 'personId' | 'grants'> | null;
  market: Pick<Market, 'id' | 'timezone' | 'currency' | 'currencyExponent'> | null;
  client: object;
};
export type Selection = { role: 'FIN'; makerId: string; invoiceId: string } | { role: 'SUP'; makerId: string };
type Detail = { role: 'FIN'; value: S.Reconciliation } | { role: 'SUP'; value: S.SupportHistory };
const instant = z.iso.datetime({ offset: true });

function audience(api: StaffSession, selection: Selection, detail: Detail) {
  const { person, market } = api;
  const { owner } = detail.value;
  if (api.mode !== 'fixture' || api.restoring || !api.client || !api.isSessionCurrent() || !person || !market
    || market.id !== api.marketId || market.id !== owner.marketId || market.currency !== owner.currency
    || market.currencyExponent !== 2 || !market.timezone || person.personId !== owner.actorId
    || selection.makerId !== owner.makerId || selection.role !== detail.role
    || (detail.role === 'FIN' && (selection.role !== 'FIN' || selection.invoiceId !== detail.value.invoiceId))) return null;

  const now = Date.now();
  return person.grants.find(g => g.role === detail.role && (g.marketId === null || g.marketId === market.id)
    && (g.expiresAt === null || (instant.safeParse(g.expiresAt).success && Date.parse(g.expiresAt) > now))) ?? null;
}

function parse(selection: Selection, payload: unknown): Detail | null {
  if (selection.role === 'FIN') {
    const data = S.Reconciliation.safeParse(payload);
    return data.success ? { role: 'FIN', value: data.data } : null;
  }
  if (selection.role === 'SUP') {
    const data = S.SupportHistory.safeParse(payload);
    return data.success ? { role: 'SUP', value: data.data } : null;
  }
  return null;
}

// Capture once per read with the originating account and selection. A new
// session, role or grant needs a fresh read, even for the same staff member.
export function captureSubscriptionRead(api: StaffSession, selection: Selection, payload: unknown) {
  const detail = parse(selection, payload);
  if (!detail) return null;
  const grant = audience(api, selection, detail);
  if (!grant) return null;
  const { person, client, isSessionCurrent } = api;
  const { marketId, expiresAt } = grant;
  return {
    deadline: expiresAt === null ? Infinity : Date.parse(expiresAt),
    current(next: StaffSession, target: Selection) {
      return next.person === person && next.client === client && next.isSessionCurrent === isSessionCurrent
        && grant.marketId === marketId && grant.expiresAt === expiresAt && grant === audience(next, target, detail)
        ? detail : null;
    },
  };
}
