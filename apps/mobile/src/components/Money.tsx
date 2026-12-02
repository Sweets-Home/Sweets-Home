import { formatMoney, isolate } from '@sah/i18n';
import type { TextProps } from 'react-native';
import { useApi } from '../api';
import { LocalizedText, useLocale } from '../locale';

/** Integer minor units, formatted for the locale and bidi-isolated so a price never reorders RTL text. */
export function Money({ minor, currency, exponent, ...rest }: { minor: number; currency: string; exponent?: number } & TextProps) {
  const { locale } = useLocale();
  const { market } = useApi();
  const digits = exponent ?? (market?.currency === currency ? market.currencyExponent : 2);
  return <LocalizedText {...rest}>{isolate(formatMoney(locale, minor, currency, digits))}</LocalizedText>;
}
