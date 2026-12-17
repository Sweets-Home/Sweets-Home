'use client';

import { ApiError, FinancePayouts, newIdempotencyKey } from '@sah/contracts';
import { useLayoutEffect, useRef, useState } from 'react';
import { useApi } from '../../../lib/api';
import { useLocale } from '../../../lib/locale';
import { useWords } from '../../resolution/copy';
import { Instant, Ref } from '../../resolution/shared';
import { financeAccess, useOpsAudience } from '../review';
import {
  choices, fingerprint, matchingReview, receiptFor, replace, restore, snapshot, startProof,
  type Choice, type Receipt,
} from './review';

type Stage = 'idle' | 'checking' | 'changed' | 'denied' | 'window' | 'early' | 'verify' | 'storage';
const denied = (error: unknown) => error instanceof ApiError && [401, 403, 404].includes(error.status);

export function PayoutRunControls({ statement }: { statement: FinancePayouts }) {
  const api = useApi();
  const { person, build, market, ownedMaker, storage } = api;
  if (!financeAccess(api) || !api.isSessionCurrent() || !person || !market || api.backendError ||
      build?.status !== 'ok' || !['sandbox', 'test'].includes(build.environment) ||
      statement.marketId !== market.id || statement.timezone !== market.timezone ||
      statement.currency !== market.currency || statement.makerId === ownedMaker?.id) return null;
  const parsed = FinancePayouts.safeParse(statement);
  if (!parsed.success) return null;
  const slot = JSON.stringify(['payout-run-v1', storage.scope, market.id, person.personId, statement.makerId, statement.currency]);
  return <RunReview key={slot} statement={parsed.data} slot={slot}/>;
}

function RunReview({ statement, slot }: { statement: FinancePayouts; slot: string }) {
  const api = useApi();
  const { client } = api;
  const audience = useOpsAudience(api);
  const { say } = useWords();
  const { money } = useLocale();
  const [memory, setMemory] = useState(() => restore(slot));
  const [result, setResult] = useState<Receipt | null>(null);
  const [stage, setStage] = useState<Stage>('idle');
  const [selected, setSelected] = useState(0);
  const [confirmed, setConfirmed] = useState<string | null>(null);
  const active = useRef<typeof client | null>(null);
  const busy = useRef(false);
  useLayoutEffect(() => {
    active.current = client;
    return () => { active.current = null; };
  }, [client]);
  const current = () => active.current === client && audience() && financeAccess(api);
  const options = memory ? choices(statement, memory) : [];
  const choice = options[selected];
  const pending = memory?.pending;
  const target = { makerId: statement.makerId, marketId: statement.marketId };

  async function submit(option: Choice) {
    if (!memory || stage !== 'idle' || busy.current || !current() || confirmed !== snapshot(option)) return;
    busy.current = true;
    setConfirmed(null);
    setStage('checking');
    try {
      const { action, target: { runDate } } = option;
      let refreshed: FinancePayouts;
      try {
        refreshed = await client.ops.payouts(target);
      } catch (error) {
        return setStage(denied(error) ? 'denied' : 'verify');
      }
      if (!current()) return;
      const verified = matchingReview(refreshed, option, memory);
      if (!verified) return setStage('changed');
      const key = pending?.key ?? newIdempotencyKey();
      const digest = await fingerprint(JSON.stringify([key, snapshot(verified)]));
      if (pending && pending.digest !== digest) return setStage('changed');
      const previous = memory.receipts[runDate];
      if (previous && previous.digest !== await fingerprint(snapshot(verified))) return setStage('changed');
      if (!current()) return;

      const saved = { ...memory, pending: { action, runDate, key, digest } };
      replace(slot, memory, saved);
      let receipt: Receipt;
      try {
        const call = { idempotencyKey: key };
        const response = action === 'schedule' ? await client.ops.schedulePayoutRun(verified.target, call)
          : await client.ops.startPayoutRun(verified.seal!, call);
        receipt = receiptFor(response, verified);
      } catch (error) {
        if (!current()) return;
        if (denied(error)) return setStage('denied');
        // A first timing refusal proves no commit. A retry cannot rule out an earlier commit.
        if (!pending && error instanceof ApiError && error.status === 409 &&
            ((action === 'schedule' && error.code === 'outside_payout_window') ||
             (action === 'start' && error.code === 'payout_not_due'))) {
          replace(slot, saved, memory);
          return setStage(action === 'schedule' ? 'window' : 'early');
        }
        try {
          const latest = await client.ops.payouts(target);
          if (!current()) return;
          if (!matchingReview(latest, verified, saved)) return setStage('verify');
          setMemory(saved);
          setSelected(0);
          setStage('idle');
        } catch (problem) {
          setStage(denied(problem) ? 'denied' : 'verify');
        }
        return;
      }
      if (!current()) return;
      const proof = { state: receipt.state, digest: await startProof(verified, receipt) };
      if (!current()) return;
      replace(slot, saved, { pending: null, receipts: { ...memory.receipts, [runDate]: proof } });
      setResult(receipt);
    } catch {
      setStage('storage');
    } finally {
      busy.current = false;
    }
  }

  if (!audience() || !financeAccess(api)) return null;
  if (result) return <RunReceipt receipt={result}/>;
  if (stage === 'checking') return <p role="status">{say('Verifying the payout…', 'جارٍ التحقق من الدفعة…')}</p>;
  const messages = {
    storage: say('Cannot verify the saved request. Check tab storage and review the payout before continuing.',
      'تعذّر التحقق من الطلب المحفوظ. تحقّق من تخزين علامة التبويب وراجع الدفعة قبل المتابعة.'),
    changed: say('Payout details changed. Review payouts again before taking any action.',
      'تغيّرت تفاصيل الدفعة. راجع المستحقات مجددًا قبل أي إجراء.'),
    verify: say('The result is unconfirmed. Reconcile the original run before continuing.',
      'لم يتم تأكيد النتيجة. طابق بيانات الدورة الأصلية قبل المتابعة.'),
    denied: say('Access unavailable. Ask Finance to verify the original request.',
      'تعذّر الوصول. اطلب من المالية التحقق من الطلب الأصلي.'),
    window: say('Outside the scheduling window. Review eligible payouts again between the cutoff and the run time.',
      'خارج فترة الجدولة. راجع المستحقات المؤهلة مجددًا بين موعد الإقفال وموعد التنفيذ.'),
    early: say('The run is not due yet. Review payouts again at the scheduled time.',
      'لم يحِن موعد الدفعة بعد. راجع المستحقات مجددًا في الموعد المحدد.'),
  };
  if (!memory || stage !== 'idle' || (!choice && pending)) {
    const issue = !memory ? 'storage' : stage === 'idle' ? 'verify' : stage;
    return <p role="alert" className="notice error">{messages[issue]}</p>;
  }
  if (!choice) return null;
  const { action, target: run, seal } = choice;
  const starting = action === 'start';
  const checked = confirmed === snapshot(choice);
  return <form className="resolution-result" onSubmit={event => {
    event.preventDefault();
    void submit(choice);
  }}>
    <fieldset className="resolution-form">
      <legend>{say('Sandbox payout run', 'دفعة تجريبية')}</legend>
      {pending && <p className="notice error" role="alert">{say('Previous request unconfirmed. Only retry the original action.',
        'لم يتم تأكيد الطلب السابق. أعد محاولة الإجراء الأصلي فقط.')}</p>}
      {options.length > 1 && <label className="field">{say('Choose a payout run', 'اختر دورة صرف')}
        <select value={selected} onChange={e => { setSelected(Number(e.target.value)); setConfirmed(null); }}>
          {options.map((o, i) => <option key={o.target.runDate} value={i}>
            {o.action === 'schedule' ? say('Schedule', 'جدولة') : say('Start', 'بدء')} · {o.target.runDate}
          </option>)}
        </select>
      </label>}
      <p className="between"><strong>{starting ? say('Start scheduled batch', 'بدء المجموعة المجدولة') :
        say('Schedule eligible proceeds', 'جدولة المستحقات المؤهلة')}</strong><bdi>{money(run.netMinor, run.currency)}</bdi></p>
      <p>{say('Cutoff', 'آخر موعد للأهلية')} · <Instant value={run.cutoffAt}/></p>
      <p>{say('Run time', 'موعد الصرف')} · <Instant value={run.runAt}/></p>
      {seal && <Ref label={say('Batch ID', 'معرّف المجموعة')} value={seal.batchId}/>}
      <p>{starting ? say('Finance must start this run explicitly. The server checks the due time before queueing.',
        'يجب على المالية بدء هذه الدفعة صراحةً. يتحقّق الخادم من الموعد قبل إدراجها في قائمة المعالجة.') :
        say('Schedule after the cutoff and by the run time. Scheduling alone does not start a payout.',
          'جدوِل الدفعة بعد آخر موعد للأهلية وحتى موعد الصرف. الجدولة وحدها لا تبدأ الدفعة.')}</p>
      <label className="resolution-check"><input type="checkbox" required checked={checked}
        onChange={e => setConfirmed(e.target.checked ? snapshot(choice) : null)}/>
        {say('I reviewed the maker, amount and run time for this action.', 'راجعت الصانع والمبلغ وموعد الصرف لهذا الإجراء.')}
      </label>
      <button type="submit" disabled={!checked}>{pending ? say('Retry original request', 'إعادة محاولة الطلب الأصلي') :
        starting ? say('Start payout', 'بدء الدفعة') : say('Schedule payout', 'جدولة الدفعة')}</button>
    </fieldset>
  </form>;
}

function RunReceipt({ receipt: r }: { receipt: Receipt }) {
  const { say } = useWords();
  const { money } = useLocale();
  return <div className="resolution-result">
    <h3 role="status">{r.state === 'scheduled' ? say('Payout scheduled', 'تمت جدولة الدفعة') :
      say('Payout queued for processing', 'أُدرجت الدفعة في قائمة المعالجة')}</h3>
    <p className="between"><bdi>{r.runDate}</bdi><strong>{money(r.netMinor, r.currency)}</strong></p>
    <Ref label={say('Batch ID', 'معرّف المجموعة')} value={r.batchId}/>
    <p>{say('Scheduled at', 'تمت الجدولة في')} · <Instant value={r.scheduledAt}/></p>
    <p>{say('Run time', 'موعد الصرف')} · <Instant value={r.runAt}/></p>
    {r.state === 'queued' && <>
      <Ref label={say('Attempt ID', 'معرّف المحاولة')} value={r.attemptId}/>
      <p>{say('Queued at', 'وقت الإدراج')} · <Instant value={r.queuedAt}/></p>
    </>}
    <p>{say('Review payouts again for current status. This receipt does not confirm a transfer or bank arrival.',
      'راجع المستحقات مجددًا لمعرفة الحالة الحالية. لا يؤكد هذا الإيصال التحويل أو وصول الدفعة إلى البنك.')}</p>
  </div>;
}
