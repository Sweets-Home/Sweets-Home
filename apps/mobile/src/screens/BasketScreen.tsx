import { groupByMaker } from '@sah/contracts';
import { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useBasket } from '../basket';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

/**
 * One basket, one seller order per maker. Totals here are display estimates;
 * checkout first asks the server for each maker's price and shows any difference before sending (A07).
 */
export function BasketScreen() {
  const { cart, error, remove } = useBasket();
  const { t } = useLocale();
  const [removeError, setRemoveError] = useState<unknown>(null);
  const groups = cart ? groupByMaker(cart.lines) : [];

  async function onRemove(listingId: string) {
    setRemoveError(null);
    try { await remove(listingId); } catch (failure) { setRemoveError(failure); }
  }

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('basket.title')}</LocalizedText>
      <ErrorBanner error={error ?? removeError} />
      {cart && groups.length === 0 && <LocalizedText style={screenStyles.body}>{t('basket.empty')}</LocalizedText>}
      {groups.length > 1 && <LocalizedText style={screenStyles.body}>{t('basket.separate_orders')}</LocalizedText>}
      {groups.map((group) => (
        <View key={group.makerId} style={styles.group}>
          <LocalizedText accessibilityRole="header" style={styles.maker}>{group.makerName}</LocalizedText>
          {group.lines.map((line) => (
            <View key={line.listingId} style={styles.line}>
              <LocalizedText style={screenStyles.body}>{line.quantity} × {line.title}</LocalizedText>
              <Pressable
                accessibilityRole="button" accessibilityLabel={`${t('basket.remove')} ${line.title}`}
                onPress={() => void onRemove(line.listingId)} style={styles.remove}
              >
                <LocalizedText style={styles.removeLabel}>{t('basket.remove')}</LocalizedText>
              </Pressable>
            </View>
          ))}
          <View style={styles.line}>
            <LocalizedText style={styles.total}>{t('basket.maker_total', { maker: group.makerName })}</LocalizedText>
            <Money minor={group.totalMinor} currency={group.lines[0].currency} style={styles.total} />
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  group: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 8 },
  maker: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  line: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  total: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  remove: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 },
  removeLabel: { color: '#811F20', fontSize: 15, fontWeight: '700' },
});
