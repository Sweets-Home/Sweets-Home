import type { OwnedMaker } from '@sah/contracts';
import { Redirect, useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView } from 'react-native';
import { useApi } from '../api';
import { LanguageButton } from '../components/LanguageButton';
import { LocalizedText, useLocale } from '../locale';
import { SuspensionNotices } from '../support/SuspensionNotices';
import { screenStyles } from './styles';

const switchPersona = { en: 'Switch persona', ar: 'تبديل الشخصية التجريبية' };
const customerLinks = [
  { href: '/discover', label: 'nav.discover' },
  { href: '/basket', label: 'nav.basket' },
  { href: '/orders', label: 'nav.orders' },
] as const;
const makerLinks = [
  { href: '/maker/queue', label: 'nav.queue' },
  { href: '/maker/statement', label: 'statement.title' },
] as const;

/** Buyers get the shopping journey; a persona that runs a kitchen gets its requests and earnings. */
export function Home() {
  const { session, setSession, client, customerApp, mode } = useApi();
  const { locale, t } = useLocale();
  const router = useRouter();
  const [maker, setMaker] = useState<{ token: string; owned: OwnedMaker | null } | null>(null);
  const token = session?.token ?? null;

  useEffect(() => {
    if (!token) return;
    let live = true;
    client.ownedMaker().then(
      (owned) => { if (live) setMaker({ token, owned }); },
      () => { if (live) setMaker({ token, owned: null }); },
    );
    return () => { live = false; };
  }, [client, token]);

  if (!session) return <Redirect href="/" />;
  const known = maker?.token === token ? maker : null;
  const links = known ? (known.owned ? makerLinks : customerLinks) : [];

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{session.displayName}</LocalizedText>
      {links.map(({ href, label }) => (
        <Pressable key={href} accessibilityRole="button" onPress={() => router.push(href)} style={screenStyles.secondaryButton}>
          <LocalizedText style={screenStyles.secondaryLabel}>{t(label)}</LocalizedText>
        </Pressable>
      ))}
      {known?.owned && <Pressable accessibilityRole="button" onPress={() => router.push('/maker/fulfillment')} style={screenStyles.secondaryButton}>
        <LocalizedText style={screenStyles.secondaryLabel}>{locale === 'ar' ? 'إعدادات التوصيل' : 'Delivery settings'}</LocalizedText>
      </Pressable>}
      {known?.owned && mode === 'real' && <SuspensionNotices />}
      <Pressable
        accessibilityRole="button"
        onPress={() => { if (customerApp) void client.accountLogout().catch(() => {}); setSession(null); }}
        style={screenStyles.primaryButton}
      >
        <LocalizedText style={screenStyles.primaryLabel}>{customerApp ? (locale === 'ar' ? 'تسجيل الخروج' : 'Sign out') : switchPersona[locale]}</LocalizedText>
      </Pressable>
      <LanguageButton />
    </ScrollView>
  );
}
