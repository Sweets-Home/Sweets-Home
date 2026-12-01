import { isolate } from '@sah/i18n';
import { Platform, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { SANDBOX_POLL_MS } from '../config';
import { useAnnounce, useSandboxResource } from '../hooks';
import { LocalizedText, useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

export function SandboxBanner() {
  const { client, market, marketError } = useApi();
  const { t, dir } = useLocale();
  const { data: health, error } = useSandboxResource(client.health, SANDBOX_POLL_MS);
  const paused = market?.checkoutEnabled === false;
  const status = paused ? t('discover.paused') : null;
  useAnnounce(status, paused ? 'market_paused' : null);

  const build = health?.build;
  const name = market?.name ?? '—';
  return (
    <View style={styles.bar}>
      <LocalizedText accessibilityRole="summary" style={styles.title}>{t('app.sandbox_banner')}</LocalizedText>
      {build && <LocalizedText style={styles.detail}>{t('app.build', {
        build: dir === 'rtl' ? isolate(build) : build,
        market: dir === 'rtl' ? isolate(name) : name,
      })}</LocalizedText>}
      {error != null || marketError != null ? <ErrorBanner error={error ?? marketError} /> : null}
      <View accessibilityLiveRegion={Platform.OS === 'web' ? 'polite' : undefined}>
        {status && <LocalizedText style={styles.paused}>{status}</LocalizedText>}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    backgroundColor: '#F5EAD5',
    borderBottomColor: '#DECCAC',
    borderBottomWidth: 1,
    gap: 6,
    paddingHorizontal: 20,
    paddingVertical: 12,
  },
  title: { color: '#473513', fontSize: 15, fontWeight: '700' },
  detail: { color: '#473513', fontSize: 14 },
  paused: { color: '#542E13', fontWeight: '600', fontSize: 15 },
});
