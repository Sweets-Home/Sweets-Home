'use client';

import { ApiError, newIdempotencyKey, type CommandOptions } from '@sah/contracts';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { hasStaffRole } from '../../lib/staff-access';
import { useWords } from '../resolution/copy';
import { Problem } from '../resolution/shared';

type Session = ReturnType<typeof useApi>;
export function financeAccess({ person, marketId, market, mode, restoring }: Session) {
  return mode === 'real' && !restoring && !!person && market?.id === marketId &&
    market.currency === 'USD' && market.currencyExponent === 2 && hasStaffRole(person.grants, ['FIN'], marketId);
}

function opsGrantSnapshot({ person, market }: Session) {
  const now = Date.now();
  const grants = person?.grants.filter(g => (g.marketId === null || g.marketId === market?.id) &&
    (g.expiresAt === null || Date.parse(g.expiresAt) > now)) ?? [];
  const expiresAt = grants.reduce((next, g) => g.expiresAt ? Math.min(next, Date.parse(g.expiresAt)) : next, Infinity);
  return { now, grants, expiresAt };
}

// A staff case may become Finance-only without changing any of the panel permissions.
// Key the console on the active grants and wake it at the first expiry, even when idle.
export function useOpsGrants(api: Session) {
  const snapshot = opsGrantSnapshot(api);
  const { expiresAt } = snapshot;
  const [revision, refresh] = useState(0);
  useEffect(() => {
    if (!Number.isFinite(expiresAt)) return;
    const timer = setTimeout(() => refresh(n => n + 1), Math.min(expiresAt - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [expiresAt, revision]);
  return snapshot;
}

// A read can re-render its own panel before the console's expiry timer runs.
// Keep the original audience deadline for both delivered records and commands.
export function useOpsAudience(api: Session) {
  const [expiresAt] = useState(() => opsGrantSnapshot(api).expiresAt);
  return () => Date.now() < expiresAt && api.mode === 'real' && !api.restoring && !!api.person &&
    api.market?.id === api.marketId && api.isSessionCurrent();
}

type Check = 'ready' | 'changed' | 'recorded';
type Stage = 'idle' | 'checking' | 'uncertain' | 'changed' | 'recorded' | 'denied' | 'disabled' | 'failed' | 'conflict';
type Send<T> = (options: CommandOptions) => Promise<T>;
const denied = (e: unknown) => e instanceof ApiError && [401, 403, 404].includes(e.status);
const marker = z.strictObject({ key: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) });

async function fingerprint(key: string, details: string) {
  const bytes = new TextEncoder().encode(JSON.stringify([key, details]));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// The server owns authorization. Re-read the same reservation or case version before
// dispatch and after an ambiguous reply. A read never initiates a second write.
export function useReviewedCommand<T>(subject: string, check: () => Promise<Check>, done: (receipt: T) => void,
  onDenied?: () => void) {
  const api = useApi();
  const audienceCurrent = useOpsAudience(api);
  const { label, say } = useWords();
  const active = useRef(false);
  const busy = useRef(false);
  const [stage, setStage] = useState<Stage>('idle');
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const [failure, setFailure] = useState<unknown>(null);
  const slot = JSON.stringify(['finance-v1', api.storage.scope, api.marketId, api.person?.personId, subject]);
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, [api.client, slot]);
  const current = () => active.current && audienceCurrent() && financeAccess(api);
  function deny() { setStage('denied'); onDenied?.(); }

  async function submit(details: string, send: Send<T>, previous?: string) {
    if (busy.current || !current()) return;
    busy.current = true;
    setStage('checking');
    setFailure(null);
    setRetry(null);
    try {
      const before = await check();
      if (!current()) return;
      if (before !== 'ready') return setStage(before);
      // Keep a key and a digest across remounts. Never persist a reason or evidence.
      const saved = sessionStorage.getItem(slot);
      const prior = saved ? marker.parse(JSON.parse(saved)) : null;
      const idempotencyKey = previous ?? prior?.key ?? newIdempotencyKey();
      const digest = await fingerprint(idempotencyKey, details);
      if (!current()) return;
      if (sessionStorage.getItem(slot) !== saved || (prior && (prior.key !== idempotencyKey || prior.digest !== digest))) {
        return setStage('conflict');
      }
      const claim = JSON.stringify({ key: idempotencyKey, digest });
      sessionStorage.setItem(slot, claim);
      const clear = () => {
        try { if (sessionStorage.getItem(slot) === claim) sessionStorage.removeItem(slot); }
        catch { /* A subsequent read still verifies the operation. */ }
      };
      let receipt: T;
      try {
        receipt = await send({ idempotencyKey });
      } catch (error) {
        if (!current()) return;
        if (denied(error)) return deny();
        if (error instanceof ApiError && error.code === 'case_execution_unavailable') {
          if (!saved && !previous) clear();
          return setStage('disabled');
        }
        if (error instanceof ApiError && [409, 422].includes(error.status)) {
          if (!saved && !previous) clear();
          throw error;
        }
        // An unavailable read cannot establish that the earlier command failed.
        let after: Check;
        try { after = await check(); }
        catch (e) {
          if (current()) {
            if (denied(e)) return deny();
            setStage('uncertain');
          }
          return;
        }
        if (!current()) return;
        if (after === 'recorded') clear();
        if (after !== 'ready') return setStage(after);
        setRetry(() => () => void submit(details, send, idempotencyKey));
        return setStage('uncertain');
      }
      if (!current()) return;
      clear();
      setStage('recorded');
      done(receipt);
    } catch (error) {
      if (!current()) return;
      if (denied(error)) return deny();
      setStage('failed');
      setFailure(error);
    } finally { busy.current = false; }
  }

  const feedback = <>
    {stage === 'checking' && <p role="status">{label('busy')}</p>}
    {stage === 'failed' && <Problem error={failure}/>}
    {stage === 'denied' && <p role="alert">{say('Access unavailable. Ask Finance to verify the original request.',
      'تعذّر الوصول. اطلب من المالية التحقق من الطلب الأصلي.')}</p>}
    {stage === 'changed' && <p role="alert">{say('The record changed. Refresh and review it again.',
      'تغيّر السجل. حدّثه وراجعه مجددًا.')}</p>}
    {stage === 'conflict' && <p role="alert">{say('An earlier request is unconfirmed. Reopen the record and use the original details.',
      'يوجد طلب سابق غير مؤكد. افتح السجل مجددًا واستخدم التفاصيل الأصلية.')}</p>}
    {stage === 'disabled' && <p role="alert">{say('Refund execution is unavailable in this sandbox.',
      'تنفيذ الاسترداد غير متاح في بيئة الاختبار هذه.')}</p>}
    {stage === 'uncertain' && <p role="alert">{say('Result unconfirmed. Check the original request before taking further action.',
      'النتيجة غير مؤكدة. تحقّق من الطلب الأصلي قبل أي إجراء آخر.')}</p>}
    {retry && <button type="button" className="secondary" onClick={retry}>{label('retry')}</button>}
  </>;
  return { stage, feedback, submit };
}
