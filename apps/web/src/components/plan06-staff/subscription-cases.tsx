'use client';

import { Subscriptions as S, type ApiClient } from '@sah/contracts';
import { useCallback, useMemo, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useSubscriptionCommand, type CommandOutcome } from '../../lib/subscription-commands';
import { useCopy } from './copy';
import { captureSubscriptionRead, staffGrant, type StaffSession } from './staff-read';
import { calendar, SubscriptionAdmin, useDeadline } from './subscription-admin';
import styles from './subscription.module.css';

/** The role is chosen explicitly, including by someone who holds both. */
export type CaseSelection = { role: 'FIN' | 'SUP'; makerId: string };
type Client = ApiClient['subscriptions'];

const Explain = z.strictObject({ kind: z.literal('explain'), target: S.FinanceTarget, finding: S.Finding, explanation: S.Explanation });
type Explain = z.infer<typeof Explain>;
const key = (f: S.Finding) => [f.invoiceId, f.evidenceId, f.reason].join('/');

/** Finance exceptions with recorded investigation steps, or the Support history, for one maker. */
export function SubscriptionCases({ selection }: { selection: CaseSelection }) {
  const { client, person, market, marketId, mode, restoring, isSessionCurrent, storage } = useApi();
  const { say } = useCopy();
  const { id, timezone, currency, currencyExponent } = market ?? {};
  // The market record is refreshed in the background. Only a real change may restart a read.
  const session = useMemo<StaffSession>(() => ({ client, person, marketId, mode, restoring, isSessionCurrent,
    market: id && timezone && currency && currencyExponent !== undefined ? { id, timezone, currency, currencyExponent } : null }),
  [client, person, marketId, mode, restoring, isSessionCurrent, id, timezone, currency, currencyExponent]);
  const grant = staffGrant(session, selection.role);
  useDeadline(grant?.expiresAt ? Date.parse(grant.expiresAt) : Infinity);
  const scope = { actorId: person?.personId, makerId: selection.makerId, marketId, currency: 'USD' };
  const finance = S.FinanceTarget.safeParse({ ...scope, role: 'FIN' });
  const support = S.SupportTarget.safeParse({ ...scope, role: 'SUP' });
  if (!grant || !finance.success || !support.success) {
    return <p role="status">{say('Subscription details unavailable.', 'تفاصيل الاشتراك غير متاحة.')}</p>;
  }
  const remount = Object.values(scope).join('/');
  return selection.role === 'FIN'
    ? <FinanceCases key={remount} target={finance.data} session={session} client={client.subscriptions} scope={storage.scope}/>
    : <SupportCase key={remount} target={support.data} session={session} client={client.subscriptions}/>;
}

function useProblem() {
  const { say } = useCopy();
  return {
    read: say('Subscription records could not be read. Refresh to try again.', 'تعذّرت قراءة سجلات الاشتراك. حدّث الصفحة وحاول مجددًا.'),
    refused: (code: string) => code === 'forbidden' ? say('You are not allowed to do this. Nothing was recorded.', 'غير مسموح لك بهذا الإجراء. لم يُسجّل شيء.')
      : say('This exception changed first. Nothing was recorded. Check the current evidence.', 'تغيّر هذا الاستثناء قبل ذلك. لم يُسجّل شيء. تحقّق من الأدلة الحالية.'),
    unsent: say('Another request is in progress, or this browser cannot keep a safe record. Nothing was sent.',
      'هناك طلب آخر قيد التنفيذ أو لا يستطيع هذا المتصفح حفظ سجل آمن. لم يُرسل شيء.'),
  };
}

function SupportCase({ target: initial, session, client }: { target: S.SupportTarget; session: StaffSession; client: Client }) {
  const [target] = useState(initial);
  const problem = useProblem();
  const selection = { role: 'SUP', makerId: target.makerId } as const;
  const { value, error } = useRead(useCallback(async () =>
    captureSubscriptionRead(session, { role: 'SUP', makerId: target.makerId }, await client.history(target)), [client, session, target]));
  if (error) return <p role="alert" className="notice error">{problem.read}</p>;
  return value ? <SubscriptionAdmin session={session} selection={selection} read={value}/> : null;
}

function FinanceCases({ target: initial, session, client, scope }: { target: S.FinanceTarget; session: StaffSession; client: Client; scope: string }) {
  const [target] = useState(initial);
  const { locale } = useLocale();
  const { say, label, number } = useCopy();
  const problem = useProblem();
  const stamp = calendar(locale, session.market!.timezone);
  const [cursor, setCursor] = useState<string>();
  const [invoiceId, setInvoiceId] = useState<string>();
  const list = useRead(useCallback(() => client.exceptions(target, { limit: 20, ...(cursor && { cursor }) }), [client, target, cursor]));
  const read = useCallback(async (invoice: string) => {
    const payload = await client.reconciliation(target, invoice);
    return { payload, capture: captureSubscriptionRead(session, { role: 'FIN', makerId: target.makerId, invoiceId: invoice }, payload) };
  }, [client, session, target]);
  const detail = useRead(useMemo(() => invoiceId ? () => read(invoiceId) : null, [invoiceId, read]));
  const command = useSubscriptionCommand({ scope, actorId: target.actorId, schema: Explain,
    send: useCallback((c: Explain, idempotencyKey: string) => client.explain(c.target, c.finding, c.explanation, { idempotencyKey }), [client]) });
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const [checked, setChecked] = useState<Explain | 'failed' | null>(null);

  async function run(outcome: Promise<CommandOutcome<S.Investigation>>) {
    setSending(true);
    setMessage(null);
    const result = await outcome;
    if (result.status === 'done') setMessage({ failed: false, text: say('Step recorded. The exception stays open until an approved remedy resolves it.',
      'سُجّلت الخطوة. يبقى الاستثناء مفتوحًا إلى أن يحلّه إجراء معتمد.') });
    else if (result.status === 'rejected') setMessage({ failed: true, text: problem.refused(result.error.code) });
    else if (result.status !== 'unconfirmed') setMessage({ failed: true, text: problem.unsent });
    if (result.status !== 'unconfirmed') await Promise.all([list.reload(), detail.reload()]);
    setSending(false);
  }
  const pending = sending ? null : command.pending;
  const title = say('Subscription exceptions', 'استثناءات الاشتراك');
  return <>
    {pending && <div role="alert" className="notice">
      <p><strong>{say('The result is not confirmed.', 'النتيجة غير مؤكدة.')}</strong> {say('The step may already be recorded. Check before sending it again.',
        'ربما سُجّلت الخطوة بالفعل. تحقّق قبل إرسالها مجددًا.')}</p>
      <p>{label(pending.finding.reason)} · {label(pending.explanation)} · <bdi dir="ltr">{pending.finding.invoiceId}</bdi></p>
      {checked === 'failed' && <p>{problem.read}</p>}
      <div className="actions">
        <button type="button" className={checked === pending ? 'secondary' : ''} onClick={async () => {
          // The saved step names its own maker, which may differ from the one on screen.
          try { await client.reconciliation(pending.target, pending.finding.invoiceId); setChecked(pending); } catch { setChecked('failed'); }
        }}>{say('Check the evidence', 'التحقق من الأدلة')}</button>{' '}
        {checked === pending && <button type="button" onClick={() => void run(command.replay())}>{say('Send the same request again', 'إرسال الطلب نفسه مجددًا')}</button>}
      </div>
    </div>}
    {!sending && command.occupied && !command.pending && <p role="alert" className="notice">
      {say('Another subscription request from this account is not confirmed. Finish it first.', 'هناك طلب اشتراك آخر من هذا الحساب لم يُؤكَّد. أكمله أولًا.')}</p>}
    {message && <p role={message.failed ? 'alert' : 'status'} className={`notice ${message.failed ? 'error' : ''}`}>{message.text}</p>}
    {list.error || detail.error ? <p role="alert" className="notice error">{problem.read}</p> : null}
    <section className={styles.panel} aria-label={title}>
      <h2>{title}</h2>
      {list.value?.items.length === 0 && <p>{say('No open exceptions', 'لا توجد استثناءات مفتوحة')}</p>}
      {list.value?.items.map(f => <article key={key(f)} className={styles.finding}>
        <strong>{label(f.reason)}</strong> · <span>{label(f.status)}</span>
        <p>{say('Opened', 'تاريخ الفتح')} {stamp?.(f.openedAt)} · {say('Version', 'الإصدار')} {number(f.version)}</p>
        <button type="button" className="secondary" disabled={sending} onClick={() => { setMessage(null); setInvoiceId(f.invoiceId); }}>
          {say('Open evidence', 'فتح الأدلة')}</button>
      </article>)}
      <div className="actions">
        {cursor && <><button type="button" className="secondary" disabled={list.pending} onClick={() => setCursor(undefined)}>{say('First page', 'الصفحة الأولى')}</button>{' '}</>}
        {list.value?.nextCursor && <><button type="button" className="secondary" disabled={list.pending}
          onClick={() => setCursor(list.value!.nextCursor!)}>{say('Next page', 'الصفحة التالية')}</button>{' '}</>}
        <button type="button" className="secondary" disabled={list.pending || sending}
          onClick={() => { setMessage(null); void list.reload(); void detail.reload(); }}>{say('Refresh', 'تحديث')}</button>
      </div>
    </section>
    {invoiceId && detail.value && <>
      {detail.value.payload.exceptions.map(f => <Step key={key(f) + f.version} finding={f} locked={sending || command.occupied || detail.pending || !!detail.error}
        record={explanation => void run(command.submit({ kind: 'explain', target, finding: f, explanation }))}/>)}
      <SubscriptionAdmin session={session} selection={{ role: 'FIN', makerId: target.makerId, invoiceId }} read={detail.value.capture}/>
    </>}
  </>;
}

/** Records what Finance is checking. It changes no money, consent or case outcome. */
function Step({ finding, locked, record }: { finding: S.Finding; locked: boolean; record: (explanation: S.Explanation) => void }) {
  const { say, label } = useCopy();
  const [choice, setChoice] = useState('');
  const explanation = S.Explanation.safeParse(choice);
  return <form className={styles.panel} onSubmit={event => {
    event.preventDefault();
    if (!explanation.success || locked) return;
    setChoice(''); // A second click must choose again.
    record(explanation.data);
  }}>
    <p><strong>{label(finding.reason)}</strong> · {say('Recording a step moves no money and does not resolve the exception.', 'تسجيل الخطوة لا ينقل أي أموال ولا يحلّ الاستثناء.')}</p>
    <label className="field">{say('Investigation step', 'خطوة التحقق')}
      <select value={choice} disabled={locked} onChange={event => setChoice(event.target.value)}>
        <option value="">{say('Choose a step', 'اختر خطوة')}</option>
        {S.Explanation.options.map(option => <option key={option} value={option}>{label(option)}</option>)}
      </select></label>
    <div className="actions"><button type="submit" disabled={!explanation.success || locked}>{say('Record step', 'تسجيل الخطوة')}</button></div>
  </form>;
}
