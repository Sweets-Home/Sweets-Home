import { deliveryText } from '../delivery-copy';
import type { Statement } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { isolate } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { useSupportText } from '../support/shared';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { ErrorBanner } from '../components/ErrorBanner';
import { useCopy, type CopyKey } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { MakerPayouts } from '../order-money/MakerPayouts';
import { localMoneyView } from '../order-money/scope';
import { MakerPlan } from '../plan06-host/MakerPlan';
import { screenStyles } from './styles';

function adjustmentLabel(reason: string): CopyKey {
  switch (reason) {
    case 'processor_cost':
    case 'unrecovered_processor_cost': return 'cardFee';
    case 'processor_cost_correction': return 'feeCorrection';
    case 'missing_item': return 'missingItemRefund';
    case 'customer_late_cancel_retained': return 'lateCancelRetained';
    default: return 'otherAdjustment';
  }
}

function Row({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <View style={styles.row}>
      <LocalizedText style={strong ? styles.strong : screenStyles.body}>{label}</LocalizedText>
      <LocalizedText style={strong ? styles.strong : screenStyles.body}>{value}</LocalizedText>
    </View>
  );
}

/** What each order earns the maker after commission, whether it is awaiting pickup or earned, and adjustments. */
export function MakerStatement() {
  const { client, market, mode, scope, session } = useApi();
  const router = useRouter();
  const { text, when } = useSupportText();
  const { t, locale } = useLocale();
  const copy = useCopy();
  const money = useMoneyText();
  const [result, setResult] = useState<{ scope: symbol; data?: Statement; error?: unknown }>();
  const { data, error } = result?.scope === scope ? result : {};

  useEffect(() => {
    let live = true;
    client.statement().then(data => { if (live) setResult({ scope, data }); },
      (error: unknown) => { if (live) setResult({ scope, error }); });
    return () => { live = false; };
  }, [client, scope]);

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('statement.title')}</LocalizedText>
      <MakerPlan />
      <ErrorBanner error={error} />
      {!data && !error && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {data && (
        <>
          <View style={styles.card}>
            <Row label={deliveryText(mode === 'real', 'statement.pending', locale, t('statement.pending'))} value={money(data.totals.pendingMinor, data.currency)} />
            <Row label={t('statement.earned')} value={money(data.totals.earnedMinor, data.currency)} />
            <Row label={t('statement.adjustments')} value={money(data.totals.adjustmentsMinor, data.currency)} />
          </View>
          {localMoneyView(mode, session, market, data.currency) && <MakerPayouts />}
          {data.lines.map((line) => (
            <View key={line.sellerOrderId} style={styles.card}>
              <LocalizedText style={styles.strong}>{deliveryText(mode === 'real', `statement.earning_reason.${line.earningReason}`, locale, t(`statement.earning_reason.${line.earningReason}`))}</LocalizedText>
              <Row label={t('checkout.products')} value={money(line.productNetMinor, data.currency)} />
              <Row label={t('statement.commission')} value={money(line.commissionMinor, data.currency)} />
              {line.deliveryMinor !== 0 && <Row label={line.payableStatus === 'reversed' ? (locale === 'ar' ? 'رسوم التوصيل الأصلية' : 'Original delivery fee') : (locale === 'ar' ? 'رسوم التوصيل للطباخ' : 'Delivery fee passed to maker')} value={money(line.deliveryMinor, data.currency)} />}
              <Row label={t('statement.you_receive')} value={money(line.payableMinor, data.currency)} strong />
              {line.eligibleAt && market && (
                <LocalizedText style={screenStyles.body}>{t('statement.eligible_on', { time: when(line.eligibleAt) })}</LocalizedText>
              )}
              <LocalizedText style={styles.muted}>{copy('orderRef')} {isolate(line.sellerOrderId)}</LocalizedText>
              {mode === 'real' && <>
                {line.providerRef && <LocalizedText selectable style={styles.muted}>
                  {text('Payment reference', 'مرجع الدفع')} · {isolate(line.providerRef)}
                </LocalizedText>}
                {line.eligibleAt && <LocalizedText style={styles.muted}>
                  {text('Eligibility does not confirm bank arrival. No arrival date is available.', 'لا تؤكد الأهلية وصول المبلغ إلى البنك. لا يتوفر تاريخ وصول.')}
                </LocalizedText>}
                <Action label={text('View order and cases', 'عرض الطلب والحالات')}
                  onPress={() => router.push({ pathname: '/maker/orders/[id]', params: { id: line.sellerOrderId } })} />
              </>}
            </View>
          ))}
          {data.adjustments.length > 0 && <LocalizedText accessibilityRole="header" style={styles.strong}>{t('statement.adjustments')}</LocalizedText>}
          {data.adjustments.map((adjustment, index) => (
            <View key={index} style={styles.card}>
              <Row label={copy(adjustmentLabel(adjustment.reason))} value={money(adjustment.amountMinor, data.currency)} />
            </View>
          ))}
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 6 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  strong: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  muted: { color: '#4B5D53', fontSize: 13 },
});
