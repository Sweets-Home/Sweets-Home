'use client';

import type { Subscriptions as S } from '@sah/contracts';
import { useEffect, useRef, type ReactNode } from 'react';
import { useOfferCopy, type Market } from './copy';
import styles from './offers.module.css';

/** Who is affected, what changes from the earlier version, and the effect of the next step. */
export function Impact({ title, target, terms, prior, market, effect, stale, children }: {
  title: string; target: { marketId: string | null; makerId: string | null }; terms: S.OfferTerms; prior: S.Offer | null;
  market: Market; effect: ReactNode; stale: boolean; children: ReactNode;
}) {
  const { say, audience, terms: rows } = useOfferCopy(market);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  const before = new Map(prior ? rows(prior.terms) : []);
  return <section className={styles.panel} aria-label={title}>
    <h3 ref={heading} tabIndex={-1}>{title}</h3>
    <p><strong>{say('Affects', 'يؤثر في')}</strong> {audience(target)}</p>
    <div className={styles.scroll}><table>
      <thead><tr><th scope="col">{say('Term', 'الشرط')}</th>
        {prior && <th scope="col">{say('Earlier version', 'النسخة السابقة')} {prior.version}</th>}
        <th scope="col">{say('This version', 'هذه النسخة')}</th></tr></thead>
      <tbody>{rows(terms).map(([label, value]) => <tr key={label}><th scope="row">{label}</th>
        {prior && <td>{before.get(label) ?? '–'}</td>}<td>{value}</td></tr>)}</tbody>
    </table></div>
    <p>{effect}</p>
    {stale && <p className="notice">{say('This offer changed. Close this review and check the current version.',
      'تغيّر هذا العرض. أغلق هذه المراجعة وتحقّق من النسخة الحالية.')}</p>}
    {children}
  </section>;
}
