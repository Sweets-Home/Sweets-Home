import { createTranslator, direction, type Locale } from '@sah/i18n';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { StyleSheet, Text, View, type TextProps } from 'react-native';

interface LocaleState {
  locale: Locale;
  setLocale: (locale: Locale) => void;
  t: ReturnType<typeof createTranslator>;
  dir: 'ltr' | 'rtl';
}

const LocaleContext = createContext<LocaleState | null>(null);

export function LocaleProvider({ children, initial = 'en' }: { children: ReactNode; initial?: Locale }) {
  const [locale, setLocale] = useState<Locale>(initial);
  const value = useMemo<LocaleState>(() => ({
    locale, setLocale, dir: direction(locale), t: createTranslator(locale),
  }), [locale]);
  return (
    <LocaleContext.Provider value={value}>
      <View testID="locale-layout" style={[styles.layout, { direction: value.dir }]}>{children}</View>
    </LocaleContext.Provider>
  );
}

export function useLocale(): LocaleState {
  const value = useContext(LocaleContext);
  if (!value) throw new Error('useLocale outside LocaleProvider');
  return value;
}

export function LocalizedText({ style, ...props }: TextProps) {
  const { dir, locale } = useLocale();
  return <Text
    accessibilityLanguage={locale}
    {...props}
    style={[dir === 'rtl' ? styles.rtl : styles.ltr, style]}
  />;
}

// textAlign 'left' means "start": React Native mirrors left/right inside the RTL
// layout set above, so Arabic text aligns right. Writing 'right' would put it left.
const styles = StyleSheet.create({
  layout: { flex: 1 },
  ltr: { writingDirection: 'ltr', textAlign: 'left' },
  rtl: { writingDirection: 'rtl', textAlign: 'left' },
});
