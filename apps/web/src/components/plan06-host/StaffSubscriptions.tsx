'use client';

import { Subscriptions as S } from '@sah/contracts';
import { useId, useState, type FormEvent } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { hasStaffRole } from '../../lib/staff-access';
import { OfferDesk } from '../plan06-staff-offers/OfferDesk';
import { SubscriptionCases } from '../plan06-staff/subscription-cases';

type Task = 'ADM' | 'OWN' | 'FIN' | 'SUP';
type Audience = 'maker' | 'market' | 'all';
type Chosen = { task: Task; marketId: string | null; makerId: string | null };

/** One staff member, one task and one exact audience at a time. Every screen below checks the grant again, and so does the server. */
export function StaffSubscriptions() {
  const api = useApi();
  const { person, market, marketId, restoring } = api;
  const { locale } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  const id = useId();
  const [picked, setPicked] = useState<Task | null>(null);
  const [audience, setAudience] = useState<Audience>('maker');
  const [invalid, setInvalid] = useState(false);
  // A selection belongs to the account and market that made it.
  const session = `${person?.personId}/${marketId}`;
  const [open, setOpen] = useState<{ session: string; chosen: Chosen } | null>(null);
  if (restoring || !person || !market || market.id !== marketId) return null;

  const names: Record<Task, string> = {
    OWN: say('Decide offers (Owner)', 'البتّ في العروض (المالك)'),
    ADM: say('Draft offers (Admin)', 'صياغة العروض (المسؤول)'),
    FIN: say('Payment exceptions (Finance)', 'استثناءات الدفع (المالية)'),
    SUP: say('Plan history (Support)', 'سجل الخطة (الدعم)'),
  };
  // Owners decide with all-market access only, as the offer screen requires.
  const tasks = (['OWN', 'ADM', 'FIN', 'SUP'] as const).filter(role => hasStaffRole(person.grants, [role], role === 'OWN' ? null : marketId));
  if (!tasks.length) return null;
  const task = picked && tasks.includes(picked) ? picked : tasks[0];
  const offers = task === 'OWN' || task === 'ADM';
  const audiences: Audience[] = !offers ? ['maker'] : hasStaffRole(person.grants, [task], null) ? ['maker', 'market', 'all'] : ['maker', 'market'];
  const scope = audiences.includes(audience) ? audience : 'maker';
  const chosen = open?.session === session && open.chosen.task === task ? open.chosen : null;
  const reset = () => { setOpen(null); setInvalid(false); };

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const makerId = scope === 'maker' ? String(new FormData(event.currentTarget).get('maker') ?? '').trim().toLowerCase() : null;
    const target = S.CatalogTarget.safeParse({ actorId: person!.personId, role: 'ADM', marketId: scope === 'all' ? null : marketId, makerId });
    setInvalid(!target.success);
    setOpen(target.success ? { session, chosen: { task, marketId: target.data.marketId, makerId: target.data.makerId } } : null);
  }

  return <section aria-labelledby={`${id}title`} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: '1rem' }}>
    <form key={session} className="panel actions" onSubmit={submit}>
      <h2 id={`${id}title`} style={{ flexBasis: '100%' }}>{say('Maker subscriptions', 'اشتراكات الصنّاع')}</h2>
      <label className="field">{say('Task', 'المهمة')}<select value={task} onChange={e => { setPicked(e.target.value as Task); reset(); }}>
        {tasks.map(role => <option key={role} value={role}>{names[role]}</option>)}</select></label>
      {offers && <label className="field">{say('Applies to', 'ينطبق على')}<select value={scope} onChange={e => { setAudience(e.target.value as Audience); reset(); }}>
        {audiences.map(value => <option key={value} value={value}>{value === 'maker' ? say('One maker', 'صانع واحد')
          : value === 'market' ? market.name : say('All markets', 'كل الأسواق')}</option>)}</select></label>}
      {scope === 'maker' && <label className="field">{say('Maker ID', 'معرّف الصانع')}
        <input name="maker" dir="ltr" required maxLength={64} autoComplete="off" spellCheck={false}
          aria-invalid={invalid} aria-describedby={invalid ? `${id}error` : undefined} onChange={reset}/></label>}
      <button className="secondary">{say('Open', 'فتح')}</button>
      {invalid && <p id={`${id}error`} role="alert">{say('Enter the full maker ID.', 'أدخل معرّف الصانع كاملًا.')}</p>}
    </form>
    {chosen && (chosen.task === 'OWN' || chosen.task === 'ADM'
      ? <OfferDesk key={JSON.stringify(chosen)} selection={{ role: chosen.task, marketId: chosen.marketId, makerId: chosen.makerId }}/>
      : <SubscriptionCases key={JSON.stringify(chosen)} selection={{ role: chosen.task, makerId: chosen.makerId! }}/>)}
  </section>;
}
