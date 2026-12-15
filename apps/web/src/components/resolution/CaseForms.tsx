'use client';

import { CaseAction, CaseIntake, MissingItemClaim, type CaseAudience, type CaseDetail, type CaseReceipt,
  type MissingItemReceipt, type Order } from '@sah/contracts';
import { useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { hasStaffRole } from '../../lib/staff-access';
import { useWords } from './copy';
import { Choice, Confirm, field, Input, integer, namedFounder, Note, Ref, resetConfirmation, useWrite } from './shared';

export type HelpOrder = Pick<Order, 'id' | 'currency' | 'status'> & {
  items: Pick<Order['items'][number], 'lineId' | 'title' | 'quantity'>[];
};
function Evidence() {
  const { say } = useWords();
  return <>
    <div className="resolution-fields">
      <Choice name="kind" title={say('Evidence type', 'نوع الدليل')} values={['photo','record','message','specification']}/>
      <Input name="reference" optional label={say('Evidence reference', 'مرجع الدليل')}/>
    </div>
    <p className="muted">{say('Optional. Use an existing reference, without links or contact details.',
      'اختياري. استخدم مرجعًا موجودًا دون روابط أو بيانات اتصال.')}</p>
  </>;
}
const evidence = (data: FormData) => field(data, 'reference')
  ? [{ kind: field(data, 'kind'), reference: field(data, 'reference') }] : [];

export function Intake({ order, maker, onDone }: { order: HelpOrder; maker: boolean; onDone: (r: CaseReceipt) => void }) {
  const { client } = useApi();
  const { say } = useWords();
  const write = useWrite<CaseReceipt>(onDone);
  const issues = !maker && order.status === 'completed' ? ['missing_item','opening','safety','visible_defect','taste'] : ['safety'];
  const [issue, setIssue] = useState(issues[0]);
  return <form onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    write.send(call => client.openCase(order.id, CaseIntake.parse({
      issue, lineIds: data.getAll('lines'), statement: field(data, 'statement'),
      timeSensitive: data.has('urgent'), evidence: evidence(data),
    }), call));
  }}>
    <fieldset className="resolution-form" disabled={write.locked}>
      <Choice name="issue" title={say('Issue', 'المشكلة')} values={issues} value={issue} onChange={setIssue}/>
      {issue === 'safety' ? <p className="notice">{say('Safety reports always reach a specialist, including after 72 hours.',
        'تُحال بلاغات السلامة دائمًا إلى مختص حتى بعد ٧٢ ساعة.')}</p> :
        <label className="resolution-check"><input name="urgent" type="checkbox"/>{say('Time-sensitive issue', 'مشكلة عاجلة')}</label>}
      <fieldset><legend>{say('Which items are affected?', 'ما المنتجات المتأثرة؟')}</legend>
        {order.items.map(i => <label className="resolution-check" key={i.lineId}>
          <input type="checkbox" name="lines" value={i.lineId}/><bdi>{i.title} × {i.quantity}</bdi></label>)}</fieldset>
      <Note name="statement"/><Evidence/>
      <button>{say('Submit report', 'إرسال البلاغ')}</button>
    </fieldset>{write.feedback}
  </form>;
}

export function MissingItems({ order, onRefresh }: { order: HelpOrder; onRefresh: () => void }) {
  const { client } = useApi();
  const { say, label } = useWords();
  const { money } = useLocale();
  const [lineId, setLine] = useState(order.items[0]?.lineId);
  const item = order.items.find(i => i.lineId === lineId);
  const [whole, setWhole] = useState(false);
  const write = useWrite<MissingItemReceipt>(onRefresh, order.id);
  const result = write.result;
  if (!item) return null;
  if (result) return <div className="resolution-result" role="status">
    <h3>{result.alreadyConfirmed ? say('Previously recorded refund', 'استرداد مسجّل سابقًا') :
      say('Refund recorded', 'تم تسجيل الاسترداد')} · {money(result.amountMinor, order.currency)}</h3>
    <p>{say('Check the receipt for settlement. Recording a refund does not confirm that it arrived.',
      'راجع الإيصال للتحقق من التسوية. تسجيل الاسترداد لا يؤكد وصول المبلغ.')}</p>
    {result.allocation && <p>{say('Quantity', 'الكمية')} {result.allocation.quantity} · {say('Tax', 'الضريبة')} {money(result.allocation.taxMinor, order.currency)}
      {' · '}{say('Service fee', 'رسوم الخدمة')} {money(result.allocation.serviceFeeMinor, order.currency)}</p>}
    <Ref label={label('remedy')} value={result.owedRemedyId}/>
    <Ref label={say('Refund reference', 'مرجع الاسترداد')} value={result.refundId}/>
    <button type="button" className="secondary" onClick={write.reset}>{say('Report another item', 'الإبلاغ عن منتج آخر')}</button>
  </div>;
  return <form onChange={resetConfirmation} onSubmit={event => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const quantity = whole ? item.quantity : integer(field(data, 'quantity'));
    write.send(call => client.confirmMissingItem(order.id, MissingItemClaim.parse(whole ? { lineId } :
      { lineId, quantity: quantity <= item.quantity ? quantity : 0, eventId: call.idempotencyKey }), call),
    JSON.stringify([lineId, whole, quantity]));
  }}>
    <fieldset disabled={write.locked} className="resolution-form">
      <p>{say('Confirm only units you did not supply. Delivery stays on the order.', 'أكد الوحدات التي لم تُسلَّم فقط. تبقى رسوم التوصيل ضمن الطلب.')}</p>
      <label className="field">{label('item')}<select value={lineId} onChange={e => setLine(e.currentTarget.value)}>
        {order.items.map(i => <option key={i.lineId} value={i.lineId}>{i.title} × {i.quantity}</option>)}</select></label>
      <label className="resolution-check"><input type="checkbox" checked={whole} onChange={e => setWhole(e.currentTarget.checked)}/>
        {say('Entire order line', 'جميع وحدات هذا المنتج')}</label>
      {!whole && <Input numeric name="quantity" initial="1" key={lineId} label={say('Missing quantity', 'الكمية المفقودة')}/>}
      <Confirm key={lineId + whole}>{say('I confirm the missing items and request a refund.', 'أؤكد المنتجات المفقودة وأطلب استرداد قيمتها.')}</Confirm>
      <button>{say('Request refund', 'طلب الاسترداد')}</button>
    </fieldset>{write.feedback}
  </form>;
}

export function Actions({ detail: d, audience, onDone, stale }: {
  detail: CaseDetail; audience: CaseAudience; onDone: (r: CaseReceipt) => void; stale: boolean;
}) {
  const { person, client, marketId, market } = useApi();
  const { label, say } = useWords();
  const { money } = useLocale();
  const [choice, setChoice] = useState('');
  const [outcome, setOutcome] = useState('');
  const [scope, setScope] = useState('item');
  const write = useWrite<CaseReceipt>(onDone);
  if (!person) return null;
  const can = (roles: Parameters<typeof hasStaffRole>[1]) => hasStaffRole(person.grants, roles, marketId);
  const party = audience === 'customer' || audience === 'maker';
  const safety = d.issue === 'safety';
  const staff = !party && can(safety ? ['COMP'] : ['SUP','LEAD','OWN']);
  const options: string[] = [];
  if ((party || staff) && d.status !== 'closed') options.push('statement');
  if (audience === 'maker' && !d.decision?.makerResponse && !d.decision?.reversed && d.decision?.objectionDeadline
    && !d.overdue.includes('objection')) {
    if (['awaiting_maker','under_review'].includes(d.status)) options.push('object');
    if (d.status === 'awaiting_maker') options.push('accept');
  }
  if (party && d.decision && !['awaiting_finance','under_review'].includes(d.status)) options.push('appeal');
  if (staff && safety && ['escalated','assessed'].includes(d.status)) options.push('assess_safety');
  if (staff && ['open','assessed'].includes(d.status)) options.push('decide');
  if (!party && d.status === 'awaiting_finance') {
    if (can(['FIN'])) options.push('finance_review');
    if (can(['LEAD','OWN'])) options.push('withdraw');
  }
  if (!party && d.status === 'awaiting_maker' && d.overdue.includes('objection') && can(['FIN'])) options.push('release');
  if (!party && d.status === 'under_review' && namedFounder(person)) options.push('review');
  if (staff && ['decided','verifying','reversed'].includes(d.status)
    && (!d.decision?.owedRemedyId || d.decision.settlement === 'settled')) options.push('close');
  if (staff && d.decision && !['awaiting_finance','under_review'].includes(d.status)) options.push('reopen');
  if (!options.length) return null;
  const type = options.includes(choice) ? choice : '';
  const decide = type === 'decide';
  const assessment = type === 'assess_safety';
  const debit = decide && outcome === 'maker_debit';
  return <form onChange={resetConfirmation} onSubmit={e => {
    e.preventDefault();
    if (!type || stale) return;
    const data = new FormData(e.currentTarget);
    const body = {
      type, expectedVersion: d.version,
      ...(type === 'statement' ? { statement: field(data, 'statement'), evidence: evidence(data) } :
        type === 'accept' ? {} : { reason: field(data, 'reason') }),
      ...(type === 'reopen' && evidence(data).length ? { evidence: evidence(data) } : {}),
      ...(decide || type === 'review' ? { outcome } : {}),
      ...(debit ? { amountMinor: integer(field(data, 'amount')), corroboration: { kind: 'record', reference: field(data, 'record') } } : {}),
      ...(decide && outcome === 'owed' ? { owedRemedyId: field(data, 'remedy') } : {}),
      ...(assessment ? { scope, communication: field(data, 'communication'),
        ...(scope === 'batch' ? { batchRef: field(data, 'batch'), affectedOrderIds: field(data, 'orders').split(/[\s,،]+/) } : {}) } : {}),
    };
    write.send(call => client.caseAction(d.caseId, CaseAction.parse(body), call));
  }}>
    <fieldset className="resolution-form" disabled={write.locked || stale}>
      <Choice name="action" title={label('actions')} values={options} prompt value={type}
        onChange={value => { setChoice(value); setOutcome(''); setScope('item'); }}/>
      {type && <div key={type}>
        {(decide || type === 'review') && <Choice name="outcome" title={say('Outcome', 'النتيجة')} prompt
          values={!decide ? ['reverse','uphold'] : safety || d.issue === 'taste' ? ['no_remedy','owed'] : ['no_remedy','owed','maker_debit']}
          value={outcome} onChange={setOutcome}/>}
        {debit && <>
          <Input numeric name="amount" label={label('amountMinor') + ' · ' + d.currency}/>
          <Input name="record" label={say('Corroborating record reference', 'مرجع السجل المؤيد')}/>
        </>}
        {decide && outcome === 'owed' && <Input name="remedy" label={label('remedy')}/>}
        {assessment && <>
          <Choice name="scope" title={say('Affected scope', 'نطاق التأثير')} values={['item','batch','store']} value={scope} onChange={setScope}/>
          {scope === 'batch' && <>
            <Input name="batch" label={say('Batch reference', 'مرجع الدفعة')}/>
            <Input name="orders" initial={d.orderId} max={8000} label={say('Affected order IDs, comma separated', 'معرّفات الطلبات المتأثرة مفصولة بفواصل')}/>
          </>}
          <Note name="communication"/>
        </>}
        {type !== 'accept' && <Note name={type === 'statement' ? 'statement' : 'reason'}/>}
        {['statement','reopen'].includes(type) && <Evidence/>}
        {!['statement','object','appeal','reopen'].includes(type) && <Confirm key={outcome}>
          {label('confirm')}{type === 'accept' && ' · ' + money(d.pendingMinor, d.currency, market?.currencyExponent)}
        </Confirm>}
        <button>{say('Send response', 'إرسال الرد')}</button>
      </div>}
    </fieldset>{write.feedback}
  </form>;
}
