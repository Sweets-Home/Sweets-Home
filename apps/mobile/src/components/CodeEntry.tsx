import { deliveryText } from '../delivery-copy';
import { ApiError } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import { useState } from 'react';
import { StyleSheet, TextInput, View } from 'react-native';
import { useApi } from '../api';
import { LocalizedText, useLocale } from '../locale';
import { Action } from './CheckoutReview';
import { ErrorBanner } from './ErrorBanner';

/**
 * The maker enters the customer's six-digit pickup code. Arabic-Indic digits are accepted as the same code.
 * Once no attempts are left (or the server reports the lock) the screen says so and Complete pickup stays
 * disabled until a new code is typed, so a locked order is not submitted again by accident.
 */
export function CodeEntry({ orderId, onDone, delivery = false }: { delivery?: boolean; orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t, locale } = useLocale();
  const label = (key: string) => deliveryText(delivery, key, locale, t(key));
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [left, setLeft] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = left === 0 || (error instanceof ApiError && error.code === 'code_locked');

  function edit(value: string) {
    if (locked) { setError(null); setLeft(null); }
    setCode(normalizeDigits(value));
  }

  async function submit() {
    const clean = normalizeDigits(code).trim();
    setError(null);
    if (!/^\d{6}$/.test(clean)) { setError(new ApiError(422, 'invalid_code')); return; }
    setBusy(true);
    try {
      await client.submitCode(orderId, clean);
      onDone();
    } catch (problem) {
      setError(problem);
      if (problem instanceof ApiError && typeof problem.details.remainingAttempts === 'number') setLeft(problem.details.remainingAttempts);
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.box}>
      <LocalizedText style={styles.label}>{label('handoff.enter_code')}</LocalizedText>
      <TextInput
        accessibilityLabel={label('handoff.enter_code')} keyboardType="number-pad" maxLength={6} autoComplete="one-time-code"
        value={code} onChangeText={edit} style={styles.input}
      />
      <Action label={label('handoff.submit')} busy={busy || code.length === 0 || locked} onPress={() => void submit()} primary />
      {locked ? <ErrorBanner code="code_locked" /> : <ErrorBanner error={error} />}
      {left !== null && !locked && <LocalizedText accessibilityLiveRegion="polite" style={styles.label}>{t('handoff.attempts_left', { count: left })}</LocalizedText>}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8, padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF' },
  label: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  // Codes are digits only, always laid out left to right.
  input: { borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8, padding: 12, fontSize: 24, letterSpacing: 4, minHeight: 52, textAlign: 'left', writingDirection: 'ltr', backgroundColor: '#FFFFFF' },
});
