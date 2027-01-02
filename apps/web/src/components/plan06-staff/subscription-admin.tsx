'use client';

import { useEffect, useReducer, type ReactNode } from 'react';
import type { Subscriptions as S } from '@sah/contracts';
import { useLocale } from '../../lib/locale';
import { useCopy } from './copy';
import { FinanceInvestigation } from './finance';
import type { captureSubscriptionRead, Selection, StaffSession } from './staff-read';
import styles from './subscription.module.css';

export { captureSubscriptionRead, type Selection, type StaffSession } from './staff-read';

type Props = {
  session: StaffSession;
  selection: Selection;
  read: ReturnType<typeof captureSubscriptionRead>;
};

/** Renders again when access ends, even if nobody touches the page. */
export function useDeadline(deadline: number) {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const delay = deadline - Date.now();
    const timer = Number.isFinite(delay)
      ? setTimeout(refresh, Math.max(0, Math.min(delay, 2_147_483_647))) : undefined;
    window.addEventListener('pageshow', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pageshow', refresh);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [deadline, revision]);
}

export function calendar(locale: string, timeZone: string) {
  try {
    const format = new Intl.DateTimeFormat(locale, {
      calendar: 'gregory', timeZone, year: 'numeric', month: 'short', day: 'numeric',
      hour: '2-digit', minute: '2-digit', second: '2-digit', timeZoneName: 'shortOffset',
    });
    return (at: string) => <time dateTime={at}>{format.format(new Date(at))}</time>;
  } catch {
    return null;
  }
}

function SupportHistory({ timeline, stamp }: {
  timeline: S.SupportHistory['timeline']; stamp: (at: string) => ReactNode;
}) {
  const { say, label } = useCopy();
  const title = say('Subscription history', 'سجل الاشتراك');
  return <section className={styles.panel} aria-label={title}>
    <h2>{title}</h2>
    {timeline.length ? <ol className={styles.history}>
      {timeline.map(({ at, status }, index) => <li key={index}>
        <strong>{label(status)}</strong> {stamp(at)}
      </li>)}
    </ol> : <p>{say('No events recorded.', 'لا توجد أحداث مسجّلة.')}</p>}
  </section>;
}

export function SubscriptionAdmin({ session, selection, read }: Props) {
  const { locale } = useLocale();
  const { say } = useCopy();
  const data = read?.current(session, selection);
  useDeadline(data && read ? read.deadline : Infinity);
  const zone = data?.role === 'FIN' ? data.value.timezone : session.market?.timezone;
  const stamp = zone && calendar(locale, zone);
  if (!data || !stamp) return <p role="status">{say('Subscription details unavailable.', 'تفاصيل الاشتراك غير متاحة.')}</p>;
  return data.role === 'FIN'
    ? <FinanceInvestigation invoice={data.value} stamp={stamp} />
    : <SupportHistory timeline={data.value.timeline} stamp={stamp} />;
}
