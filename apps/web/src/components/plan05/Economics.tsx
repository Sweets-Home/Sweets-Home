'use client';

import { useCallback, useState } from 'react';
import { ApiError, type EconomicsTrace, type MakerEconomics } from '@sah/contracts';
import { localTimeWithOffset } from '@sah/domain';
import { normalizeDigits } from '@sah/i18n';
import { useApi } from '../../lib/api';
import { useRead } from '../../lib/read';
import { Fault, field, key, own, PlanStyle, scopeKey, usePermit, useTask, useWords } from './copy';

export function monday(zone: string, next = false) {
  const day = new Date(localTimeWithOffset(new Date(), zone).slice(0, 10) + 'T00:00Z');
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7 + (next ? 7 : 0));
  return day.toISOString().slice(0, 10);
}

export function MakerEconomicsPanel() {
  const api = useApi();
  return own(api) ? <Weekly key={scopeKey(api)}/> : null;
}

function Weekly() {
  const { client, marketId, ownedMaker, market } = useApi();
  const { s, ui, label, time, number } = useWords();
  const makerId = ownedMaker!.id;
  const { currency, timezone } = market!;
  const [query, setQuery] = useState<{week: string; version?: number; cursor?: string}>(() => ({ week: monday(timezone) }));
  const load = useCallback(() => {
    const {week, ...options} = query;
    return client.getMakerEconomics(week, { makerId, marketId, currency, ...options, limit: 10 });
  }, [query, client, makerId, marketId, currency]);
  const weeks = useRead(load);
  const rules = useRead(useCallback(() => client.getMakerTierPolicy(), [client]));
  const w = !weeks.error ? weeks.value : null;
  const notices = rules.error || !rules.value ? [] : [
    ...(rules.value.current ? [rules.value.current] : []), ...rules.value.scheduled,
  ];
  return <section data-testid="p05-economics" className="panel p05"><PlanStyle/>
    <div className="between"><div><p className="eyebrow">{s('Commission', 'العمولة')}</p>
      <h2>{s('Weekly progress', 'التقدم الأسبوعي')}</h2></div>
      <button className="secondary" onClick={() => { void weeks.reload(); void rules.reload(); }} disabled={weeks.pending}>{ui('refresh')}</button>
    </div>
    <form onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const version = Number(normalizeDigits(field(data, 'version')));
      setQuery({ week: field(data, 'week'), version: version || undefined });
    }}>
      <div className="pgrid">
        <label>{s('Week starting Monday', 'أسبوع يبدأ يوم الاثنين')}
          <input type="date" name="week" required min="1970-01-05" step={7} defaultValue={query.week}/></label>
        <label>{s('Version (blank for latest)', 'الإصدار (اتركه فارغًا للأحدث)')}
          <input name="version" inputMode="numeric" pattern="[0-9٠-٩۰-۹]{1,9}"/></label>
      </div>
      <button disabled={weeks.pending}>{s('View week', 'عرض الأسبوع')}</button>
    </form>
    <Fault error={weeks.error}/>
    {weeks.pending && <p role="status">{ui('loading')}</p>}
    {w && <>
      <WeekSummary week={w}/>
      <h3>{s('Sales and adjustments', 'المبيعات والتسويات')}</h3>
      {!w.orders.length && <p>{ui('noOrders')}</p>}
      {w.orders.map(row => <Sale key={row.orderId} sale={row} weeks={[w]}/>)}
      <div className="actions">
        {query.cursor && <button className="secondary" disabled={weeks.pending}
          onClick={() => setQuery({week: query.week, version: query.version})}>{s('First page', 'الصفحة الأولى')}</button>}
        {w.nextCursor && <button disabled={weeks.pending} onClick={() =>
          setQuery({ week: query.week, version: w.version || undefined, cursor: w.nextCursor! })}>{s('Next sales', 'المبيعات التالية')}</button>}
      </div>
    </>}
    <div className="rule">
      <h3>{s('Threshold notices', 'إشعارات الحدود')}</h3>
      <Fault error={rules.error}/>
      {notices.map(row => <p key={row.policyId}>
        <span className="tag">{row === rules.value?.current ? s('Current', 'حالي') : s('Scheduled', 'مجدول')}</span>{' '}
        {label(row.scope)} · <bdi>v{number(row.version)}</bdi> · <bdi>{row.thresholds.map(number).join(' / ')}</bdi>
        {' · '}{s('Effective from', 'يسري اعتبارًا من')} {time(row.effectiveAt, row.timezone)} <bdi>{row.timezone}</bdi>
        {' · '}{row.noticeAt ? <>{s('Notice', 'إشعار')} {time(row.noticeAt, row.timezone)}</> : s('Notice pending', 'الإشعار قيد الانتظار')}
      </p>)}
    </div>
  </section>;
}

type Week = MakerEconomics | EconomicsTrace['weeks'][number];
function WeekSummary({ week: w }: { week: Week }) {
  const { s, time, number, pct, label } = useWords();
  return <div className="rule">
    <div className="between">
      <strong><bdi>{w.week}</bdi> · {label(w.plan)} · <bdi>{w.timezone}</bdi></strong>
      <span className="tag">{label(w.state)} {w.version ? <bdi>v{number(w.version)}</bdi> : null}</span>
    </div>
    <p className="muted">{s('As of', 'حتى')} {time(w.asOf, w.timezone)}</p>
    <div className="pgrid">
      <div className="tile">
        {s('Qualifying orders', 'الطلبات المؤهلة')}<bdi className="metric">{number(w.qualified)}</bdi>
        <progress aria-label={s('Progress to highest tier', 'التقدم نحو أعلى شريحة')} max={w.thresholds[1]} value={Math.min(w.qualified, w.thresholds[1])}/>
        <p>{label('marketplace')} · {number(w.marketplace)} / {label('acquired')} · {number(w.acquired)}</p>
        {w.highestTierReached ? <span className="good">{s('Highest tier reached', 'وصلت إلى أعلى شريحة')}</span> :
          <p>{s('Orders to next tier', 'الطلبات المتبقية للشريحة التالية')} · {number(w.unitsToNextTier)}</p>}
      </div>
      <div className="tile">
        {s('Marketplace rate at this count', 'نسبة السوق عند هذا العدد')}
        <bdi className="metric">{w.earnedBps == null ? '—' : pct(w.earnedBps)}</bdi>
        <p>{s('Qualifying week', 'أسبوع التأهل')} · {time(w.startsAt, w.timezone)} – {time(w.endsAt, w.timezone)}</p>
        {w.benefitStartsAt && w.benefitEndsAt && <p>{s('Benefit week', 'أسبوع الاستفادة')} · {time(w.benefitStartsAt, w.timezone)} – {time(w.benefitEndsAt, w.timezone)}</p>}
        <small>{s('End times are exclusive.', 'وقت النهاية غير مشمول.')}</small>
      </div>
    </div>
    <details><summary>{s('Which rules apply?', 'ما القواعد المطبقة؟')}</summary>
      <p>{s('Both sources count. Referral rates stay fixed. Basic applies to the following week and Premium to the same week. A sale keeps the lowest eligible rate.',
        'يُحتسب المصدران وتبقى نسبة الإحالة ثابتة. تسري الخطة الأساسية للأسبوع التالي والمميّزة للأسبوع نفسه. تُطبّق أدنى نسبة مؤهلة على البيع.')}</p>
      {w.policies.map(p => <p key={p.policyId}>
        {s('Policy', 'السياسة')} <bdi>v{number(p.version)}</bdi> · <bdi>{p.thresholds.map(number).join(' / ')}</bdi>
        {' · '}{label('basic')} <bdi>{pct(p.basicBps)}</bdi> · {label('premium')} <bdi>{pct(p.premiumBps)}</bdi>
        {' · '}{time(p.effectiveAt, w.timezone)} · <bdi className="mono">{p.policyId}</bdi>
      </p>)}
    </details>
  </div>;
}

function Sale({ sale, weeks }: { sale: MakerEconomics['orders'][number]; weeks: Week[] }) {
  const { s, ui, label, money, time, number, pct } = useWords();
  const { market } = useApi();
  const amount = (n: number | null, signed = false) => n === null ? '—' :
    <bdi dir="ltr">{signed && n > 0 ? '+' : ''}{money(n, sale.currency, market!.currencyExponent)} {sale.currency}</bdi>;
  const rate = (n: number | null) => <bdi>{n === null ? '—' : pct(n)}</bdi>;
  const latest = sale.corrections.at(-1);
  const policy = (id: string | null) => {
    const rule = weeks.flatMap(w => w.policies).find(p => p.policyId === id);
    return <bdi className="mono">{rule ? 'v' + number(rule.version) : id ?? '—'}</bdi>;
  };
  const week = (id: string) => <bdi className="mono">{weeks.find(w => w.weekId === id)?.week ?? id}</bdi>;
  return <details className="rule">
    <summary>{ui('order')} <bdi className="mono">{sale.orderId}</bdi> · {label(sale.source)} · {amount(sale.correctedCommissionMinor)}</summary>
    {sale.requiresReview && <p className="warm">{label('finance_review')}</p>}
    <p>{s('At confirmation', 'عند التأكيد')} · {sale.confirmedAt && time(sale.confirmedAt, market!.timezone)} · {label(sale.confirmationPlan)}
      {' · '}{s('Policy', 'السياسة')} {policy(sale.policyId)}</p>
    <p>{s('Qualifies', 'مؤهل')} · {sale.qualified === null ? ui('unknown') : sale.qualified ? s('Yes', 'نعم') : s('No', 'لا')}</p>
    <div className="pgrid">
      <div className="tile">
        <p>{s('Original sale', 'البيع الأصلي')} · {amount(sale.basisMinor)}</p>
        <p>{s('Estimate', 'التقدير')} · {rate(sale.estimateBps)} · {amount(sale.estimateCommissionMinor)}</p>
        <p>{s('Original commission', 'العمولة الأصلية')} · {rate(sale.originalBps)} · {amount(sale.originalCommissionMinor)}</p>
      </div>
      <div className="tile">
        <p>{s('Retained basis', 'المبلغ المتبقي')} · {amount(sale.retainedBasisMinor)}</p>
        <p>{s('Best applicable rate', 'أفضل نسبة مستحقة')} · {rate(latest?.targetBps ?? sale.originalBps)}</p>
        <p>{s('Posted adjustments', 'التسويات المقيّدة')} · {amount(sale.postedAdjustmentMinor, true)}</p>
      </div>
    </div>
    {sale.corrections.map(c => <article className="rule" key={c.lineId}>
      <h3>{s('Adjustment', 'تسوية')} <bdi>v{number(c.version)}</bdi> · {amount(c.makerDeltaMinor, true)}</h3>
      <p>{ui('reason')} · {c.plan ? label(c.plan) + ' ' + s('weekly benefit', 'استفادة أسبوعية') :
        s('Previous benefit reversed', 'عكس الاستفادة السابقة')} · {s('Policy', 'السياسة')} {policy(c.policyId)}</p>
      <p>{s('Triggering week', 'أسبوع التأهل')} · {week(c.qualifyingWeekId)}</p>
      <p>{s('Benefit week', 'أسبوع الاستفادة')} · {week(c.benefitWeekId)}</p>
      <p>{s('Target commission', 'العمولة المستهدفة')} · {rate(c.targetBps)} · {amount(c.targetCommissionMinor)}</p>
      <p>{s('Next payout', 'الدفعة القادمة')} · {label(c.state)}</p>
      {c.makerDeltaMinor !== 0 && !['allocated', 'paid'].includes(c.state) &&
        <strong className="warm">{c.makerDeltaMinor < 0 ? s('Pending debit', 'خصم معلّق') : s('Pending credit', 'رصيد معلّق')}</strong>}
      {c.batchId && <p>{s('Batch', 'الدفعة')} · <bdi className="mono">{c.batchId}</bdi>
        {c.runAt && <> · {time(c.runAt, market!.timezone)}</>}</p>}
      {c.state === 'paid' && <p>{s('Bank arrival is unconfirmed.', 'وصول المبلغ إلى المصرف غير مؤكد.')}</p>}
    </article>)}
  </details>;
}

export function FinanceTrace() {
  const {client, market, ownedMaker} = useApi();
  const { s, ui, label, time, money, number } = useWords();
  const { check } = usePermit();
  const task = useTask();
  const [trace, setTrace] = useState<EconomicsTrace>();
  const [orderId, setOrderId] = useState('');
  const [queued, setQueued] = useState(false);
  const load = async (id: string) => {
    setTrace(undefined);
    const t = await client.getEconomicsTrace(id);
    if (t.marketId !== market!.id || t.currency !== market!.currency || t.makerId === ownedMaker?.id)
      throw new ApiError(404, 'economics_not_found');
    if (task.live()) setTrace(t);
  };
  const amount = (n: number) => money(n, market!.currency, market!.currencyExponent);
  const at = (iso: string) => time(iso, market!.timezone);
  const verified = (valid: boolean) => valid ? s('Verified', 'موثّق') : s('Unverified', 'غير موثّق');
  const ref = (id?: string | null) => id && <bdi className="mono">{id}</bdi>;
  return <section className="panel p05" data-testid="p05-trace"><PlanStyle/>
    <p className="eyebrow">{s('Finance', 'المالية')} · <bdi>{market!.currency}</bdi> · <bdi>{market!.timezone}</bdi></p>
    <h2>{s('Commission trace', 'تتبع العمولة')}</h2>
    <form className="actions" onSubmit={event => {
      event.preventDefault();
      void task.run(async () => { setQueued(false); await load(orderId.trim()); });
    }}>
      <label>{s('Order ID', 'معرّف الطلب')}
        <input dir="ltr" value={orderId} required disabled={task.pending} autoComplete="off" maxLength={36}
          onChange={e => { setOrderId(e.target.value); setTrace(undefined); setQueued(false); task.clear(); }}/></label>
      <button className="secondary" disabled={task.pending}>{s('Check order status', 'تحقق من حالة الطلب')}</button>
    </form>
    <Fault error={task.error}/>
    {task.pending ? <p role="status">{ui('loading')}</p> : queued && <p role="status">{s('Recheck queued. The case stays open pending verification.', 'تم طلب إعادة التحقق. تبقى الحالة مفتوحة حتى التحقق.')}</p>}
    {trace && <>
      <p>{s('Maker', 'الصانع')} · {ref(trace.makerId)}</p>
      <Sale sale={trace} weeks={trace.weeks}/>
      <details><summary>{s('Source and qualification', 'المصدر والتأهل')}</summary>
        <p>{s('Snapshot', 'سجل البيع')} · {ref(trace.snapshotId)}</p>
        <p>{s('Entitlement', 'الاستحقاق')} · {ref(trace.entitlementId)}</p>
        <p>{s('Qualification', 'التأهل')} · {ref(trace.qualificationId)} · {label(trace.qualificationReason)}</p>
        {trace.confirmationPolicy && <p>{label(trace.confirmationPolicy.scope)} · {ref(trace.confirmationPolicy.scopeId)} ·
          <bdi>v{number(trace.confirmationPolicy.version)}</bdi> · {ref(trace.confirmationPolicy.authorId)}
          {' · '}{at(trace.confirmationPolicy.effectiveAt)}</p>}
        {trace.snapshotLines.map(line => <p key={line.lineId}>{ref(line.lineId)} · {amount(line.basisMinor)} · {amount(line.commissionMinor)}</p>)}
        {trace.weeks.map(w => <div key={w.weekId}>
          <WeekSummary week={w}/>
          <details><summary>{s('Qualifying sales', 'المبيعات المؤهلة')} · {ref(w.weekId)}</summary>
            {w.members.map(m => <p key={m.orderId}>{ref(m.orderId)} · {label(m.source)} · {ref(m.qualificationId)} · {ref(m.policyId)}</p>)}
          </details>
        </div>)}
      </details>
      <details><summary>{s('Invoices and refunds', 'الفواتير والمبالغ المستردة')}</summary>
        {trace.invoices.map(i => <p key={i.invoiceId}>{ref(i.invoiceId)} · <bdi>v{number(i.version)}</bdi> · {at(i.issuedAt)} · {amount(i.basisMinor)} / {amount(i.totalMinor)}</p>)}
        {trace.refunds.map(r => <p key={r.refundId}>{ref(r.refundId)} · {label(r.status)} · {amount(r.obligationMinor)} · {ref(r.providerRef)}</p>)}
      </details>
      <details><summary>{s('Journals and payout evidence', 'القيود وأدلة الدفع')}</summary>
        {trace.journals.map(j => <p key={j.journalId}>{ref(j.journalId)} · {ref(j.kind)} · {verified(j.verified)}
          {' · '}{s('Commission', 'العمولة')} {amount(j.commissionMinor)} · {s('Maker', 'الصانع')} {amount(j.makerMinor)} · {ref(j.providerRef)}</p>)}
        {trace.adjustmentEvidence.map(a => <p key={a.adjustmentId}>{ref(a.adjustmentId)} · {ref(a.journalId)} · {verified(a.verified)}</p>)}
        {trace.corrections.map(c => <div key={c.lineId} className="rule">
          <p>{s('Correction', 'تسوية')} · {ref(c.lineId)} · {verified(c.producerVerified && c.valid)}</p>
          <p>{s('Trigger', 'السبب')} · {ref(c.triggerEvent)} · {ref(c.recalculationId)} · <bdi>v{number(c.inputVersion)}</bdi></p>
          <p>{s('Applications', 'التطبيقات')} · {ref(c.originalApplicationId)} · {ref(c.applicationId)}</p>
          <p>{s('Recognized / prior / change', 'المثبتة / السابقة / التغيير')} · {amount(c.recognizedCommissionMinor)} / {amount(c.priorAdjustmentMinor)} / {amount(c.commissionDeltaMinor)}</p>
          <p>{s('Adjustment and journal', 'التسوية والقيد')} · {ref(c.adjustmentId)} · {ref(c.journalId)}</p>
          {c.batchId && <p>{s('Batch and position', 'الدفعة والموضع')} · {ref(c.batchId)} · {c.position && number(c.position)} · {c.cutoffAt && at(c.cutoffAt)}</p>}
          {c.payoutRef && <p>{s('Settlement', 'التسوية المالية')} · {ref(c.payoutRef)} · {c.settlementAt && at(c.settlementAt)}</p>}
        </div>)}
      </details>
      <h3>{s('Discrepancy history', 'سجل الاختلافات')}</h3>
      {trace.reviews.map(r => <article className="rule" key={r.id}>
        <p>{label(r.issue)} · <bdi>v{number(r.version)}</bdi> · {label(r.status)} · {at(r.recordedAt)}</p>
        <p>{ref(r.reference)} · {ref(r.evidenceRef)} · {ref(r.actorId)}</p>
        <p>{ui('reason')} · <bdi>{r.reason}</bdi></p>
        {r.action === 'recheck_requested' && <p>{s('Recheck requested', 'طُلبت إعادة التحقق')}</p>}
        {r.status === 'open' && r.action !== 'recheck_requested' &&
          !trace.reviews.some(other => other.reference === r.reference && other.issue === r.issue && other.version > r.version) &&
          <form className="stack" onSubmit={e => {
            e.preventDefault();
            const reason = field(new FormData(e.currentTarget), 'reason');
            void task.run(async () => {
              setTrace(undefined); setQueued(false);
              await check(['FIN']);
              if (!task.live()) return;
              await client.recheckEconomics(r.id, { expectedVersion: r.version, reason }, key());
              if (!task.live()) return;
              setQueued(true);
              await load(trace.orderId);
            });
          }}>
            <label>{ui('reason')}<input name="reason" required minLength={3} maxLength={500} dir="auto" autoComplete="off"/></label>
            <button disabled={task.pending}>{s('Recheck', 'إعادة التحقق')}</button>
          </form>}
      </article>)}
    </>}
  </section>;
}
