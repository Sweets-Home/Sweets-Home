import { deliveryText } from '../delivery-copy';
import type { Order } from '@sah/contracts';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { LocalizedText, useLocale } from '../locale';
import { Action, useMoneyText } from './CheckoutReview';
import { ErrorBanner } from './ErrorBanner';

type Disposition = 'return_to_stock' | 'waste';
const REASON = 'Canceled by maker before pickup';

/**
 * Spec p.14: the maker cancels a confirmed order before handoff. The server refunds the customer's full total once
 * and charges the maker the actual card fee. Two steps (what happens to the item, then confirm) because it cannot be undone.
 */
export function MakerCancelConfirm({ order, onDone }: { order: Order; onDone: () => void }) {
  const { client } = useApi();
  const { t, locale } = useLocale();
  const money = useMoneyText();
  const [open, setOpen] = useState(false);
  const [disposition, setDisposition] = useState<Disposition | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!order.nextActions.includes('maker_cancel')) return null;

  async function confirm() {
    if (!disposition) return;
    setBusy(true);
    setError(null);
    try {
      await client.makerCancel(order.id, order.version, order.method === 'delivery' ? 'Canceled by maker before delivery handoff' : REASON, disposition);
      setOpen(false);
      onDone();
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  if (!open) return <Action label={t('action.maker_cancel')} onPress={() => setOpen(true)} />;
  return (
    <View style={styles.box}>
      <LocalizedText accessibilityRole="header" style={styles.strong}>{deliveryText(order.method === 'delivery', 'maker_cancel.title', locale, t('maker_cancel.title'))}</LocalizedText>
      <LocalizedText style={styles.body}>{t('maker_cancel.explain', { amount: money(order.totals.totalMinor, order.currency) })}</LocalizedText>
      <View accessibilityRole="radiogroup" style={styles.group}>
        {(['return_to_stock', 'waste'] as const).map((choice) => (
          <Pressable
            key={choice} accessibilityRole="radio" accessibilityState={{ selected: disposition === choice }} accessibilityLabel={t(`maker_cancel.${choice}`)}
            onPress={() => setDisposition(choice)} style={[styles.option, disposition === choice && styles.selected]}
          >
            <LocalizedText style={styles.body}>{t(`maker_cancel.${choice}`)}</LocalizedText>
          </Pressable>
        ))}
      </View>
      <Action label={t('maker_cancel.confirm')} busy={busy || !disposition} onPress={() => void confirm()} primary />
      <Action label={t('maker_cancel.keep')} busy={busy} onPress={() => setOpen(false)} />
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 10, padding: 14, borderWidth: 2, borderColor: '#B91C1C', borderRadius: 10, backgroundColor: '#FFFFFF' },
  strong: { color: '#19352B', fontSize: 17, fontWeight: '700' },
  body: { color: '#19352B', fontSize: 16 },
  group: { gap: 8 },
  option: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 14, borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8 },
  selected: { borderWidth: 3, borderColor: '#15543C' },
});
