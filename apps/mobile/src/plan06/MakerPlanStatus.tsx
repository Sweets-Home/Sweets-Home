import { localTimeWithOffset } from '@sah/domain';
import { isolate } from '@sah/i18n';
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, StyleSheet, View } from 'react-native';
import { useShopCopy } from '../copy';
import { LocalizedText as Text, useLocale } from '../locale';
import { screenStyles } from '../screens/styles';
import { useMakerPlan, type MakerPlanProps } from './useMakerPlan';

export type { MakerPlanProps } from './useMakerPlan';

function localEnd(end: string, timeZone: string, arabic: boolean) {
  const date = new Date(end);
  const day = new Intl.DateTimeFormat(arabic ? 'ar-EG' : 'en-US', {
    timeZone, calendar: 'gregory', day: 'numeric', month: 'short', year: 'numeric',
  }).format(date);
  const local = localTimeWithOffset(date, timeZone);
  const seconds = date.getUTCMilliseconds() ? date.toISOString().slice(16, -1)
    : date.getUTCSeconds() ? date.toISOString().slice(16, 19) : '';
  return day + ' · ' + isolate(local.slice(11, 16) + seconds + ' (UTC' + local.slice(-6) + ')');
}

/** Isolated read-only section. The surrounding maker screen owns scrolling. */
export function MakerPlanStatus(props: MakerPlanProps) {
  const plan = useMakerPlan(props);
  const { locale } = useLocale();
  const { text } = useShopCopy();
  const status = {
    basic: text('Basic', 'الخطة الأساسية'),
    paid: text('Premium · Active', 'الخطة المميزة · سارية'),
    grant: text('Premium · Grant', 'الخطة المميزة · منحة'),
    grace: text('Premium · Grace period', 'الخطة المميزة · فترة السماح'),
    review: text('Plan under review', 'الخطة قيد المراجعة'),
  };
  const label = plan ? status[plan.status] : null;
  const scope = props.session?.scope;
  const maker = props.session?.owner?.makerId;
  // A slow refresh clears the card. Keep the spoken outcome across that gap
  // so the same status is not announced on every poll.
  const spoken = useRef<{ scope: symbol; maker: string; status: string } | null>(null);
  useEffect(() => {
    if (!scope || !maker) {
      spoken.current = null;
      return;
    }
    if (!plan || !label) return;
    const last = spoken.current;
    if (last?.scope === scope && last.maker === maker && last.status === plan.status) return;
    spoken.current = { scope, maker, status: plan.status };
    AccessibilityInfo.announceForAccessibility(label);
  }, [scope, maker, plan, label]);
  if (!plan || !label) return null;

  const benefits = {
    premium_volume: text('Marketplace commission reflects qualifying orders this week.',
      'تُحتسب عمولة السوق بناءً على الطلبات المؤهلة هذا الأسبوع.'),
    premium_referral: text('Referral commission applies separately to eligible orders.',
      'تُحتسب عمولة الإحالة بشكل مستقل للطلبات المؤهلة.'),
    weekly_cycle: text('Weekly payout cycle', 'دورة الدفعات الأسبوعية'),
  };
  const end = plan.status === 'grace' ? text('Grace ends', 'تنتهي فترة السماح')
    : plan.status === 'grant' ? text('Grant ends', 'تنتهي المنحة') : text('Current term ends', 'تنتهي المدة الحالية');
  return <View style={styles.card}>
    <Text accessibilityRole="header" style={styles.heading}>{text('Your plan', 'خطتك')}</Text>
    <Text accessibilityLabel={label} style={[styles.status,
      (plan.status === 'grace' || plan.status === 'review') && styles.pending]}>{label}</Text>
    {plan.coverage && <Text style={screenStyles.body}>
      {end} · {localEnd(plan.coverage.end, plan.coverage.timezone, locale === 'ar')}
    </Text>}
    {plan.status === 'paid' && <Text style={screenStyles.body}>{plan.renewal
      ? text('Renewal is scheduled.', 'تمت جدولة التجديد.')
      : text('Renewal is off.', 'التجديد متوقف.')}</Text>}
    {plan.benefits.length > 0 && <View style={styles.benefits}>
      <Text accessibilityRole="header" style={styles.heading}>{text('Current benefits', 'المزايا الحالية')}</Text>
      {plan.benefits.map(key => <Text key={key} style={screenStyles.body}>{benefits[key]}</Text>)}
    </View>}
  </View>;
}

const styles = StyleSheet.create({
  card: { padding: 16, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 8 },
  heading: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  status: { color: '#15543C', fontSize: 22, fontWeight: '700' },
  pending: { color: '#73400F' },
  benefits: { borderTopWidth: 1, borderTopColor: '#C9D3CC', marginTop: 4, paddingTop: 12, gap: 8 },
});
