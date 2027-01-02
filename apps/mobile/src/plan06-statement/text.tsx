import type { Subscriptions } from '@sah/contracts';
import { localTimeWithOffset } from '@sah/domain';
import { formatMoney, isolate } from '@sah/i18n';
import { useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useShopCopy } from '../copy';
import { LocalizedText as Text, useLocale } from '../locale';
import { screenStyles } from '../screens/styles';

type Label = readonly [string, string];

// Arabic is draft pending the bilingual review required before live use.
const statuses: Record<Subscriptions.InvoiceLine['status'], Label> = {
  paid: ['Paid', 'مدفوعة'], scheduled: ['Grant scheduled', 'منحة مجدولة'], grant: ['Free grant', 'منحة مجانية'],
  expired: ['Expired', 'منتهية'], pending: ['Payment not confirmed', 'الدفع غير مؤكد'], canceled: ['Canceled', 'ملغاة'],
  grace: ['Grace period', 'فترة السماح'], failed: ['Payment failed', 'تعذّر الدفع'],
};
const events: Record<Subscriptions.Statement['timeline'][number]['status'], Label> = {
  invoiced: ['Invoice issued', 'صدرت الفاتورة'], paid: ['Payment recorded', 'سُجّل الدفع'],
  pending: ['Payment started', 'بدأت عملية الدفع'], granted: ['Grant started', 'بدأت المنحة'],
  failed: ['Payment attempt failed', 'تعذّرت محاولة الدفع'], period_ended: ['Period ended', 'انتهت الفترة'],
  grant_scheduled: ['Grant scheduled', 'جُدولت المنحة'], renewal_stopped: ['Renewal stopped', 'أُوقف التجديد'],
  preference_changed: ['Renewal choice changed', 'تغيّرت طريقة التجديد'], fallback: ['Returned to Basic', 'عودة إلى الخطة الأساسية'],
  correction: ['Correction recorded', 'سُجّل تصحيح'],
};

export function useStatementText() {
  const { locale } = useLocale();
  const { text } = useShopCopy();
  const unconfirmed = text('Not confirmed', 'غير مؤكد');
  const plain = (minor: number) => formatMoney(locale, minor, 'USD', 2);
  return {
    text,
    status: (key: keyof typeof statuses) => text(...statuses[key]),
    event: (key: keyof typeof events) => text(...events[key]),
    method: (route: 'earnings' | 'website') => route === 'earnings' ? text('Earnings', 'الأرباح') : text('Online', 'عبر الإنترنت'),
    /** Unknown stays unknown. Screen readers can skip a minus sign, so a debit is also said in words. */
    amount: (minor: number | null): Value => minor === null ? { shown: unconfirmed, spoken: unconfirmed } : {
      shown: isolate(plain(minor)),
      spoken: minor < 0 ? text('minus ', 'سالب ') + plain(-minor) : plain(minor),
    },
    /** Every time carries the offset in force at that instant, including across a clock change. */
    date: (iso: string, timeZone: string): Value => {
      const at = new Date(iso);
      const day = new Intl.DateTimeFormat(locale === 'ar' ? 'ar-EG' : 'en-US', {
        timeZone, calendar: 'gregory', day: 'numeric', month: 'short', year: 'numeric',
      }).format(at);
      const local = localTimeWithOffset(at, timeZone);
      const seconds = at.getUTCMilliseconds() ? at.toISOString().slice(16, -1)
        : at.getUTCSeconds() ? at.toISOString().slice(16, 19) : '';
      const clock = local.slice(11, 16) + seconds + ' (UTC' + local.slice(-6) + ')';
      return { shown: day + ' · ' + isolate(clock), spoken: day + ' · ' + clock };
    },
  };
}

type Value = { shown: string; spoken: string };

/** Label and value wrap onto separate lines at large text sizes and are read as one item. */
export function Row({ label, value }: { label: string; value: Value | string }) {
  const { text } = useShopCopy();
  const { shown, spoken } = typeof value === 'string' ? { shown: value, spoken: value } : value;
  return <View accessible accessibilityLabel={label + text(', ', '، ') + spoken} style={styles.row}>
    <Text style={screenStyles.body}>{label}</Text>
    <Text style={styles.value}>{shown}</Text>
  </View>;
}

export function Heading({ children }: { children: string }) {
  return <Text accessibilityRole="header" style={styles.heading}>{children}</Text>;
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return <View style={styles.card}><Heading>{title}</Heading>{children}</View>;
}

export function Disclosure({ title, children }: { title: string; children: ReactNode }) {
  const [expanded, setExpanded] = useState(false);
  return <View style={styles.card}>
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ expanded }}
      onPress={() => setExpanded(open => !open)} style={styles.toggle}>
      <Text style={styles.heading}>{title}</Text>
    </Pressable>
    {expanded && children}
  </View>;
}

export const styles = StyleSheet.create({
  statement: { gap: 14 },
  card: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 8 },
  row: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', columnGap: 12, rowGap: 2 },
  heading: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  value: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  status: { color: '#15543C', fontSize: 20, fontWeight: '700' },
  warning: { color: '#73400F', fontSize: 16, fontWeight: '700' },
  muted: { color: '#4B5D53', fontSize: 14 },
  toggle: { minHeight: 48, justifyContent: 'center' },
  entry: { borderTopWidth: 1, borderTopColor: '#C9D3CC', paddingTop: 10, gap: 8 },
});
