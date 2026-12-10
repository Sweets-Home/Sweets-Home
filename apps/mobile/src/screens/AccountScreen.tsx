import { ApiError } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, TextInput } from 'react-native';
import { useApi } from '../api';
import { Action } from '../components/CheckoutReview';
import { LanguageButton } from '../components/LanguageButton';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

export function AccountScreen({ signup = false }: { signup?: boolean }) {
  const { client, setSession, isAuthCurrent } = useApi();
  const { locale } = useLocale();
  const ar = locale === 'ar';
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const live = useRef(true);
  const pending = useRef<symbol | null>(null);
  useEffect(() => { pending.current = null; setBusy(false); return () => { pending.current = null; }; }, [client, isAuthCurrent]);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function submit() {
    if (pending.current) return;
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || password.length < (signup ? 12 : 1) || password.length > 128 || (signup && !displayName.trim())) {
      setProblem(ar ? 'أدخل بريدًا صحيحًا وكلمة مرور صالحة (١٢ حرفًا على الأقل للحساب الجديد).' : 'Enter a valid email and password (at least 12 characters for a new account).'); return;
    }
    const attempt = Symbol('account submission'); pending.current = attempt; setBusy(true); setProblem('');
    try {
      const session = signup ? await client.accountSignup({ email: address, password, displayName: displayName.trim(), preferredLanguage: locale }) : await client.accountLogin({ email: address, password });
      if (!live.current || pending.current !== attempt || !isAuthCurrent()) return;
      setPassword(''); setSession(session); router.replace('/home');
    } catch (error) {
      if (live.current && pending.current === attempt && isAuthCurrent()) setProblem(error instanceof ApiError && error.status === 401
        ? (ar ? 'البريد أو كلمة المرور غير صحيحة.' : 'Email or password is incorrect.')
        : error instanceof ApiError && error.code === 'account_unavailable'
          ? (ar ? 'لا يمكن إنشاء الحساب. جرّب تسجيل الدخول.' : 'Unable to create this account. Try signing in.')
          : error instanceof ApiError && error.status === 429
            ? (ar ? 'محاولات كثيرة. حاول بعد ١٥ دقيقة.' : 'Too many attempts. Try again in 15 minutes.')
            : (ar ? 'تعذر الاتصال. تأكد من تشغيل واجهة API واتصال الهاتف.' : 'Could not complete the request. Check that the API is running and your phone is connected.'));
    } finally { if (pending.current === attempt) { pending.current = null; if (live.current) setBusy(false); } }
  }
  const field = { borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8, padding: 14, minHeight: 48, color: '#19352B', backgroundColor: '#FFFFFF' };
  return <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView contentContainerStyle={screenStyles.page} keyboardShouldPersistTaps="handled">
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{signup ? (ar ? 'إنشاء حساب' : 'Create account') : (ar ? 'تسجيل الدخول' : 'Sign in')}</LocalizedText>
      {signup && <><LocalizedText>{ar ? 'الاسم' : 'Name'}</LocalizedText><TextInput accessibilityLabel="Name" value={displayName} onChangeText={setDisplayName} maxLength={80} editable={!busy} autoComplete="name" style={field} /></>}
      <LocalizedText>{ar ? 'البريد الإلكتروني' : 'Email'}</LocalizedText>
      <TextInput accessibilityLabel="Email" value={email} onChangeText={setEmail} keyboardType="email-address" autoCapitalize="none" autoCorrect={false} autoComplete="email" maxLength={254} editable={!busy} style={field} />
      <LocalizedText>{ar ? 'كلمة المرور' : 'Password'}</LocalizedText>
      <TextInput accessibilityLabel="Password" value={password} onChangeText={setPassword} secureTextEntry autoCapitalize="none" autoCorrect={false} autoComplete={signup ? 'new-password' : 'current-password'} maxLength={128} editable={!busy} style={field} onSubmitEditing={() => void submit()} />
      {!!problem && <LocalizedText accessibilityRole="alert" style={{ color: '#811F20' }}>{problem}</LocalizedText>}
      <Action label={signup ? (ar ? 'إنشاء حساب' : 'Create account') : (ar ? 'تسجيل الدخول' : 'Sign in')} busy={busy} primary onPress={() => void submit()} />
      <Action label={signup ? (ar ? 'لدي حساب بالفعل' : 'Already have an account? Sign in') : (ar ? 'إنشاء حساب جديد' : 'Create a new account')} busy={busy} onPress={() => router.replace(signup ? '/login' : '/signup')} />
      <LocalizedText style={screenStyles.body}>{ar ? 'تُحفظ الجلسة في الذاكرة فقط. سجّل الدخول مجددًا بعد إغلاق التطبيق.' : 'Your session stays in memory only. Sign in again after closing the app.'}</LocalizedText>
      <LanguageButton />
    </ScrollView>
  </KeyboardAvoidingView>;
}
