import { formatRemaining, remainingMs } from '@sah/contracts';
import { formatInstant, isolate } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { LocalizedText, useLocale } from '../locale';

/** Counts down on server time; the absolute deadline is shown in the market's time zone. */
export function Countdown({ untilIso, labelKey, serverNowIso, fetchedAtMs, timeZone }: {
  untilIso: string; labelKey: string; serverNowIso: string; fetchedAtMs: number; timeZone: string;
}) {
  const { t, locale } = useLocale();
  const [deviceNow, setDeviceNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setDeviceNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const remaining = formatRemaining(remainingMs(untilIso, serverNowIso, fetchedAtMs, deviceNow));
  const absolute = t('countdown.ends_at', { time: isolate(formatInstant(locale, untilIso, timeZone)) });
  // The accessible label carries the absolute time, so screen readers are not re-read every second.
  return (
    <View accessible accessibilityLabel={`${t(labelKey)} ${absolute}`}>
      <LocalizedText>{t(labelKey)} <LocalizedText testID="countdown-remaining">{remaining}</LocalizedText></LocalizedText>
      <LocalizedText testID="countdown-absolute">{absolute}</LocalizedText>
    </View>
  );
}
