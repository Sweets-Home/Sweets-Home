import { ApiError, type Personas } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useLayoutEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet } from 'react-native';
import { useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { LanguageButton } from '../components/LanguageButton';
import { useSandboxResource } from '../hooks';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

type Persona = Personas['personas'][number];

const copy = {
  en: { loading: 'Loading sandbox personas', empty: 'No sandbox personas are available.' },
  ar: { loading: 'جارٍ تحميل الشخصيات التجريبية', empty: 'لا توجد شخصيات تجريبية متاحة.' },
};

export function PersonaPicker() {
  const { client, setSession } = useApi();
  const { locale, setLocale, t } = useLocale();
  const router = useRouter();
  const { data, error } = useSandboxResource(client.personas, null);
  const pending = useRef<symbol | null>(null);
  const [selection, setSelection] = useState<{ client: typeof client; id: string } | null>(null);
  const [signInError, setSignInError] = useState<{ client: typeof client; error: unknown } | null>(null);
  const selectedId = selection?.client === client ? selection.id : null;

  useLayoutEffect(() => () => { pending.current = null; }, [client]);

  async function choose(persona: Persona) {
    if (!__DEV__ || pending.current) return;
    const request = Symbol('sign-in');
    pending.current = request;
    setSelection({ client, id: persona.id });
    setSignInError(null);
    try {
      const session = await client.signIn(persona.id);
      if (pending.current !== request) return;
      if (session.personId !== persona.id) throw new ApiError(0, 'internal_error');
      setSession({ ...session, displayName: persona.displayName });
      setLocale(persona.preferredLanguage);
      router.replace('/home');
    } catch (error) {
      if (pending.current === request) setSignInError({ client, error });
    } finally {
      if (pending.current === request) {
        pending.current = null;
        setSelection(null);
      }
    }
  }

  if (!__DEV__) return null;
  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('persona.title')}</LocalizedText>
      <ErrorBanner error={error ?? (signInError?.client === client ? signInError.error : null)} />
      {!data && error == null && <ActivityIndicator accessibilityLabel={copy[locale].loading} color="#15543C" />}
      {data?.personas.length === 0 && <LocalizedText style={screenStyles.body}>{copy[locale].empty}</LocalizedText>}
      {data?.personas.map((persona) => (
        <Pressable
          key={persona.id}
          accessibilityRole="button"
          accessibilityLabel={persona.displayName}
          accessibilityLanguage={persona.preferredLanguage}
          accessibilityState={{ disabled: !!selectedId, busy: selectedId === persona.id }}
          disabled={!!selectedId}
          onPress={() => { void choose(persona); }}
          style={styles.persona}
        >
          <LocalizedText accessibilityLanguage={persona.preferredLanguage} style={styles.personaName}>{persona.displayName}</LocalizedText>
        </Pressable>
      ))}
      <LanguageButton />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  persona: {
    minHeight: 56,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderWidth: 1,
    borderColor: '#C4D3C9',
    borderRadius: 10,
    backgroundColor: '#FFFFFF',
  },
  personaName: { color: '#19352B', fontSize: 17, fontWeight: '600' },
});
