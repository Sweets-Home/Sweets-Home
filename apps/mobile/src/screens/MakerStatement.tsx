import { deliveryText } from '../delivery-copy';
import type { Statement } from '@sah/contracts';
import { formatInstant, isolate } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { useMoneyText } from '../components/CheckoutReview';
import { ErrorBanner } from '../components/ErrorBanner';
import { useCopy, type CopyKey } from '../copy';
import { LocalizedText, useLocale } from '../locale';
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
  const { client, market, mode } = useApi();
  const { t, locale } = useLocale();
  const copy = useCopy();
  const money = useMoneyText();
  const [data, setData] = useState<Statement | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    client.statement().then((statement) => { if (live) setData(statement); }, (problem: unknown) => { if (live) setError(problem); });
    return () => { live = false; };
  }, [client]);

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('statement.title')}</LocalizedText>
      <ErrorBanner error={error} />
      {!data && !error && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {data && (
        <>
          <View style={styles.card}>
            <Row label={deliveryText(mode === 'real', 'statement.pending', locale, t('statement.pending'))} value={money(data.totals.pendingMinor, data.currency)} />
            <Row label={t('statement.earned')} value={money(data.totals.earnedMinor, data.currency)} />
            <Row label={t('statement.adjustments')} value={money(data.totals.adjustmentsMinor, data.currency)} />
          </View>
          {data.lines.map((line) => (
            <View key={line.sellerOrderId} style={styles.card}>
              <LocalizedText style={styles.strong}>{deliveryText(mode === 'real', `statement.earning_reason.${line.earningReason}`, locale, t(`statement.earning_reason.${line.earningReason}`))}</LocalizedText>
              <Row label={t('checkout.products')} value={money(line.productNetMinor, data.currency)} />
              <Row label={t('statement.commission')} value={money(line.commissionMinor, data.currency)} />
              {line.deliveryMinor !== 0 && <Row label={line.payableStatus === 'reversed' ? (locale === 'ar' ? 'رسوم التوصيل الأصلية' : 'Original delivery fee') : (locale === 'ar' ? 'رسوم التوصيل للطباخ' : 'Delivery fee passed to maker')} value={money(line.deliveryMinor, data.currency)} />}
              <Row label={t('statement.you_receive')} value={money(line.payableMinor, data.currency)} strong />
              {line.eligibleAt && market && (
                <LocalizedText style={screenStyles.body}>{t('statement.eligible_on', { time: isolate(formatInstant(locale, line.eligibleAt, market.timezone)) })}</LocalizedText>
              )}
              <LocalizedText style={styles.muted}>{copy('orderRef')} {isolate(line.sellerOrderId)}</LocalizedText>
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
