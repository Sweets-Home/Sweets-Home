import type { ReactNode } from 'react';
import type { Subscriptions } from '@sah/contracts';
import { useLocale } from '../../lib/locale';
import styles from './statement.module.css';

type Statement = Subscriptions.Statement;
type Label = [string, string];

const statuses: Record<Subscriptions.InvoiceLine['status'], Label> = {
  paid: ['Paid', 'مدفوعة'], scheduled: ['Grant scheduled', 'منحة مجدولة'], grant: ['Free grant', 'منحة مجانية'],
  expired: ['Expired', 'منتهية'], pending: ['Payment pending', 'الدفع معلّق'], canceled: ['Canceled', 'ملغاة'],
  grace: ['Grace period', 'فترة المهلة'], failed: ['Payment failed', 'تعذّر الدفع'],
};
const events: Record<Statement['timeline'][number]['status'], Label> = {
  invoiced: ['Invoice issued', 'صدرت الفاتورة'], paid: ['Payment recorded', 'سُجّل الدفع'],
  pending: ['Payment initiated', 'بدأت عملية الدفع'], granted: ['Grant started', 'بدأت المنحة'],
  failed: ['Payment attempt failed', 'تعذّرت محاولة الدفع'], period_ended: ['Period ended', 'انتهت الفترة'],
  grant_scheduled: ['Grant scheduled', 'جُدولت المنحة'], renewal_stopped: ['Renewal stopped', 'أُوقف التجديد'],
  preference_changed: ['Renewal choice changed', 'تغيّرت طريقة التجديد'], fallback: ['Returned to Basic', 'عودة إلى الخطة الأساسية'],
  correction: ['Correction recorded', 'سُجّل تصحيح'],
};
const benefits: Record<Statement['benefits'][number], Label> = {
  premium_volume: ['Premium volume rates', 'نسب الخطة المميّزة حسب حجم المبيعات'],
  premium_referral: ['Premium referral rates', 'نسب الإحالة المميّزة'],
  weekly_cycle: ['Weekly payout cycle', 'دورة دفعات أسبوعية'],
};

export function useStatementText() {
  const { locale, money, ui, dir } = useLocale();
  const say = (en: string, ar: string) => locale === 'ar' ? ar : en;
  const amount = (minor: number | null) => minor === null ? ui('unknown') : <bdi dir="ltr">{money(minor, 'USD', 2)}</bdi>;
  const method = (route: 'earnings' | 'website') => route === 'earnings' ? say('Earnings', 'الأرباح') : say('Website', 'الموقع');
  const date = (iso: string, timeZone: string, showOffset = false) => {
    const instant = new Date(iso);
    const display = new Intl.DateTimeFormat(locale, {
      timeZone, calendar: 'gregory', year: 'numeric', month: 'short', day: 'numeric',
      hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
      second: instant.getUTCSeconds() || instant.getUTCMilliseconds() ? '2-digit' : undefined,
      fractionalSecondDigits: instant.getUTCMilliseconds() ? 3 : undefined,
    });
    // Only deadlineLocal and dueLocal carry offsets validated against the billing calendar.
    return <time dateTime={iso}>{display.format(instant)}{showOffset && <> <bdi dir="ltr">UTC{iso.slice(-6)}</bdi></>}</time>;
  };
  return { locale, dir, ui, say, amount, method, date,
    status: (key: keyof typeof statuses) => say(...statuses[key]),
    benefit: (key: keyof typeof benefits) => say(...benefits[key]),
    event: (key: keyof typeof events) => say(...events[key]) };
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

export function Group({ title, children }: { title: string; children: ReactNode }) {
  return <section aria-label={title} className={styles.group}><h3>{title}</h3>{children}</section>;
}

export function Reference({ id }: { id: string }) {
  return <bdi className={styles.reference} dir="ltr">{id}</bdi>;
}
