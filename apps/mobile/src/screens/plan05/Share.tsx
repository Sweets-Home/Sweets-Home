import { ApiError, newIdempotencyKey, type ResolvedReferral, type ReferralLink } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ScrollView, Share, StyleSheet, TextInput, View, useWindowDimensions } from 'react-native';
import { PILOT_MARKET_ID, useApi } from '../../api';
import { Action } from '../../components/CheckoutReview';
import { LanguageButton } from '../../components/LanguageButton';
import { useShopCopy } from '../../copy';
import { useSandboxResource } from '../../hooks';
import { LocalizedText as Text, useLocale } from '../../locale';
import { AccountScreen } from '../AccountScreen';
import { screenStyles as page } from '../styles';

// One sandbox origin. Never reinterpret a relative path, escapes or a query as a maker URL.
export function approvedLink(value: string): string | null {
  const match = /^http:\/\/localhost:3200\/(?:en|ar)\/r\/([A-Za-z0-9_-]{43})$/.exec(value);
  return match && match[0] === value ? match[1] : null;
}

// The router receives a constant destination, never the incoming address. The opaque
// signup context stays in memory until cancellation, account change or process exit.
let revision = 0;
let generation = 0;
let pending: { revision: number; token: string }[] = [];
type Scan = { shown?: ResolvedReferral; contextId?: string };
let current: { owner: () => boolean; task: Promise<Scan>; revision: number } | undefined;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const notify = () => listeners.forEach(fn => fn());
export function clearInvitation() {
  generation++;
  pending = [];
  current = undefined;
  revision++;
  notify();
}
export function invite(token: string) {
  pending.push({ revision: ++revision, token });
  if (pending.length > 8) pending = [pending[0], ...pending.slice(-7)];
  notify();
}

export function useInvitation() {
  const { client, isAuthCurrent, session } = useApi();
  const rev = useSyncExternalStore(subscribe, () => revision, () => 0);
  const [result, setResult] = useState<{ rev: number; owner: () => boolean; data?: ResolvedReferral }>();
  const active = !!pending.length || current?.owner === isAuthCurrent;
  useEffect(() => {
    if (!isAuthCurrent()) return;
    if (current && current.owner !== isAuthCurrent) current = undefined;
    const epoch = generation;
    for (const scan of pending.splice(0)) {
      const prior = current?.task;
      const task = (async (): Promise<Scan> => {
        const previous = await prior?.catch(() => undefined);
        if (epoch !== generation || !isAuthCurrent() || current?.owner !== isAuthCurrent) throw new Error('stale invitation');
        const linkToken = scan.token;
        scan.token = '';
        try {
          const value = await client.resolveReferral(previous?.contextId
            ? { linkToken, contextId: previous.contextId } : { linkToken });
          if (session && value.contextId) throw new Error('unexpected context');
          return { shown: value, contextId: value.contextId ?? undefined };
        } catch {
          // A failed scan cannot supply a destination. A later scan can still
          // ask the server to revalidate the previous anonymous context.
          return { contextId: previous?.contextId };
        }
      })();
      current = { owner: isAuthCurrent, task, revision: scan.revision };
    }
    const scan = current;
    if (!scan || scan.revision !== rev) return;
    let live = true;
    const finish = (data?: ResolvedReferral) => {
      if (live && scan === current && isAuthCurrent()) setResult({ rev, data, owner: isAuthCurrent });
    };
    void scan.task.then(row => finish(row.shown), () => finish());
    return () => { live = false; };
  }, [rev, client, session, isAuthCurrent]);
  const ready = result?.rev === rev && result.owner === isAuthCurrent;
  return { active, loading: active && !ready, invitation: ready ? result.data : undefined, rev };
}

function useStore(makerId?: string, tick = 0) {
  const { client } = useApi();
  const load = useCallback(async () => {
    if (!makerId) return null;
    const response = await client.getTrustDiscovery(PILOT_MARKET_ID, { limit: 100 });
    const store = response.listings.find(row => row.maker.id === makerId)?.maker;
    if (!store) throw new Error('store unavailable');
    return store;
  }, [makerId, client, tick]);
  return useSandboxResource(load, 30_000);
}

// A registration may have reached the server even if the screen or reply was
// lost. Remember only its status for this guest session across route changes.
type Registration = 'sending' | 'unknown';
const registrations = new WeakMap<() => boolean, Registration>();
function registrationState(owner: () => boolean, state?: Registration) {
  if (state) registrations.set(owner, state);
  else registrations.delete(owner);
  notify();
}

export function InviteAccount({ signup = false }: { signup?: boolean }) {
  const { text } = useShopCopy();
  const { isAuthCurrent, session } = useApi();
  const registration = useSyncExternalStore(subscribe, () => registrations.get(isAuthCurrent));
  const { active, loading, invitation, rev } = useInvitation();
  const visit = useRef(0);
  // A cancelled form must not decorate a later signup. Ignore a StrictMode
  // effect restart and never cancel a newer link or a different account.
  useEffect(() => {
    const mounted = ++visit.current;
    return () => {
      const previous = current;
      void Promise.resolve().then(() => {
        if (mounted === visit.current && current === previous && current?.owner === isAuthCurrent
          && !pending.length && !registrations.has(isAuthCurrent)) clearInvitation();
      });
    };
  }, [isAuthCurrent]);
  if (session || (!active && !signup && !registration)) return <AccountScreen />;
  if (!active || invitation || registration) {
    return <AccountForm key={rev} referral={invitation} signup={signup} registration={registration} />;
  }
  return <ScrollView contentContainerStyle={page.page}>
    <Text accessibilityRole="alert" style={page.body}>{loading ? text('Checking store…', 'جارٍ التحقق من المتجر…')
      : text('This link is unavailable. You can still sign in and browse.', 'الرابط غير متاح. يمكنك تسجيل الدخول وتصفّح المتاجر.')}</Text>
    <Action label={text('Continue without link', 'المتابعة بدون الرابط')} onPress={clearInvitation} />
    <LanguageButton />
  </ScrollView>;
}

function AccountForm({ referral, signup, registration }: {
  referral?: ResolvedReferral; signup: boolean; registration?: Registration;
}) {
  const { label, text } = useShopCopy();
  const { locale } = useLocale();
  const { client, isAuthCurrent, setSession } = useApi();
  const { data, error } = useStore(referral?.makerId);
  const router = useRouter();
  const [signupSelected, setCreate] = useState(signup);
  const recovering = registration === 'unknown';
  const create = signupSelected && !recovering;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [problem, setProblem] = useState('');
  const [submitting, setBusy] = useState(false);
  const busy = submitting || registration === 'sending';
  const live = useRef(false);
  const sending = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function enter() {
    if (!live.current || !isAuthCurrent() || sending.current || busy) return;
    if (registrations.get(isAuthCurrent) !== registration || (create && registration)) return;
    if (referral && (!data || error) && !recovering) return;
    const address = email.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || password.length < (create ? 12 : 1) || (create && !name.trim())) {
      setProblem(text('Check your details. New passwords need at least 12 characters.', 'تحقّق من البيانات. كلمة المرور الجديدة لا تقل عن ١٢ حرفًا.'));
      return;
    }
    const credentials = { email: address, password, ...(referral?.contextId ? { referralContextId: referral.contextId } : {}) };
    sending.current = true;
    setBusy(true);
    setProblem('');
    if (create) registrationState(isAuthCurrent, 'sending');
    try {
      const next = create
        ? await client.accountSignup({ ...credentials, displayName: name.trim(), preferredLanguage: locale })
        : await client.accountLogin(credentials);
      if (!isAuthCurrent()) return;
      if (!live.current) {
        if (create) registrationState(isAuthCurrent, 'unknown');
        return;
      }
      registrationState(isAuthCurrent);
      setPassword('');
      clearInvitation();
      setSession(next);
      router.replace(referral && data && !error ? '/discover?maker=' + referral.makerId : '/home');
    } catch (e) {
      if (!isAuthCurrent()) return;
      if (create) {
        const refused = e instanceof ApiError && [400, 422, 429].includes(e.status);
        registrationState(isAuthCurrent, refused ? undefined : 'unknown');
        if (!refused) {
          if (live.current) { setPassword(''); setCreate(false); }
          return;
        }
      } else if (recovering && e instanceof ApiError && e.status === 401) {
        // An explicit authentication check completed. Never reopen registration automatically.
        if (live.current) setCreate(false);
        registrationState(isAuthCurrent);
      }
      if (live.current) setProblem(text('Check your details and connection, then try again.', 'تحقّق من البيانات والاتصال ثم أعد المحاولة.'));
    } finally { sending.current = false; if (live.current) setBusy(false); }
  }
  if (registration === 'sending') return <View style={page.page}>
    <Text accessibilityLiveRegion="polite" style={page.body}>
      {text('Checking your registration…', 'جارٍ التحقق من إنشاء حسابك…')}
    </Text>
  </View>;
  return <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={page.page}>
    {!referral && <Text style={page.heading} accessibilityRole="header">{label(create ? 'signUp' : 'signIn')}</Text>}
    {recovering && <Text accessibilityRole="alert">{text('Registration may have completed. Sign in to check your account.',
      'ربما اكتمل إنشاء الحساب. سجّل الدخول للتحقق من حسابك.')}</Text>}
    {referral && (error || !data) && !recovering ? <Text accessibilityRole="alert">{error ? text('This store is unavailable.', 'هذا المتجر غير متاح.') : text('Checking store…', 'جارٍ التحقق من المتجر…')}</Text> : <>
      {!!data && !error && <View style={styles.card}>
        <Text style={page.body}>{text('Continue to', 'متابعة إلى')}</Text>
        <Text style={page.heading} accessibilityRole="header">{data.publicName}</Text>
        <Text>{data.locality}</Text>
      </View>}
      {create && <TextInput style={styles.input} accessibilityLabel={text('Name', 'الاسم')} placeholder={text('Name', 'الاسم')}
        maxLength={80} autoComplete="name" value={name} editable={!busy} onChangeText={setName} />}
      <TextInput style={styles.input} accessibilityLabel={text('Email', 'البريد الإلكتروني')} placeholder={text('Email', 'البريد الإلكتروني')}
        maxLength={254} autoComplete="email" keyboardType="email-address" autoCapitalize="none" autoCorrect={false}
        value={email} editable={!busy} onChangeText={setEmail} />
      <TextInput style={styles.input} accessibilityLabel={text('Password', 'كلمة المرور')} placeholder={text('Password', 'كلمة المرور')}
        secureTextEntry maxLength={128} autoComplete={create ? 'new-password' : 'current-password'}
        autoCapitalize="none" autoCorrect={false} value={password} editable={!busy} onChangeText={setPassword} />
      {!!problem && <Text accessibilityRole="alert">{problem}</Text>}
      <Action primary label={label(create ? 'signUp' : 'signIn')} onPress={() => void enter()} busy={busy} />
      {!registration && <Action busy={busy} label={!referral && create
        ? text('Already have an account? Sign in', 'لدي حساب بالفعل')
        : label(create ? 'signIn' : 'signUp')}
        onPress={() => {
          setProblem(''); setPassword('');
          if (!referral && create) router.replace('/login');
          else setCreate(!create);
        }} />}
    </>}
    {referral && !registration && <Action label={text('Continue without link', 'المتابعة بدون الرابط')} busy={busy} onPress={clearInvitation} />}
    <Text style={page.body}>{text('Your session stays in memory only. Sign in again after closing the app.',
      'تُحفظ الجلسة في الذاكرة فقط. سجّل الدخول مجددًا بعد إغلاق التطبيق.')}</Text>
    <LanguageButton />
  </ScrollView>;
}

// Fixed version 4-L, byte mode, one 80-byte data block and 20 parity bytes.
// Only the pinned ASCII address fits this interface. Four quiet modules on all sides.
export function qrModules(address: string): boolean[][] {
  if (!approvedLink(address)) throw new Error('invalid store link');
  const bits: number[] = [];
  function put(value: number, count: number) {
    for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  }
  put(4, 4); put(address.length, 8);
  for (const c of address) put(c.charCodeAt(0), 8);
  put(0, 4);
  for (let pad = 0; bits.length < 640; pad++) put(pad % 2 ? 17 : 236, 8);
  function product(a: number, b: number) {
    let value = 0;
    while (b) {
      if (b & 1) value ^= a;
      b >>= 1;
      a = (a << 1) ^ (a & 128 ? 0x11d : 0);
    }
    return value;
  }
  let divisor = [1];
  for (let i = 0, root = 1; i < 20; i++, root = product(root, 2)) {
    const extended = [...divisor, 0];
    divisor.forEach((c, j) => { extended[j + 1] ^= product(c, root); });
    divisor = extended;
  }
  const parity = Array<number>(20).fill(0);
  for (let i = 0; i < 640; i += 8) {
    const byte = bits.slice(i, i + 8).reduce((a, b) => 2 * a + b, 0);
    const factor = parity.shift()! ^ byte;
    parity.push(0);
    for (let j = 0; j < 20; j++) parity[j] ^= product(divisor[j + 1], factor);
  }
  parity.forEach(b => put(b, 8));
  const grid = Array.from({ length: 33 }, () => Array<number>(33).fill(-1));
  for (let n = 0; n < 33; n++) grid[6][n] = grid[n][6] = 1 - n % 2;
  for (const [cx, cy] of [[3, 3], [29, 3], [3, 29], [26, 26]]) {
    const finder = cx !== 26;
    const radius = finder ? 4 : 2;
    for (let y = Math.max(0, cy - radius); y <= Math.min(32, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(32, cx + radius); x++) {
        const d = Math.max(Math.abs(y - cy), Math.abs(x - cx));
        grid[y][x] = Number(finder ? d !== 2 && d !== 4 : d !== 1);
      }
    }
  }
  // Level L, checkerboard mask, both copies of the format word.
  for (let i = 0; i < 15; i++) {
    const bit = (0x77c4 >> i) & 1;
    if (i <= 7) grid[i < 6 ? i : i + 1][8] = bit;
    else grid[8][i === 8 ? 7 : 14 - i] = bit;
    if (i < 8) grid[8][32 - i] = bit;
    else grid[18 + i][8] = bit;
  }
  grid[25][8] = 1;
  let index = 0;
  let up = true;
  for (let right = 32; right > 0; right -= 2, up = !up) {
    if (right === 6) right--;
    for (let k = 0; k < 33; k++) {
      const y = up ? 32 - k : k;
      for (const x of [right, right - 1]) {
        if (grid[y][x] === -1) grid[y][x] = (bits[index++] ?? 0) ^ Number((x + y) % 2 === 0);
      }
    }
  }
  return Array.from({ length: 41 }, (_, y) => Array.from({ length: 41 }, (_, x) => grid[y - 4]?.[x - 4] === 1));
}

function Code({ address }: { address: string }) {
  const { label } = useShopCopy();
  const { width, scale } = useWindowDimensions();
  const matrix = qrModules(address);
  // Fractional physical row heights can leave white seams when Android
  // rounds a scrolled origin separately from the run's height.
  const pixels = Math.max(1, Math.floor(Math.min(6, (width - 84) / matrix.length) * scale));
  const dip = (modules: number) => modules * pixels / scale;
  const size = dip(matrix.length);
  return <View accessible accessibilityRole="image" accessibilityLabel={label('scan')}
    style={{ width: size, height: size, alignSelf: 'center', backgroundColor: 'white', direction: 'ltr' }}>
    {matrix.map((row, y) => row.map((dark, x) => {
      if (!dark || row[x - 1]) return null;
      let end = x + 1;
      while (row[end]) end++;
      return <View key={y * matrix.length + x} style={{ position: 'absolute', top: dip(y), start: dip(x),
        width: dip(end - x), height: dip(1), backgroundColor: 'black' }} />;
    }))}
  </View>;
}

export function ShareStore({ makerId }: { makerId: string }) {
  const { client, isScopeCurrent } = useApi();
  const { label, text } = useShopCopy();
  const [tick, reload] = useState(0);
  const load = useCallback(async () => (await client.listReferralLinks()).links.find(l => l.status === 'active') ?? false, [client, tick]);
  const links = useSandboxResource(load, 30_000);
  const store = useStore(makerId, tick);
  const [problem, setProblem] = useState(false);
  const [busy, setBusy] = useState(false);
  const live = useRef(false);
  const pendingKey = useRef<string | null>(null);
  const sending = useRef(false);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  async function act(send: boolean, link?: ReferralLink) {
    if (sending.current || !isScopeCurrent()) return;
    sending.current = true;
    setProblem(false); setBusy(true);
    try {
      if (send) {
        const address = link?.shareUrl;
        const latest = await load();
        if (!address || !approvedLink(address) || !latest || latest.shareUrl !== address || latest.linkId !== link.linkId) {
          throw new Error('stale link');
        }
        if (live.current && isScopeCurrent()) await Share.share({ message: address });
      } else {
        pendingKey.current ??= newIdempotencyKey();
        await client.issueReferralLink({ idempotencyKey: pendingKey.current });
        pendingKey.current = null;
        if (live.current && isScopeCurrent()) reload(n => n + 1);
      }
    } catch { if (live.current && isScopeCurrent()) setProblem(true); }
    finally { sending.current = false; if (live.current) setBusy(false); }
  }
  const address = links.data && links.data.shareUrl;
  const failed = !!(links.error || store.error || problem || (links.data && (!address || !approvedLink(address))));
  return <View style={styles.card}>
    <Text accessibilityRole="header" style={page.heading}>{label('share')}</Text>
    {!!store.data && <Text style={page.body}>{store.data.publicName}</Text>}
    {!!store.data && <Text style={page.body}>{store.data.locality}</Text>}
    {failed ? <>
      <Text accessibilityRole="alert">{text('The store or link is unavailable. Check it before sharing.', 'المتجر أو الرابط غير متاح. تحقّق منه قبل المشاركة.')}</Text>
      <Action label={label('retry')} onPress={() => { setProblem(false); reload(n => n + 1); }} />
    </> : store.data && address && links.data ? <>
      <Code address={address} />
      <Text selectable style={{ writingDirection: 'ltr', color: '#15543C', fontSize: 15 }}>{address}</Text>
      <Action primary label={label('share')} busy={busy} onPress={() => links.data && void act(true, links.data)} />
    </> : store.data && links.data === false ?
      <Action label={text('Get store link', 'الحصول على رابط المتجر')} busy={busy} onPress={() => void act(false)} /> : null}
  </View>;
}

const styles = StyleSheet.create({
  card: { padding: 16, borderRadius: 16, backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#C9D3CC', gap: 12 },
  input: { minHeight: 50, padding: 12, borderWidth: 1, borderRadius: 10, borderColor: '#718A7E', color: '#19352B', backgroundColor: '#FFFFFF' },
});
