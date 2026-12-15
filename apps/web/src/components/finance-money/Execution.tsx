'use client';

import { ApiError, type CaseAudience, type CaseDetail, type CaseReceipt } from '@sah/contracts';
import { useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useWords } from '../resolution/copy';
import { Confirm, field, resetConfirmation } from '../resolution/shared';
import { financeAccess, useReviewedCommand } from './review';

function eligible(d: CaseDetail, actor: string) {
  if (d.status !== 'awaiting_execution' || d.currency !== 'USD' || d.issue !== 'missing_item' ||
    d.lineIds.length !== 1 || d.decision?.outcome !== 'maker_debit' || d.decision.reversed ||
    d.decision.owedRemedyId || d.decision.settlement || !d.pendingMinor || d.pendingMinor !== d.decision.amountMinor) return false;
  // Staff see actor IDs. Finance-only projections include details solely for the viewer's own events.
  const decision = d.events.findLastIndex(e => e.action === 'decide');
  return decision >= 0 && !d.events.some((e, i) =>
    ('actorId' in e ? e.actorId === actor : !!e.details) &&
    (e.role === 'maker' || e.role === 'customer' ||
      (i >= decision && ['decide', 'finance_review', 'release', 'review'].includes(e.action))));
}

export function Execution({ detail, audience, stale, onDone, onDenied }: {
  detail: CaseDetail; audience: CaseAudience; stale: boolean; onDone: (result: CaseReceipt) => void;
  onDenied: () => void;
}) {
  const api = useApi();
  if (!financeAccess(api) || !api.person || (audience !== 'staff' && audience !== 'finance') ||
    !eligible(detail, api.person.personId)) return null;
  return <ExecuteForm d={detail} actor={api.person.personId} audience={audience} stale={stale} onDone={onDone} onDenied={onDenied}/>;
}

function ExecuteForm({ d, actor, audience, stale, onDone, onDenied }: {
  d: CaseDetail; actor: string; audience: CaseAudience; stale: boolean; onDone: (result: CaseReceipt) => void;
  onDenied: () => void;
}) {
  const { client } = useApi();
  const { money } = useLocale();
  const { say, label } = useWords();
  const [reason, setReason] = useState('');
  const write = useReviewedCommand<CaseReceipt>('execute:' + d.caseId + ':' + d.version, async () => {
    const next = await client.caseDetails(d.caseId, audience);
    if (next.caseId !== d.caseId || next.orderId !== d.orderId || next.lineIds.join() !== d.lineIds.join()) return 'changed';
    if (next.version > d.version && next.events.some(e => e.action === 'execute') &&
      next.decision?.owedRemedyId && next.decision.amountMinor === d.pendingMinor) return 'recorded';
    return next.version === d.version && eligible(next, actor) && next.pendingMinor === d.pendingMinor ? 'ready' : 'changed';
  }, onDone, onDenied);

  if (write.stage === 'recorded') return <p role="status">{label('execute')} · {label('refresh')}</p>;
  return <form className="resolution-result" onChange={resetConfirmation} onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const note = field(data, 'reason');
    if (stale || write.stage !== 'idle' || !data.has('confirmed') || note.length < 3) return;
    void write.submit(JSON.stringify([d.orderId, d.pendingMinor, note]), async call => {
      const receipt = await client.caseAction(d.caseId, { type: 'execute', expectedVersion: d.version, reason: note }, call);
      if (receipt.caseId !== d.caseId || receipt.version !== d.version + 1 || receipt.status !== 'verifying') {
        throw new ApiError(0, 'response_identity_mismatch');
      }
      return receipt;
    });
  }}>
    <fieldset className="resolution-form" disabled={stale || write.stage !== 'idle'}>
      <legend>{say('Independent Finance execution', 'تنفيذ مستقل من المالية')}</legend>
      <p>{say('Record a refund obligation for', 'تسجيل التزام باسترداد مبلغ')} {money(d.pendingMinor, d.currency)}.
        {' '}{say('The refund still requires verification.', 'لا يزال الاسترداد بحاجة إلى التحقق.')}</p>
      <label className="field">{say('Execution reason', 'سبب التنفيذ')}
        <textarea name="reason" required minLength={3} maxLength={500} dir="auto" rows={3}
          value={reason} onChange={e => setReason(e.currentTarget.value)}/>
      </label>
      <Confirm>{say('I did not propose, approve, release or review this debit.',
        'لم أقترح هذا الخصم ولم أعتمده أو أُجزه أو أراجعه.')}</Confirm>
      <button disabled={reason.trim().length < 3}>{say('Record refund obligation', 'تسجيل التزام الاسترداد')}</button>
    </fieldset>
    {write.feedback}
  </form>;
}
