'use client';

import { ApiError, type CaseAudience, type CaseDetail, type CaseReceipt, type CaseSummary } from '@sah/contracts';
import { useCallback, useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { hasStaffRole } from '../../lib/staff-access';
import { Execution } from '../finance-money/Execution';
import { useOpsAudience } from '../finance-money/review';
import { Actions, Intake, MissingItems, type HelpOrder } from './CaseForms';
import { useWords } from './copy';
import { Instant, Problem, Ref } from './shared';

function History({ detail }: { detail: CaseDetail }) {
  const { say, label } = useWords();
  const { money } = useLocale();
  return <details className="resolution-history">
    <summary>{say('Case history', 'سجل الحالة')} · {detail.events.length}</summary>
    <ol>{detail.events.map(e => {
      const d = e.details;
      return <li key={e.version}>
        <strong>{label(e.role)} · {label(e.action)}</strong>
        <p className="muted"><Instant value={e.at}/></p>
        {'actorId' in e && <Ref label={label('actor')} value={e.actorId}/>}
        {e.outcome && <p>{label(e.outcome)}</p>}
        {d && <>
          {'statement' in d && <p dir="auto">{d.statement}</p>}
          {'reason' in d && <p dir="auto">{d.reason}</p>}
          {'amountMinor' in d && <p>{money(d.amountMinor, detail.currency)}</p>}
          {'owedRemedyId' in d && <Ref label={label('remedy')} value={d.owedRemedyId}/>}
          {'corroboration' in d && <Ref label={label('record')} value={d.corroboration.reference}/>}
          {'timeSensitive' in d && d.timeSensitive && <p>{say('Time-sensitive', 'عاجل')}</p>}
          {'evidence' in d && d.evidence?.map((proof, i) => <Ref key={i} label={label(proof.kind)} value={proof.reference}/>)}
          {'scope' in d && <>
            <p>{label(d.scope)}</p><p dir="auto">{d.communication}</p>
            {'batchRef' in d && <Ref label={label('batch')} value={d.batchRef}/>}
            {d.affectedOrders.map(o => <Ref key={o.orderId} label={label('orderId')} value={o.orderId}/>)}
          </>}
        </>}
      </li>;
    })}</ol>
  </details>;
}

function CaseRecord({ summary, audience, canView, onUpdated, back }: {
  summary: CaseSummary; audience: CaseAudience; canView: () => boolean; onUpdated: () => void; back: () => void;
}) {
  const { client } = useApi();
  const { label, say } = useWords();
  const { money } = useLocale();
  const [saved, setSaved] = useState<CaseReceipt | null>(null);
  const [execution, setExecution] = useState<CaseReceipt | null>(null);
  const [denied, setDenied] = useState(false);
  const load = useCallback(async () => {
    const result = await client.caseDetails(summary.caseId, audience);
    if (result.caseId !== summary.caseId || result.orderId !== summary.orderId || result.version < (saved?.version ?? summary.version)
      || result.issue !== summary.issue || result.lineIds.join() !== summary.lineIds.join()) {
      throw new ApiError(0, 'response_identity_mismatch');
    }
    return result;
  }, [client, summary, saved, audience]);
  // A Finance-only viewer loses case access when execution moves it to verification.
  const permitted = canView();
  const read = useRead(!permitted || execution || denied ? null : load);
  if (!permitted) return null;
  const d = !read.error && read.value;
  return <article className="resolution-detail">
    <div className="between">
      <button type="button" className="flat" onClick={back}>{say('Back to cases', 'العودة إلى الحالات')}</button>
      {!execution && !denied && <button type="button" className="secondary" disabled={read.pending} onClick={() => void read.reload()}>{label('refresh')}</button>}
    </div>
    {denied && <p role="alert">{say('Case unavailable. Ask Finance to verify the original request.',
      'الحالة غير متاحة. اطلب من المالية التحقق من الطلب الأصلي.')}</p>}
    {execution ? <div className="resolution-result">
      <p role="status">{label('execute')} · {label(execution.status)}</p>
      <Ref label={label('caseId')} value={execution.caseId}/>
    </div> : saved && <p className="notice" role="status">{say('Response recorded', 'تم تسجيل الرد')} · {label(saved.status)}</p>}
    {read.pending && <p role="status">{label('loading')}</p>}
    <Problem error={read.error}/>
    {d && <>
      <div className="between"><h3>{label(d.issue)}</h3><span className="resolution-pill">{label(d.status)}</span></div>
      <Ref label={label('caseId')} value={d.caseId}/>
      <Ref label={label('orderId')} value={d.orderId}/>
      {d.lineIds.map(id => <Ref key={id} label={say('Affected line', 'المنتج المتأثر')} value={id}/>)}
      <p className="muted">{say('Opened', 'فُتحت')} <Instant value={d.openedAt}/> · <bdi>{d.policyVersion}</bdi> · v{d.version}</p>
      {d.handoffAt && <p>{say('Handoff', 'التسليم')} <Instant value={d.handoffAt}/></p>}
      {d.late && <p className="notice">{say('Reported after the usual window', 'تم الإبلاغ بعد المهلة المعتادة')}</p>}
      {d.decision && <div className="resolution-result">
        <div className="between"><strong>{label(d.decision.outcome)}</strong>
          <strong>{money(d.decision.amountMinor, d.currency)}</strong></div>
        {d.decision.reversed && <p>{label('reversed')}</p>}
        {'reason' in d.decision && <p dir="auto">{d.decision.reason}</p>}
        {'aggregateMinor' in d.decision && d.decision.aggregateMinor !== undefined &&
          <p>{say('Combined remedies', 'إجمالي التعويضات')} · {money(d.decision.aggregateMinor, d.currency)}</p>}
        {d.decision.makerResponse && <p>{label('maker')} · {label(d.decision.makerResponse)}</p>}
        {d.status === 'under_review' && d.decision.objectionDeadline && !d.decision.makerResponse && !d.decision.reversed &&
          <p>{label('objection')} · <Instant value={d.decision.objectionDeadline}/></p>}
        {d.decision.owedRemedyId && <Ref label={label('remedy')} value={d.decision.owedRemedyId}/>}
        {d.decision.settlement && <p>{say('Refund status', 'حالة الاسترداد')} · {label(d.decision.settlement)}</p>}
        {d.pendingMinor > 0 && <p>{say('Pending', 'قيد الانتظار')} · {money(d.pendingMinor, d.currency)}</p>}
      </div>}
      {d.reviewMode && <h3>{label(d.reviewMode)}</h3>}
      <dl className="resolution-dates">{Object.entries(d.deadlines).map(([name, due]) => due &&
        <div key={name}><dt>{label(name === 'appeal' ? 'deadline' : name)}</dt>
          <dd><Instant value={due}/>{d.overdue.some(item => item === name) && <strong> · {say('Overdue', 'متأخر')}</strong>}</dd></div>)}</dl>
      <p className="muted">{label('note')}</p>
      <History detail={d}/>
      <Execution key={'execute-' + d.version} detail={d} audience={audience} stale={read.pending}
        onDenied={() => setDenied(true)}
        onDone={receipt => { setExecution(receipt); onUpdated(); }}/>
      <Actions key={d.version} detail={d} audience={audience} stale={read.pending}
        onDone={receipt => { setSaved(receipt); onUpdated(); }}/>
    </>}
  </article>;
}

function CaseBrowser({ order, viewer, onRefresh }: {
  order?: HelpOrder; viewer?: 'customer' | 'maker'; onRefresh?: () => void;
}) {
  const api = useApi();
  const { client, person, marketId } = api;
  const audienceCurrent = useOpsAudience(api);
  const canView = () => !!viewer || audienceCurrent();
  const { say, label } = useWords();
  const [display, setDisplay] = useState<'list' | 'intake' | 'missing'>('list');
  const [selected, setSelected] = useState<CaseSummary | null>(null);
  const [saved, setSaved] = useState<CaseReceipt | null>(null);
  const orderId = order?.id;
  const load = useCallback(() => orderId ? client.orderCases(orderId) : client.ops.cases(marketId), [client, marketId, orderId]);
  const permitted = canView();
  const list = useRead(permitted ? load : null);
  if (!permitted) return null;
  const refresh = () => { void list.reload(); onRefresh?.(); };
  const select = (next: typeof display) => { setDisplay(next); setSaved(null); };
  if (selected && person) {
    const audience = viewer ?? (selected.issue === 'safety' || hasStaffRole(person.grants, ['SUP','OWN','LEAD'], marketId)
      ? 'staff' : 'finance');
    return <CaseRecord summary={selected} audience={audience} canView={canView} onUpdated={refresh}
      back={() => { setSelected(null); refresh(); }}/>;
  }
  return <div className="resolution-browser">
    {order && <div className="actions">
      <button type="button" className="secondary" aria-pressed={display === 'intake'} onClick={() => select(display === 'intake' ? 'list' : 'intake')}>
        {viewer === 'maker' || order.status !== 'completed' ? say('Report a safety issue', 'الإبلاغ عن مشكلة سلامة') : say('Report a problem', 'الإبلاغ عن مشكلة')}
      </button>
      {viewer === 'maker' && order.status === 'completed' && <button type="button" className="secondary" aria-pressed={display === 'missing'}
        onClick={() => select(display === 'missing' ? 'list' : 'missing')}>{say('Report missing items', 'الإبلاغ عن منتجات مفقودة')}</button>}
    </div>}
    {saved && <div className="notice" role="status">
      <strong>{saved.status === 'escalated' ? say('Safety report escalated', 'أُحيل بلاغ السلامة للمختصين') : say('Report submitted', 'تم إرسال البلاغ')}</strong>
      <Ref label={label('caseId')} value={saved.caseId}/>
    </div>}
    {display === 'intake' && order && <Intake order={order} maker={viewer === 'maker'}
      onDone={receipt => { setSaved(receipt); setDisplay('list'); refresh(); }}/>}
    {display === 'missing' && order && <MissingItems order={order} onRefresh={refresh}/>}
    {display === 'list' && <>
      <div className="between"><h3>{say('Case history', 'سجل الحالات')}</h3>
        <button type="button" className="flat" disabled={list.pending} onClick={refresh}>{label('refresh')}</button></div>
      <Problem error={list.error}/>
      {list.pending && <p role="status">{label('loading')}</p>}
      {!list.error && list.value && (list.value.cases.length === 0 ? <p className="muted">{label('empty')}</p> :
        <div className="stack">{list.value.cases.map(entry =>
          <button key={entry.caseId} className="secondary resolution-line" disabled={list.pending}
            onClick={() => { setSaved(null); setSelected(entry); }}>
            <span>{label(entry.issue)}<small><Instant value={entry.openedAt}/> · <bdi>{entry.caseId.slice(-8)}</bdi></small></span>
            <span className="resolution-pill">{label(entry.status)}{entry.overdue.length > 0 && ' · ' + say('Overdue', 'متأخر')}</span>
          </button>)}</div>)}
    </>}
  </div>;
}

export function OrderSupport({ order, viewer, onRefresh }: {
  order: HelpOrder; viewer: 'customer' | 'maker'; onRefresh: () => void;
}) {
  const { say, label } = useWords();
  const { mode, person, marketId } = useApi();
  const [expanded, setExpanded] = useState(false);
  if (mode !== 'real' || !person) return null;
  return <section className="panel resolution" aria-label={label('cases')}>
    <div className="between"><h2>{label('cases')}</h2>
      <button type="button" className="secondary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? say('Hide help', 'إخفاء المساعدة') : say('Get order help', 'مساعدة في الطلب')}</button></div>
    {expanded && <CaseBrowser key={[person.personId, marketId, order.id, viewer].join()} order={order} viewer={viewer} onRefresh={onRefresh}/>}
  </section>;
}

export function StaffCases() {
  const { mode, person, marketId } = useApi();
  const { say, label } = useWords();
  const [expanded, setExpanded] = useState(false);
  if (mode !== 'real' || !person || !hasStaffRole(person.grants, ['SUP','LEAD','OWN','COMP','FIN'], marketId)) return null;
  return <section className="panel resolution" aria-label={label('cases')}>
    <div className="between"><h2>{label('cases')}</h2>
      <button type="button" className="secondary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? say('Hide queue', 'إخفاء القائمة') : say('View queue', 'عرض الحالات')}</button></div>
    {expanded && <CaseBrowser key={[person.personId, marketId].join()}/>}
  </section>;
}
