import { describeChanges, presentCheckoutResult, type CheckoutPresentation, type CheckoutResult } from '@sah/contracts';
import { StyleSheet, View } from 'react-native';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from '../screens/styles';
import { Action, useMoneyText } from './CheckoutReview';

const prePaymentStatuses = new Set(['held', 'maker_pending', 'declined', 'expired']);

function statusTitle(status: string): string {
  if (status === 'held') return 'order.title.submitted';
  if (status === 'maker_pending') return 'order.title.waiting_for_maker';
  if (status === 'accepted') return 'order.title.payment_processing';
  return `order.title.${status}`;
}

/** Each maker's outcome and what was actually charged; the total counts captured money only. */
export function ResultRows({ result, presentation = presentCheckoutResult(result), makerNames, onReviewOffer, onOpenOrder }: {
  result: CheckoutResult; presentation?: CheckoutPresentation; makerNames: Record<string, string>;
  onReviewOffer?: (makerId: string) => void; onOpenOrder?: (orderId: string) => void;
}) {
  const { t, locale } = useLocale();
  const copy = useCopy();
  const money = useMoneyText();
  return (
    <View style={styles.stack}>
      {presentation.makers.map((entry, index) => {
        const makerName = entry.makerId ? makerNames[entry.makerId] ?? copy('missingMaker') : copy('missingMaker');
        const charge = entry.chargedMinor > 0
          ? t('charge.charged', { amount: money(entry.chargedMinor) })
          : t(entry.kind === 'order' && !prePaymentStatuses.has(entry.status) ? 'charge.unconfirmed' : 'charge.none');
        return (
          <View key={entry.kind === 'order' ? entry.orderId : `${entry.kind}-${entry.makerId}-${index}`} style={styles.card}>
            <View style={styles.row}>
              <LocalizedText accessibilityRole="header" style={styles.maker}>{makerName}</LocalizedText>
              <LocalizedText testID={entry.makerId ? `charge-${entry.makerId}` : undefined} style={screenStyles.body}>{charge}</LocalizedText>
            </View>
            {entry.kind === 'order' ? (
              <>
                <LocalizedText style={screenStyles.body}>{entry.status === 'completed' ? (locale === 'ar' ? 'مكتمل' : 'Completed') : t(statusTitle(entry.status))}</LocalizedText>
                <View style={styles.row}>
                  <LocalizedText style={screenStyles.body}>{t('checkout.total')}</LocalizedText>
                  <LocalizedText style={screenStyles.body}>{money(entry.totalMinor)}</LocalizedText>
                </View>
                {onOpenOrder && <Action label={`${copy('order')} ${makerName}`} onPress={() => onOpenOrder(entry.orderId)} />}
              </>
            ) : (
              <>
                <LocalizedText style={screenStyles.body}>{t(entry.labelKey)}</LocalizedText>
                {entry.kind === 'rejected' && (
                  <>
                    <LocalizedText style={screenStyles.body}>
                      {t(`errors.${entry.code}`) === `errors.${entry.code}` ? t('errors.offer_changed') : t(`errors.${entry.code}`)}
                    </LocalizedText>
                    {describeChanges(t, entry.changes ?? entry.offer?.changes ?? [], (minor) => money(minor, entry.offer?.currency), locale).map((line) => (
                      <LocalizedText key={line} style={screenStyles.body}>{line}</LocalizedText>
                    ))}
                    {entry.offer && entry.makerId && onReviewOffer && (
                      <Action label={copy('reviewOffer')} onPress={() => onReviewOffer(entry.makerId!)} />
                    )}
                  </>
                )}
              </>
            )}
          </View>
        );
      })}
      <LocalizedText testID="total-charged" style={styles.total}>{t('result.total_charged', { amount: money(presentation.totalChargedMinor) })}</LocalizedText>
    </View>
  );
}

const styles = StyleSheet.create({
  stack: { gap: 10 },
  card: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 6 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  maker: { color: '#19352B', fontSize: 17, fontWeight: '700', flexShrink: 1 },
  total: { color: '#19352B', fontSize: 16, fontWeight: '700' },
});
