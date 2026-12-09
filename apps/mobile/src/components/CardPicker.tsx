import { ApiError } from '@sah/contracts';
import { useLayoutEffect, useRef, useState } from 'react';
import { Pressable, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { sandboxCards, useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { usePaymentOperation } from '../payment-operation';
import { collectStripeCard, isCardReference } from '../stripe-payment';
import { Action } from './CheckoutReview';
import { ErrorBanner } from './ErrorBanner';

export function CardPicker({ value, onChange, disabled = false, isViewCurrent }: {
  value: string | undefined;
  onChange: (ref: string | undefined) => void;
  disabled?: boolean;
  isViewCurrent?: () => boolean;
}) {
  const { mode, scope } = useApi();
  const copy = useCopy();
  const { t } = useLocale();
  const operation = usePaymentOperation(isViewCurrent);
  const [problem, setProblem] = useState<{ scope: symbol; error: ApiError } | null>(null);
  const choose = useRef(onChange);
  useLayoutEffect(() => { choose.current = onChange; }, [onChange]);

  async function register() {
    const attempt = operation.start();
    if (!attempt) return;
    const failure = () => new ApiError(0, 'stripe_setup_failed');
    setProblem(null);
    if (value) choose.current(undefined);
    try {
      const client = attempt.client();
      const setup = await client.setupPayment();
      attempt.guard();
      if (!setup.setupId || setup.setupId.includes('_secret_')) throw failure();
      const verified = setup.provider === 'stripe' ? await collectStripeCard(setup, attempt.guard) : null;
      attempt.guard();
      if (setup.provider === 'stripe' && verified === null) return; // PaymentSheet canceled
      const { paymentMethodRef } = await client.completePayment(setup.setupId);
      attempt.guard();
      if (!isCardReference(paymentMethodRef) || (verified !== null && verified !== paymentMethodRef)) throw failure();
      choose.current(paymentMethodRef);
    } catch (error) {
      if (attempt.current()) setProblem({ scope, error: error instanceof ApiError ? error : failure() });
    } finally {
      attempt.finish();
    }
  }

  if (mode === 'real') {
    return (
      <View style={styles.group}>
        {value && <LocalizedText accessibilityLiveRegion="polite" style={styles.registered}>{copy('cardRegistered')}</LocalizedText>}
        <Action label={copy(value ? 'replaceTestCard' : 'addTestCard')} busy={operation.pending || disabled} onPress={() => void register()} />
        {operation.pending && <>
          <LocalizedText accessibilityLiveRegion="polite">{t('payment.saving_test_card')}</LocalizedText>
          {!isViewCurrent && <Action label={copy('close')} onPress={operation.cancel} />}
        </>}
        <ErrorBanner error={problem?.scope === scope ? problem.error : null} />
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
