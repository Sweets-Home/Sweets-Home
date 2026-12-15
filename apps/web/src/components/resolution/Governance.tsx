'use client';

import { ApiError, GovernanceProposal, type GovernanceReceipt, type GovernanceReview, type SuspensionReceipt } from '@sah/contracts';
import { useCallback, useState } from 'react';
import { z } from 'zod';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useWords } from './copy';
import { Choice, Confirm, field, Input, Instant, integer, namedFounder, Note, Problem, Ref, resetConfirmation, useWrite } from './shared';

function Lookup({ id, onLoad, maker }: { id: string; onLoad: (id: string) => void; maker?: boolean }) {
  const { label, say } = useWords();
  const [invalid, setInvalid] = useState(false);
  return <form className="resolution-lookup" onChange={() => { setInvalid(false); onLoad(''); }} onSubmit={e => {
    e.preventDefault();
    const id = z.uuid().toLowerCase().safeParse(field(new FormData(e.currentTarget), 'id'));
    setInvalid(!id.success);
    onLoad(id.success ? id.data : '');
  }}>
    <Input name="id" label={label('id')} initial={id}/>
    <button>{maker ? say('Load notice', 'عرض الإشعار') : label('lookup')}</button>
    {invalid && <p role="alert">{say('Enter the complete request ID.', 'أدخل معرّف الطلب كاملًا.')}</p>}
  </form>;
}

function Notice({ id }: { id: string }) {
  const { client } = useApi();
  const { label, say } = useWords();
  const load = useCallback(() => client.suspension(id), [client, id]);
  const read = useRead(load);
  const write = useWrite<SuspensionReceipt>(() => { void read.reload(); });
  const n = read.value;
  const responding = n?.phase === 'initial' && n.status === 'pending' && !n.response;
  const appealing = n?.status === 'suspended' && !n.appeal;
  return <>
    <Problem error={read.error}/>
    {read.pending && <p role="status">{label('loading')}</p>}
    {!read.error && n && <>
      <div className="between"><h3>{label(n.status)}</h3>
        <button className="flat" disabled={read.pending} onClick={() => void read.reload()}>{label('refresh')}</button></div>
      <Ref label={label('id')} value={n.requestId}/>
      <p dir="auto">{n.reason}</p>
      <p className="notice">{n.effect === 'new_orders_restricted'
        ? say('New orders are restricted. Existing orders, refunds and payables still need attention.',
          'أُوقفت الطلبات الجديدة. تستمر مسؤوليات الطلبات الحالية والمبالغ المستردة والمستحقات.')
        : say('This notice does not restrict new orders.', 'هذا الإشعار لا يقيّد الطلبات الجديدة.')}</p>
      <p>{label(n.phase)}{n.disagreement && ' · ' + say('Founders disagree', 'لا يوجد اتفاق بين المؤسسين')}</p>
      <p>{label('responseDueAt')} · <Instant value={n.responseDueAt}/></p>
      {n.response && <p dir="auto">{n.response}</p>}
      {n.appealBy && <p>{say('Appeal by', 'آخر موعد للاعتراض')} · <Instant value={n.appealBy}/></p>}
      {n.appeal && <p dir="auto">{n.appeal}</p>}
      {(responding || appealing) && write.result?.recorded !== (responding ? 'response' : 'appeal') &&
        <form key={n.phase + n.status} onSubmit={e => {
          e.preventDefault();
          const body = { statement: field(new FormData(e.currentTarget), 'statement') };
          write.send(call => responding ? client.respondToSuspension(id, body, call) : client.appealSuspension(id, body, call));
        }}>
          <fieldset className="resolution-form" disabled={write.locked || read.pending}>
            <Note name="statement" max={500}/>
            <button>{responding ? say('Send response', 'إرسال الرد') : say('Submit appeal', 'تقديم اعتراض')}</button>
          </fieldset>
        </form>}
    </>}
    {write.feedback}
    {write.result && <p role="status" className="notice">{label(write.result.recorded)} · {label('recorded')}</p>}
  </>;
}

export function MakerNotice() {
  const { mode, person, marketId } = useApi();
  const { say } = useWords();
  const [open, setOpen] = useState(false);
  const [id, setId] = useState('');
  if (mode !== 'real' || !person) return null;
  const title = say('Review suspension notice', 'مراجعة إشعار الإيقاف');
  return <section className="panel resolution" aria-label={title}>
    <div className="between"><h2>{say('Account notices', 'إشعارات الحساب')}</h2>
      <button className="secondary" aria-expanded={open} onClick={() => setOpen(!open)}>{title}</button></div>
    {open && <><Lookup id={id} onLoad={setId} maker/>
      {id && <Notice key={[id,person.personId,marketId].join()} id={id}/>}</>}
  </section>;
}

function Proposal({ onSaved }: { onSaved: (id: string) => void }) {
  const { client, market, person } = useApi();
  const { say, label } = useWords();
  const [action, setAction] = useState('suspend');
  const [role, setRole] = useState('FIN');
  const write = useWrite<GovernanceReceipt>();
  if (!market || !person) return null;
  const grant = action === 'grant' || action === 'revoke';
  const receipt = write.result;
  if (receipt) return <div className="resolution-result" role="status">
    <p>{say('Proposal saved. Share the request ID with the other founder.', 'حُفظ المقترح. شارك المعرّف مع المؤسس الآخر.')}</p>
    <Ref label={label('id')} value={receipt.requestId}/>
    <button onClick={() => onSaved(receipt.requestId)}>{say('Review proposal', 'مراجعة المقترح')}</button>
  </div>;
  const stamp = (name: string) => <Input name={name} optional={name === 'expiresAt'}
    label={label(name) + ' · UTC (YYYY-MM-DDTHH:mm:ss.sssZ)'}/>;
  return <form onChange={resetConfirmation} onSubmit={e => {
    e.preventDefault();
    const data = new FormData(e.currentTarget);
    const value = (key: string) => field(data, key);
    const body = {
      action, reason: value('reason'),
      ...(grant ? { personId: value('personId'), role, expiresAt: value('expiresAt') || null,
        marketId: role === 'OWN' || data.has('platform') ? null : market.id,
        ...(action === 'revoke' ? { grantId: value('grantId') } : {}) } : {}),
      ...(action === 'suspend' ? { marketId: market.id, makerId: value('makerId'), evidenceRef: value('evidenceRef'),
        responseDueAt: value('responseDueAt') } : {}),
      ...(action === 'platform_bank' ? { providerChangeRef: value('providerChangeRef') } : {}),
      ...(action === 'refund_limit' ? { marketId: market.id, currency: market.currency, amountMinor: integer(value('amountMinor')),
        role: value('role') } : {}),
    };
    write.send(call => {
      const parsed = GovernanceProposal.parse(body);
      if (!namedFounder(person) || ('personId' in parsed && parsed.personId === person.personId)) {
        throw new ApiError(403, 'self_governance_forbidden');
      }
      return client.ops.proposeGovernance(parsed, call);
    });
  }}>
    <fieldset className="resolution-form" disabled={write.locked}>
      <Choice title={label('action')} name="action" values={['suspend','grant','revoke','refund_limit','platform_bank']}
        value={action} onChange={value => { setAction(value); setRole('FIN'); }}/>
      <div key={action}>
        {grant && <>
          <Input name="personId" label={label('personId')}/>
          <Choice title={label('role')} name="role" values={['FIN','OWN']} value={role} onChange={setRole}/>
          {role === 'FIN' ? <label className="resolution-check"><input type="checkbox" name="platform"/>
            {say('All markets', 'جميع الأسواق')}</label> : <p>{say('All markets', 'جميع الأسواق')}</p>}
          {action === 'revoke' && <Input name="grantId" label={label('grantId')}/>}
          {stamp('expiresAt')}<p className="muted">{say('Leave empty for no expiry.', 'اترك الحقل فارغًا لصلاحية غير محددة المدة.')}</p>
        </>}
        {action === 'refund_limit' && <>
          <Choice title={label('role')} name="role" values={['SUP','LEAD','OWN']}/>
          <Input numeric name="amountMinor" label={label('amountMinor') + ' · ' + market.currency}/>
        </>}
        {action === 'platform_bank' && <>
          <p className="notice">{say('Use the provider change ID only. Never enter bank details.', 'استخدم معرّف التغيير لدى المزوّد فقط. لا تُدخل بيانات مصرفية.')}</p>
          <Input name="providerChangeRef" label={label('providerChangeRef')}/>
        </>}
        {action === 'suspend' && <>
          <Input name="makerId" label={label('makerId')}/>
          <Input name="evidenceRef" label={label('evidenceRef')}/>
          {stamp('responseDueAt')}
        </>}
        <Note max={500}/>
        <Confirm>{say('I reviewed the scope and evidence.', 'راجعت النطاق والأدلة.')}</Confirm>
        <button>{say('Submit proposal', 'إرسال المقترح')}</button>
      </div>
    </fieldset>{write.feedback}
  </form>;
}

function Terms({ terms }: { terms: GovernanceProposal }) {
  const { say, label } = useWords();
  const { money } = useLocale();
  return <div className="resolution-result"><h3>{label(terms.action)}</h3>
    <p dir="auto">{terms.reason}</p>
    {Object.entries(terms).map(([key, value]) => {
      if (key === 'reason' || key === 'action') return null;
      if (key === 'role') return <p key={key}>{label(key)} · {label(String(value))}</p>;
      if (key === 'amountMinor' && 'currency' in terms) return <p key={key}>{label('amount')} · {money(terms.amountMinor, terms.currency)}</p>;
      if (key === 'marketId' && !value) return <p key={key}>{say('All markets', 'جميع الأسواق')}</p>;
      if (key === 'expiresAt' && !value) return <p key={key}>{say('No expiry', 'لا تنتهي الصلاحية')}</p>;
      if (key === 'expiresAt' || key === 'responseDueAt') return <p key={key}>{label(key)} · <Instant value={String(value)}/></p>;
      return <Ref key={key} label={label(key)} value={String(value)}/>;
    })}
  </div>;
}

function Vote({ review: r, reload, pending }: { review: GovernanceReview; reload: () => void; pending: boolean }) {
  const { client, person } = useApi();
  const { say, label } = useWords();
  const write = useWrite<GovernanceReceipt>(reload);
  if (!person) return null;
  const eligible = r.status === 'pending' && !r.disagreement && !r.votes.some(v => v.actorId === person.personId)
    && r.subjectPersonId !== person.personId;
  return <>
    {eligible && !write.result && <form onChange={resetConfirmation} onSubmit={e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      const body = { termsHash: r.termsHash, decision: field(data, 'decision') as 'approve'|'reject'|'uphold'|'lift', reason: field(data, 'reason') };
      write.send(call => {
        if (!namedFounder(person)) throw new ApiError(403, 'founder_required');
        return client.ops.decideGovernance(r.requestId, body, call);
      });
    }}>
      <fieldset disabled={write.locked || pending} className="resolution-form">
        <Choice title={say('Your decision', 'قرارك')} name="decision" prompt
          values={r.phase === 'initial' ? ['approve','reject'] : ['lift','uphold']}/>
        <Note max={500}/><Confirm>{say('I reviewed these terms and the evidence.', 'راجعت هذه الشروط والأدلة.')}</Confirm>
        <button>{say('Record vote', 'تسجيل التصويت')}</button>
      </fieldset>
    </form>}
    {write.feedback}
    {write.result && <p role="status">{say('Vote recorded', 'تم تسجيل التصويت')} · {label(write.result.status)}</p>}
  </>;
}

function Review({ id }: { id: string }) {
  const { client, marketId } = useApi();
  const { label, say } = useWords();
  const load = useCallback(async () => {
    const result = await client.ops.governance(id);
    if (result.marketId && result.marketId !== marketId) throw new ApiError(404, 'market_not_found');
    return result;
  }, [client, id, marketId]);
  const read = useRead(load);
  const r = read.value;
  return <>
    <div className="between"><h3>{say('Founder review', 'مراجعة المؤسسين')}</h3>
      <button className="flat" disabled={read.pending} onClick={() => void read.reload()}>{label('refresh')}</button></div>
    <Problem error={read.error}/>
    {read.pending && <p role="status">{label('loading')}</p>}
    {!read.error && r && <>
      <Ref label={label('id')} value={r.requestId}/>
      <Ref label={say('Proposed by', 'صاحب المقترح')} value={r.proposedBy}/>
      <p>{label(r.phase)} · {label(r.status)} · {r.votes.length}/2</p>
      {r.disagreement && <p className="notice">{say('Founders disagree. The current setting stays in place.',
        'لم يتفق المؤسسان. تبقى الإعدادات الحالية سارية.')}</p>}
      <Terms terms={r.terms}/>
      {r.response && <p>{label('response')} · <bdi>{r.response}</bdi></p>}
      {r.appeal && <p>{label('appeal')} · <bdi>{r.appeal}</bdi></p>}
      {r.appealBy && <p>{say('Appeal by', 'آخر موعد للاعتراض')} · <Instant value={r.appealBy}/></p>}
      <Ref label={say('Terms hash', 'بصمة الشروط')} value={r.termsHash}/>
      <details className="resolution-history"><summary>{say('Current setting and history', 'الإعداد الحالي والسجل')}</summary>
        {r.current ? <><p>{label(r.current.status)}</p><Terms terms={r.current.terms}/></> :
          <p>{say('No recorded setting', 'لا يوجد إعداد مسجّل')}</p>}
        <ol>{r.history.map((event, idx) => <li key={idx}>
          <strong>{label(event.kind)} · {label(event.phase)}</strong>
          <p><Instant value={event.at}/></p>
          {event.actorId && <Ref label={label('actor')} value={event.actorId}/>}
          {event.kind === 'vote' && <p>{label(event.payload.decision)} · <bdi>{event.payload.reason}</bdi></p>}
          {event.kind === 'execution' && <p>{label(event.payload.status)}</p>}
          {'grantId' in event.payload && <Ref label={label('grantId')} value={event.payload.grantId}/>}
        </li>)}</ol>
      </details>
      <Vote key={r.termsHash} review={r} pending={read.pending} reload={() => void read.reload()}/>
    </>}
  </>;
}

export function FounderDesk() {
  const { mode, person, marketId } = useApi();
  const { say } = useWords();
  const [display, setDisplay] = useState<'new'|'review'|null>(null);
  const [id, setId] = useState('');
  if (mode !== 'real' || !person || !namedFounder(person)) return null;
  const title = say('Founder decisions', 'قرارات المؤسسين');
  return <section className="panel resolution" aria-label={title}>
    <h2>{title}</h2><p className="muted">{say('Two founders must agree before a change takes effect.', 'يلزم اتفاق المؤسسين قبل تطبيق التغيير.')}</p>
    <div className="actions">
      <button className="secondary" aria-expanded={display === 'review'} onClick={() => setDisplay(display === 'review' ? null : 'review')}>
        {say('Review request', 'مراجعة الطلب')}</button>
      <button className="secondary" aria-expanded={display === 'new'} onClick={() => setDisplay(display === 'new' ? null : 'new')}>
        {say('New proposal', 'مقترح جديد')}</button>
    </div>
    {display === 'new' && <Proposal onSaved={next => { setId(next); setDisplay('review'); }}/>}
    {display === 'review' && <><Lookup id={id} onLoad={setId}/>{id && <Review key={[person.personId,marketId,id].join()} id={id}/>}</>}
  </section>;
}
