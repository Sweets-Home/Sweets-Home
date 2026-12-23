'use client';

import Link from 'next/link';
import { useCallback, useState } from 'react';
import { useApi } from '../../lib/api';
import { canOpenOps } from '../../lib/staff-access';
import { useRead } from '../../lib/read';
import { DiscoverPage } from '../catalog';
import { Fault, own, PlanStyle, scopeKey, usePermit, useWords } from './copy';
import { PublicReviewList } from './Reviews';

export function MakerTrustPanel() {
  const api = useApi();
  return own(api) ? <Metrics key={scopeKey(api)}/> : null;
}

function Metrics() {
  const { client, market } = useApi();
  const { s, ui, number, pct, label, time } = useWords();
  const load = useCallback(() => client.getMakerTrust(), [client]);
  const { value, error, pending, reload } = useRead(load);
  const row = value && value.eligibleOrders !== null ? value : null;
  const insufficient = row?.reasons.some(r => r.startsWith('insufficient'));
  return <section className="panel p05" data-testid="p05-trust">
    <PlanStyle/>
    <div className="between">
      <div><p className="eyebrow">{s('Store performance', 'أداء المتجر')}</p>
        <h2>{s('Cook Success Rate', 'نسبة نجاح الطاهي')}</h2></div>
      <button className="secondary" disabled={pending} onClick={() => void reload()}>{ui('refresh')}</button>
    </div>
    <Fault error={error}/>
    {pending && <p role="status">{ui('loading')}</p>}
    {value && !error && <>
      {value.recommended && <span className="good">{s('Recommended', 'موصى به')}</span>}
      {insufficient && <strong className="warm">{s('Insufficient history', 'سجل غير كافٍ')}</strong>}
      {value.reasons.length > 0 && <ul>{value.reasons.map(r => <li key={r}>{label(r)}</li>)}</ul>}
      {row && <>
        <p className="muted"><bdi>{time(row.windowStartsAt, market?.timezone)}</bdi> – <bdi>{time(row.asOf, market?.timezone)}</bdi>
          {' · '}<bdi>{market?.timezone}</bdi></p>
        <div className="pgrid">
          <div className="tile">{s('Fulfillment', 'تنفيذ الطلبات')}
            <bdi className="metric">{row.successBps === null ? s('No sample', 'لا توجد عينة') : pct(row.successBps)}</bdi>
            <p>{s('Eligible orders', 'الطلبات المؤهلة')} · {number(row.eligibleOrders)}</p>
            <p>{s('Weighted points', 'النقاط الموزونة')} · {number(row.pointUnits / 10000)}</p>
          </div>
          <div className="tile">{s('Verified purchase ratings', 'تقييمات الشراء الموثّق')}
            <bdi className="metric">{row.verifiedReviews ? number(row.ratingSum / row.verifiedReviews) + ' / ' + number(5) : s('No reviews yet', 'لا توجد تقييمات بعد')}</bdi>
            <p>{s('Verified reviews', 'تقييمات موثّقة')} · {number(row.verifiedReviews)}</p>
            <p>{s('Total stars', 'مجموع النجوم')} · {number(row.ratingSum)}</p>
          </div>
        </div>
        {row.nextExpiryAt && <p>{s('Next record leaves the window', 'خروج السجل التالي من الفترة')} · <bdi>{time(row.nextExpiryAt, market?.timezone)}</bdi></p>}
      </>}
    </>}
    <details><summary>{s('How the badge works', 'كيف تُمنح الشارة')}</summary>
      <p>{s('Over 90 days the pilot requires an active, unrestricted store, at least 20 decided orders, 95% success and 10 verified reviews averaging 4.8 of 5. Stricter rules can apply to either plan.',
        'خلال ٩٠ يومًا تتطلب التجربة متجرًا نشطًا بلا قيود و٢٠ طلبًا محسومًا على الأقل ونجاحًا بنسبة ٩٥٪ و١٠ تقييمات موثقة بمتوسط ٤٫٨ من ٥. قد تُطبّق قواعد أشد على الخطتين.')}</p>
      <p>{s('On-time delivery or an agreed replacement earns 1 point. One missing item earns 0.75. Multiple missing items or substantial delay with usable delivery earn 0.5. Maker failure earns 0. No-shows, buyer cancellations and unresolved responsibility are excluded. Taste ratings are separate.',
        'التسليم في الموعد أو البديل المتفق عليه يكسب نقطة. نقص منتج واحد يكسب ٠٫٧٥ ونقص عدة منتجات أو التأخير الكبير مع تسليم صالح يكسب ٠٫٥. إخفاق الصانع صفر. يُستبعد الغياب وإلغاء المشتري والمسؤولية غير المحسومة. تقييم المذاق منفصل.')}</p>
    </details>
  </section>;
}

export function Discover({ store, invalid }: { store?: string; invalid?: boolean }) {
  const { mode } = useApi();
  return mode === 'real' ? <Storefront store={store} invalid={invalid}/> : <DiscoverPage/>;
}

export function Storefront({ store, invalid }: { store?: string; invalid?: boolean }) {
  const { client, marketId, person } = useApi();
  const { allowed } = usePermit();
  const { s, t, ui, number, money, href } = useWords();
  const [query, setQuery] = useState('');
  const load = useCallback(() => client.getTrustDiscovery(marketId, { q: query || undefined, alternatives: true }), [client, marketId, query]);
  const { value, pending, error } = useRead(load);
  const all = value?.listings ?? [];
  const chosen = store && all.find(c => c.maker.id === store)?.maker;
  const main = store ? all.filter(c => c.maker.id === store) : all;
  const alternatives = [...(value?.alternatives ?? []), ...(store && !main.some(c => c.available) ?
    all.filter(c => c.maker.id !== store && c.available) : [])];
  const cards = (items: typeof all) => <div className="catalog-grid">{items.map(card =>
    <article className="catalog-card" key={card.listingId}>
      <div className={'dessert dessert-' + card.maker.id} aria-hidden="true"><div className="dessert-plate"><i/><i/><i/><i/><i/><i/></div></div>
      <div className="card-content">
        <p className="eyebrow"><Link href={href('?store=' + card.maker.id)}>{card.maker.publicName}</Link></p>
        {card.recommended && <div className="between"><span className="good">{s('Recommended', 'موصى به')}</span>
          <small>{number(card.verifiedReviewCount!)} {s('verified reviews', 'تقييمات موثّقة')}</small></div>}
        <h2><Link href={href('/listings/' + card.listingId)}>{card.title}</Link></h2>
        <p className="muted">{card.maker.locality} · {card.portion}</p>
        <div className="between"><strong>{money(card.offer?.priceMinor ?? card.matchingPriceMinor ?? card.priceMinor, card.currency, value?.market.currencyExponent)}</strong>
          <span className="badge">{card.available ? t('listing.available', { count: card.available }) : t('listing.sold_out')}</span></div>
        <Link href={href('?store=' + card.maker.id + '#ratings')}>{s('Store reviews', 'تقييمات المتجر')}</Link>
      </div>
    </article>)}</div>;
  return <div className="p05" data-testid="p05-discovery"><PlanStyle/>
    {invalid && <p role="alert" className="notice">{s('This store link is unavailable. Browse the market instead.', 'رابط المتجر غير متاح. تصفّح السوق.')}</p>}
    <section className="hero">
      <div className="hero-copy"><p className="eyebrow">{chosen ? chosen.locality : ui('pickup')}</p>
        <h1>{chosen ? chosen.publicName : t('discover.title')}</h1><p>{ui('subtitle')}</p>
        {allowed(['ADM']) && !canOpenOps(person, marketId) &&
          <Link className="button secondary" href={href('/ops')}>{s('Change thresholds', 'تغيير الحدود')}</Link>}
        {store && <div className="actions"><Link className="button secondary" href={href()}>{ui('browse')}</Link>
          {!person && <Link className="button" href={href('/sign-in?store=' + store)}>{s('Create account', 'إنشاء حساب')} · {ui('signIn')}</Link>}</div>}
      </div>
      {!store && <form className="search" onSubmit={event => {
        event.preventDefault(); setQuery(String(new FormData(event.currentTarget).get('query') ?? '').trim());
      }}>
        <label className="sr-only" htmlFor="search-products">{t('discover.search')}</label>
        <input id="search-products" type="search" name="query" maxLength={120} placeholder={t('discover.search')}/>
        <button type="submit">{t('discover.search')}</button>
      </form>}
    </section>
    <Fault error={error}/>
    {pending && <p role="status">{ui('loading')}</p>}
    {value && <>{main.length ? cards(main) : <p className="empty">{t('discover.empty')}</p>}
      {alternatives.length > 0 && <><h2>{s('Available alternatives', 'بدائل متاحة')}</h2>{cards(alternatives)}</>}
      {store && <div id="ratings" data-testid="p05-store"><PublicReviewList key={store} makerId={store}/></div>}
    </>}
  </div>;
}
