import { ApiError } from '@sah/contracts';
import { StyleSheet } from 'react-native';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';

export function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : 'internal_error';
}

export function ErrorBanner({ error, code }: { error?: unknown; code?: string | null }) {
  const { t } = useLocale();
  const copy = useCopy();
  const key = code ?? (error == null ? null : errorCode(error));
  if (!key) return null;
  const translationKey = `errors.${key}`;
  const message = key === 'stripe_native_required' ? copy('stripeNativeRequired') : t(translationKey);
  return (
    <LocalizedText accessibilityRole="alert" testID="error-banner" style={styles.error}>
      {message === translationKey ? t('errors.internal_error') : message}
    </LocalizedText>
  );
}

const styles = StyleSheet.create({
  error: { color: '#811F20', backgroundColor: '#FBE7E3', padding: 12, borderRadius: 8, fontSize: 15 },
});
