import { ApiError } from '@sah/contracts';
import { useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { sandboxCards, useCopy } from '../copy';
import { LocalizedText } from '../locale';
import { Action } from './CheckoutReview';
import { ErrorBanner } from './ErrorBanner';

/**
 * Sandbox cards only; M4 adds Stripe test-mode card entry.
 * In-app sandbox: choose a scripted test card. Real sandbox API: the server registers a fake-provider card
 * for this buyer, because it charges only cards it registered (payment_method_not_owned otherwise).
 */
export function CardPicker({ value, onChange, disabled = false }: { value: string | undefined; onChange: (ref: string) => void; disabled?: boolean }) {
  const { client, mode } = useApi();
  const copy = useCopy();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  async function register() {
    setBusy(true);
    setError(null);
    try {
      const setup = await client.setupPayment();
      if (setup.provider !== 'fake') throw new ApiError(0, 'sandbox_payment_unavailable');
      const { paymentMethodRef } = await client.completePayment(setup.setupId);
      if (!paymentMethodRef.trim()) throw new ApiError(0, 'sandbox_payment_unavailable');
      onChange(paymentMethodRef);
    } catch (problem) {
      setError(problem);
    } finally {
      setBusy(false);
    }
  }

  if (mode === 'real') {
    return (
      <View style={styles.group}>
        {value && <LocalizedText accessibilityLiveRegion="polite" style={styles.registered}>{copy('cardRegistered')}</LocalizedText>}
        {!value && <Action label={copy('addTestCard')} busy={busy || disabled} onPress={() => void register()} />}
        <ErrorBanner error={error} />
      </View>
    );
  }

  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={copy('card')} style={styles.group}>
      {sandboxCards.map(({ ref, key }) => {
        const selected = value === ref;
        return (
          <Pressable
            key={ref} accessibilityRole="radio" accessibilityLabel={copy(key)} accessibilityState={{ selected, disabled }}
            disabled={disabled} onPress={() => onChange(ref)} style={[styles.option, selected && styles.selected]}
          >
            <LocalizedText style={styles.label}>{copy(key)}</LocalizedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 8 },
  option: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: '#8A9A90', backgroundColor: '#FFFFFF' },
  selected: { borderWidth: 3, borderColor: '#15543C' },
  label: { color: '#19352B', fontSize: 16 },
  registered: { color: '#15543C', fontSize: 16, fontWeight: '700' },
});
