'use client';

import { useCallback, useState } from 'react';
import { ApiError, ModerateReview, PublishTierPolicy, TierScope, type ReviewHistory, type TierPolicyHistory, type TierPolicyReceipt } from '@sah/contracts';
import { localDayRange, localTimeWithOffset, type StaffRole } from '@sah/domain';
import { normalizeDigits } from '@sah/i18n';
import { useApi } from '../../lib/api';
import { canOpenOps } from '../../lib/staff-access';
import { useRead } from '../../lib/read';
import { Fault, field, key, PlanStyle, scopeKey, usePermit, useTask, useWords } from './copy';
import { FinanceTrace, monday } from './Economics';

const admins: StaffRole[] = ['ADM', 'OWN'];
export function StaffDesk({ children }: { children?: React.ReactNode }) {
  const api = useApi();
  const { allowed } = usePermit();
  const wide = allowed(admins, null);
  const { t } = useWords();
  const policyOnly = allowed(admins) && !canOpenOps(api.person, api.marketId);
  const audience = api.person?.grants.filter(g => !g.expiresAt || Date.parse(g.expiresAt) > Date.now());
  const [session, setSession] = useState({ client: api.client, revision: 0 });
  const revision = session.revision + Number(session.client !== api.client);
  if (session.client !== api.client) setSession({ client: api.client, revision });
  return <><div key={scopeKey(api) + JSON.stringify(audience) + revision}>
    {policyOnly && <h1>{t('nav.ops')}</h1>}
    {allowed(admins) && <Policy key={String(wide)} wide={wide}/>}
    {allowed(['OPS']) && <Moderation/>}
    {allowed(['FIN']) && <FinanceTrace/>}
  </div>{!policyOnly && children}</>;
}

function Policy({ wide }: { wide: boolean }) {
  const { marketId, market } = useApi();
  const { s, label, problem } = useWords();
  const [target, setTarget] = useState<TierScope | null>({ scope: 'local_area', scopeId: marketId });
  const [scope, setScope] = useState<TierScope['scope']>('local_area');
  const [invalid, setInvalid] = useState(false);
  return <section className="panel p05" data-testid="p05-policy"><PlanStyle/>
    <p className="eyebrow">{s('Commission policy', 'سياسة العمولة')}</p>
    <h2>{s('Change thresholds', 'تغيير الحدود')}</h2>
    {wide && <form className="actions" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const parsed = TierScope.safeParse({ scope, scopeId: scope === 'global' ? 'global' : field(data, 'area').toUpperCase() });
      setInvalid(!parsed.success);
      if (parsed.success) setTarget(parsed.data);
    }}>
      <label>{s('Scope', 'النطاق')}<select value={scope} onChange={e => { setScope(e.target.value as TierScope['scope']); setInvalid(false); setTarget(null); }}>
        {['local_area', 'region', 'country', 'global'].map(code => <option key={code} value={code}>{label(code)}</option>)}
      </select></label>
      {scope !== 'global' && <label>{scope === 'local_area' ? s('Market ID', 'معرّف السوق') : s('Area code', 'رمز المنطقة')}
        <input key={scope} dir="ltr" name="area" onChange={() => setTarget(null)} defaultValue={scope === 'local_area' ? marketId : ''}
          placeholder={scope === 'country' ? 'US' : 'US-MD'} required maxLength={100}/></label>}
      <button className="secondary">{s('Load scope', 'عرض النطاق')}</button>
      {invalid && <p role="alert">{problem(new ApiError(422, 'invalid_scope'))}</p>}
    </form>}
    {target && <><p>{s('Editing', 'قيد التعديل')} · <strong>{label(target.scope)} · <bdi>{target.scopeId === marketId ? market!.name : target.scopeId}</bdi></strong></p>
    <PolicyEditor key={JSON.stringify(target)} scope={target}/></>}
  </section>;
}

// Scheduled starts are Monday labels in the publishing zone, interpreted
// at midnight in each market. An exception is one instant in every market.
function marketStart(instant: string, zone: string, immediate: boolean, marketZone: string) {
  if (immediate) return Date.parse(instant);
  const day = localTimeWithOffset(new Date(instant), zone).slice(0, 10);
  return localDayRange(day, marketZone).from.getTime();
}

function previousThresholds(history: TierPolicyHistory, start: number, marketZone: string) {
  // History is ordered by publication version. A later publication may
  // activate between two existing versions. Never guess from a truncated list.
  if (history.policies.length !== history.currentVersion) return null;
  let latest = -Infinity;
  let previous: [number, number] | undefined;
  for (const policy of history.policies) {
    const at = marketStart(policy.effectiveAt, policy.timezone, policy.immediateException, marketZone);
    if (at < start && at > latest) {
      latest = at;
      previous = policy.thresholds;
    }
  }
  return previous;
}

function PolicyEditor({ scope }: { scope: TierScope }) {
  const { client } = useApi();
  const { s, ui, time, number } = useWords();
  const { check } = usePermit();
  const task = useTask();
  const history = useRead(useCallback(() => client.listTierPolicies(scope), [client, scope]));
  const [preview, setPreview] = useState<PublishTierPolicy>();
  const [receipt, setReceipt] = useState<TierPolicyReceipt>();
  const [confirmed, setConfirmed] = useState(false);
  const [exception, setException] = useState(false);
  const h = history.value;
  const markets = h?.markets ?? [];
  const zones = [...new Set(markets.map(m => m.timezone))];
  const mondayLabel = zones.map(zone => monday(zone, true)).sort().at(-1);
  const zone = zones.length === 1 ? zones[0] : 'UTC';
  const last = h?.policies[0];
  const counts = (pair?: number[] | null) => pair ? <bdi>{pair.map(number).join(' / ')}</bdi> :
    s('No previous rule in this scope', 'لا توجد قاعدة سابقة في هذا النطاق');
  const reset = () => { setConfirmed(false); setPreview(undefined); setException(false); };
  return <>
    <Fault error={task.error ?? history.error}/>
    {(history.pending || task.pending) && <p role="status">{ui('loading')}</p>}
    {receipt && <div className="notice" role="status">
      <strong>{s('Published version', 'تم نشر الإصدار')} {number(receipt.version)}</strong>
      <p>{s('Markets with a policy change', 'الأسواق التي تغيّرت سياستها')} · {number(receipt.markets.length)}</p>
      {receipt.markets.map(m => <p key={m.marketId}>{m.name} · {time(m.effectiveAt, m.timezone)} <bdi>{m.timezone}</bdi>
        {' · '}{s('Previous', 'السابقة')} {counts(m.previous)}</p>)}
    </div>}
    {!history.pending && !task.pending && <button className="secondary" onClick={() => {
      reset(); task.clear(); setReceipt(undefined); void history.reload();
    }}>{s('Check policy status', 'تحقق من حالة السياسة')}</button>}
    {h && !history.error && !history.pending && !task.pending && <>
      {!preview && <p>{s('Latest scope version', 'أحدث إصدار للنطاق')} · {number(h.currentVersion)} · {counts(last?.thresholds)}</p>}
      <details><summary>{s('Policy history', 'سجل السياسة')}</summary>
        {h.policies.map(p => <article className="rule" key={p.policyId}>
          <strong><bdi>v{number(p.version)}</bdi> · {counts(p.thresholds)}</strong>
          <p>{s('Effective from', 'يسري اعتبارًا من')} · {time(p.effectiveAt, p.timezone)} <bdi>{p.timezone}</bdi>
            {p.immediateException && <> · {s('Exception', 'استثناء')}</>}</p>
          <p>{time(p.createdAt, p.timezone)} · <bdi className="mono">{p.authorId}</bdi> · <bdi>{p.reason}</bdi></p>
        </article>)}
      </details>
      {!preview ? <form className="stack" onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setReceipt(undefined);
        void task.run(async () => {
          const thresholds = ['first','second'].map(k => Number(normalizeDigits(field(data, k))));
          const day = field(data, 'date');
          const when = exception ? new Date(day + 'Z') : localDayRange(day, zone).from;
          const body = PublishTierPolicy.safeParse({ ...scope, thresholds, reason: field(data, 'reason'),
            expectedVersion: h.currentVersion, effectiveAt: when.toISOString(), immediateException: exception });
          if (!body.success || when.getTime() <= Date.now() || (!exception && new Date(day + 'T00:00Z').getUTCDay() !== 1))
            throw new ApiError(422, 'invalid_policy');
          setConfirmed(false); setPreview(body.data);
        });
      }}>
        <div className="pgrid">
          <label>{s('First threshold', 'الحد الأول')}<input name="first" required inputMode="numeric" maxLength={7} pattern="[0-9٠-٩۰-۹]+" defaultValue={last?.thresholds[0]}/></label>
          <label>{s('Second threshold', 'الحد الثاني')}<input name="second" required inputMode="numeric" maxLength={7} pattern="[0-9٠-٩۰-۹]+" defaultValue={last?.thresholds[1]}/></label>
        </div>
        <small>{s('Enter increasing whole counts from 1 to 1,000,000.', 'أدخل عددين صحيحين متزايدين من ١ إلى مليون.')}</small>
        <label>{s('Activation', 'التفعيل')}<select value={exception ? 'instant' : 'weekly'} onChange={e => setException(e.target.value === 'instant')}>
          <option value="weekly">{s('Monday midnight in each market', 'الاثنين عند منتصف الليل في كل سوق')}</option>
          <option value="instant">{s('Exception for new confirmations only', 'استثناء للتأكيدات الجديدة فقط')}</option>
        </select></label>
        <label>{s('Effective from', 'يسري اعتبارًا من')}{exception && ' (UTC)'}
          <input key={String(exception)} required name="date" type={exception ? 'datetime-local' : 'date'}
            defaultValue={exception ? undefined : mondayLabel} min={exception ? undefined : mondayLabel} step={exception ? 60 : 7}/></label>
        <label>{ui('reason')}<input name="reason" required dir="auto" maxLength={500} autoComplete="off"/></label>
        <button>{s('Preview change', 'معاينة التغيير')}</button>
      </form> : <article className="tile">
        <h3>{s('Preview change', 'معاينة التغيير')}</h3>
        <p>{s('New thresholds', 'الحدود الجديدة')} · {counts(preview.thresholds)}</p>
        <p>{ui('reason')} · <bdi>{preview.reason}</bdi></p>
        <p>{s('Notice recipients are makers whose effective policy changes in these markets. More specific rules take priority.',
          'يتلقى الإشعار الصنّاع الذين تتغير سياستهم الفعلية في هذه الأسواق. الأولوية للقواعد الأكثر تحديدًا.')}</p>
        <ul>{markets.map(m => {
          const start = marketStart(preview.effectiveAt!, zone, !!preview.immediateException, m.timezone);
          const prior = previousThresholds(h, start, m.timezone);
          return <li key={m.marketId}>
            <strong>{m.name}</strong> · {time(new Date(start).toISOString(), m.timezone)} <bdi>{m.timezone}</bdi>
            <p>{s('Previous thresholds in scope', 'الحدود السابقة للنطاق')} · {prior === null ?
              s('Unavailable in partial history', 'غير متاحة في السجل الجزئي') : counts(prior)}</p>
          </li>;
        })}</ul>
        {preview.immediateException && <p className="warm">{s('Exception applies only to new confirmations.', 'يسري الاستثناء على التأكيدات الجديدة فقط.')}</p>}
        <label><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
          {s('I confirm the thresholds, scope and local times.', 'أؤكد الحدود والنطاق والتوقيت المحلي.')}</label>
        <div className="actions"><button className="secondary" onClick={reset}>{ui('close')}</button>
          <button disabled={!confirmed} onClick={() => void task.run(async () => {
            if (!confirmed) return;
            reset();
            try {
              await check(admins, scope.scope === 'local_area' ? scope.scopeId : null);
              if (!task.live()) return;
              const saved = await client.publishTierPolicy(preview, key());
              if (task.live()) setReceipt(saved);
            } finally {
              if (task.live()) await history.reload();
            }
          })}>{s('Publish change', 'نشر التغيير')}</button></div>
      </article>}
    </>}
  </>;
}

function Moderation() {
  const { client, market } = useApi();
  const { s, ui, time, number, label } = useWords();
  const { check } = usePermit();
  const [reviewId, setReviewId] = useState('');
  const [history, setHistory] = useState<ReviewHistory>();
  const [action, setAction] = useState('');
  const [saved, setSaved] = useState(false);
  const task = useTask();
  const load = async () => {
    setHistory(undefined); setAction('');
    const value = await client.getReviewHistory(reviewId.trim());
    if (task.live()) setHistory(value);
  };
  const current = history?.versions.at(-1);
  const actions = current?.state === 'published' ? ['hide', 'remove'] : current?.state === 'hidden' ? ['reinstate','remove'] : ['reinstate'];
  const at = (iso: string) => time(iso, market!.timezone);
  return <section className="panel p05" data-testid="p05-history"><PlanStyle/>
    <p className="eyebrow">{s('Moderation', 'الإشراف')} · <bdi>{market!.timezone}</bdi></p>
    <h2>{s('Review history', 'سجل المراجعة')}</h2>
    <form className="actions" onSubmit={e => {
      e.preventDefault(); setSaved(false); void task.run(load);
    }}>
      <label>{s('Review ID', 'معرّف التقييم')}
        <input dir="ltr" value={reviewId} required disabled={task.pending} autoComplete="off" maxLength={36}
          onChange={e => { setReviewId(e.target.value); setSaved(false); setHistory(undefined); task.clear(); }}/></label>
      <button className="secondary" disabled={task.pending}>{s('Check review status', 'تحقق من حالة التقييم')}</button>
    </form>
    <Fault error={task.error}/>
    {task.pending ? <p role="status">{ui('loading')}</p> : saved && <p role="status">{s('Decision saved.', 'تم حفظ القرار.')}</p>}
    {history && current && <>
      <p className="warm">{s('Restricted evidence. Keep legitimate criticism, including low ratings. Respond within 48 hours of a report.',
        'أدلة مقيّدة. احتفظ بالنقد المشروع حتى مع التقييمات المنخفضة. راجع البلاغ خلال ٤٨ ساعة.')}</p>
      {history.versions.map(v => <article className="rule" key={v.version}>
        <strong><bdi>v{number(v.version)}</bdi> · {label(v.state)} · <bdi>{number(v.stars)} / {number(5)}</bdi></strong>
        <p>{at(v.at)} · <bdi className="mono">{v.actorId}</bdi></p>
        {[v.taste,v.packaging,v.experience].map((text, i) => text && <p key={i}>
          {[s('Taste', 'المذاق'), s('Packaging', 'التغليف'), s('Experience', 'التجربة')][i]} · <bdi>{text}</bdi>
        </p>)}
        {history.events.filter(event => event.priorVersion === v.version).map((event, i) => <div className="tile" key={i}>
          <p>{label(event.action)} · {label(event.reasonCode)} · <bdi>{event.note}</bdi></p>
          <p>{at(event.at)} · <bdi className="mono">{event.actorId}</bdi></p>
          {event.action === 'report' && <p>{s('Response target', 'الموعد المستهدف')} · {at(event.dueAt)}
            {event.overdue && <> · {s('Overdue', 'متأخر')}</>}
            {event.turnaroundMs !== null && <> · {s('Hours to respond', 'ساعات الاستجابة')} {number(event.turnaroundMs / 3600000)}</>}</p>}
        </div>)}
      </article>)}
      <form className="stack" onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void task.run(async () => {
          const body = ModerateReview.safeParse({ action, expectedVersion: current.version, note: field(data, 'note'),
            reasonCode: action === 'reinstate' ? 'cleared' : field(data, 'reason') });
          if (!body.success) throw new ApiError(422, 'invalid_decision');
          setSaved(false); setHistory(undefined);
          await check(['OPS']);
          if (!task.live()) return;
          await client.moderateReview(history.reviewId, body.data, key());
          if (!task.live()) return;
          setSaved(true);
          await load();
        });
      }}>
        <label>{s('Decision', 'القرار')}<select required value={action} onChange={e => setAction(e.target.value)}>
          <option disabled value="">—</option>
          {actions.map(a => <option key={a} value={a}>{label(a)}</option>)}
        </select></label>
        {action === 'reinstate' ? <p>{label('cleared')}</p> :
          <label>{ui('reason')}<select name="reason" defaultValue="" required><option disabled value="">—</option>
            {['privacy','abuse','spam'].map(code => <option key={code} value={code}>{label(code)}</option>)}
          </select></label>}
        <label>{s('Written explanation', 'تفسير مكتوب')}<input name="note" autoComplete="off" required minLength={3} maxLength={500} dir="auto"/></label>
        <button disabled={task.pending || !action}>{s('Save decision', 'حفظ القرار')}</button>
      </form>
    </>}
  </section>;
}
