'use client';

import { ApiError, newIdempotencyKey, type CommandOptions, type Me } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import { useLayoutEffect, useRef, useState, type ReactNode, type SyntheticEvent } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { hasStaffRole } from '../../lib/staff-access';
import { useWords } from './copy';

const founders = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'];
export const namedFounder = (person: Me) => founders.includes(person.personId) && hasStaffRole(person.grants, ['OWN'], null);
export const field = (data: FormData, name: string) => String(data.get(name) ?? '').trim();
export const integer = (value: string) => {
  const digits = normalizeDigits(value);
  return /^\d+$/.test(digits) ? Number(digits) : NaN;
};

export function Problem({ error }: { error: unknown }) {
  const { say } = useWords();
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : '';
  const status = error instanceof ApiError ? error.status : 0;
  let message = say('Could not verify the result. Refresh the record before continuing.', 'تعذّر التحقق من النتيجة. حدّث السجل قبل المتابعة.');
  if (status === 401 || status === 403 || status === 404) {
    message = say('This record or action is unavailable to this account.', 'هذا السجل أو الإجراء غير متاح لهذا الحساب.');
  } else if (status === 422 || error instanceof z.ZodError) {
    message = say('Check all fields. Use the supplied IDs and short evidence references without links.', 'تحقّق من الحقول واستخدم المعرّفات ومراجع الأدلة القصيرة دون روابط.');
  } else if (code === 'exceeds_remaining_quantity') {
    message = say('Quantity exceeds the remaining units. Check previous refunds.', 'الكمية أكبر من المتبقي. راجع المبالغ المستردة سابقًا.');
  } else if (code === 'awaiting_maker_response') {
    message = say('Wait for the maker response or the end of the response window.', 'انتظر رد الصانع أو انتهاء مهلة الرد.');
  } else if (status === 409) {
    message = say('This action is no longer available. Refresh and check the current record.', 'لم يعد هذا الإجراء متاحًا. حدّث السجل وراجعه.');
  } else if (code === 'retry_conflict') {
    message = say('An earlier refund is unverified. Retry the same line and quantity before changing them.', 'يوجد استرداد غير مؤكد. أعد محاولة المنتج والكمية نفسيهما قبل التغيير.');
  }
  return <p role="alert" className="notice error">{message}</p>;
}

export function Instant({ value }: { value: string }) {
  const { locale } = useLocale();
  const { market } = useApi();
  const format = new Intl.DateTimeFormat(locale === 'ar' ? 'ar' : 'en-US', {
    month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit',
    timeZone: market?.timezone ?? 'UTC', timeZoneName: 'short',
  });
  return <time dateTime={value}><bdi>{format.format(new Date(value))}</bdi></time>;
}
export function Ref({ label, value }: { label: string; value: string }) {
  return <div className="resolution-ref"><span>{label}</span><bdi dir="ltr">{value}</bdi></div>;
}
export function Input({ name, label, optional, numeric, max = 128, initial }: {
  name: string; label: string; optional?: boolean; numeric?: boolean; max?: number; initial?: string;
}) {
  return <label className="field">{label}<input name={name} required={!optional} dir="ltr" autoComplete="off"
    inputMode={numeric ? 'numeric' : 'text'} maxLength={max} defaultValue={initial}/></label>;
}
export function Note({ name = 'reason', max = 2000 }: { name?: 'reason' | 'statement' | 'communication'; max?: number }) {
  const { label, say } = useWords();
  return <label className="field">{name === 'communication' ? say('Safety communication', 'رسالة السلامة') :
    label(name === 'reason' ? 'reason' : 'yourStatement')}
    <textarea name={name} dir="auto" minLength={3} maxLength={max} rows={3} required/></label>;
}
export function Choice({ name, title, values, value, onChange, prompt }: {
  name: string; title: string; values: string[]; value?: string; onChange?: (value: string) => void; prompt?: boolean;
}) {
  const { label } = useWords();
  return <label className="field">{title}
    <select name={name} required value={value} onChange={onChange && (e => onChange(e.currentTarget.value))}>
      {prompt && <option value="">{label('choose')}</option>}
      {values.map(v => <option key={v} value={v}>{label(v)}</option>)}
    </select>
  </label>;
}
export function Confirm({ children }: { children?: ReactNode }) {
  const { label } = useWords();
  return <label className="resolution-check"><input required name="confirmed" type="checkbox"/>{children ?? label('confirm')}</label>;
}
export function resetConfirmation(event: SyntheticEvent<HTMLFormElement>) {
  const checkbox = event.currentTarget.elements.namedItem('confirmed');
  if (checkbox instanceof HTMLInputElement && checkbox !== event.target) checkbox.checked = false;
}

// These errors come from allocation after the server has checked for a prior event.
// A denial, missing resource, or unrecognized response says nothing about an earlier success.
function refundRefused(error: unknown) {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 409) return [
    'exceeds_remaining_quantity', 'exceeds_refundable', 'invalid_refund_basis', 'commission_review_required',
    'partial_refund_fake_only', 'remedy_capture_unavailable',
  ].includes(error.code);
  return error.status === 422 &&
    ['missing_item_tax_share_not_supported', 'tax_allocation_mismatch', 'tax_line_invalid'].includes(error.code);
}

// One operation at a time. An unclear response retains its exact payload and key, never an edited retry.
type Dispatch<T> = (call: CommandOptions) => Promise<T>;
export function useWrite<T>(after?: (value: T) => void, refundScope?: string) {
  const { client, isSessionCurrent, storage, person, marketId } = useApi();
  const { label } = useWords();
  const active = useRef(false);
  const busy = useRef(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<T | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  useLayoutEffect(() => { active.current = true; return () => { active.current = false; }; }, [client]);
  const current = () => active.current && isSessionCurrent();
  const slot = refundScope && JSON.stringify(['missing-v1', storage.scope, marketId, person?.personId, refundScope]);
  const stale = error instanceof ApiError && ['stale_case','terms_changed','setting_changed'].includes(error.code);
  function send(dispatch: Dispatch<T>, identity?: string) {
    if (busy.current || retry || stale || !current()) return;
    let idempotencyKey: string;
    let freshClaim = false;
    try {
      idempotencyKey = newIdempotencyKey();
      // Only opaque claim identity and key survive a reload. Never persist statements, grants or evidence.
      if (slot) {
        const stored = sessionStorage.getItem(slot);
        if (stored) {
          const prior = z.strictObject({ key: z.uuid(), identity: z.string() }).parse(JSON.parse(stored));
          if (identity !== prior.identity) throw new ApiError(0, 'retry_conflict');
          idempotencyKey = prior.key;
        } else {
          sessionStorage.setItem(slot, JSON.stringify({ key: idempotencyKey, identity }));
          freshClaim = true;
        }
      }
    } catch (e) { setError(e); return; }
    function clearClaim() {
      // A delayed completion must never remove a newer request's recovery key.
      if (!slot) return;
      try {
        const stored = sessionStorage.getItem(slot);
        if (stored && JSON.parse(stored).key === idempotencyKey) sessionStorage.removeItem(slot);
      } catch { /* Preserve the old key if storage becomes unavailable during a request. */ }
    }
    async function perform() {
      if (busy.current || !current()) return;
      busy.current = true;
      setPending(true); setError(null); setRetry(null);
      try {
        // MissingItemClaim.parse runs synchronously, before the transport can start.
        const request = dispatch({ idempotencyKey });
        freshClaim = false;
        const value = await request;
        if (!current()) return;
        // A closed panel never showed this success. Preserve its key for a same-claim replay.
        clearClaim();
        setResult(value);
        after?.(value);
      } catch (problem) {
        if (!current()) return;
        if (slot) {
          if ((freshClaim && problem instanceof z.ZodError) || refundRefused(problem)) clearClaim();
          else setRetry(() => perform);
        } else if (problem instanceof ApiError ? problem.status === 0 || problem.status >= 500 || problem.status === 408
          : !(problem instanceof z.ZodError)) {
          setRetry(() => perform);
        }
        setError(problem);
      } finally {
        busy.current = false;
        if (current()) setPending(false);
      }
    }
    void perform();
  }
  const feedback = <><Problem error={error}/>{pending && <p role="status">{label('busy')}</p>}
    {retry && <button type="button" onClick={retry}>{label('retry')}</button>}</>;
  return { send, feedback, result, locked: pending || !!retry || stale, reset: () => { setResult(null); setError(null); } };
}
