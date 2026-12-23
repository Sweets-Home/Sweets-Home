'use client';

import { ApiError, ReferralContextId, Session } from '@sah/contracts';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { useRead } from '../../lib/read';
import { SignInPage } from '../catalog';
import { Fault, field, key, own, PlanStyle, scopeKey, useTask, useWords } from './copy';

// QR Model 2, fixed version 6-L, byte mode, mask 0. The link stays in the browser.
// Two 68-byte data blocks each carry 18 Reed-Solomon parity bytes.
export function makeQR(value: string) {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length > 134) return null;
  const data = [0x40 | bytes.length >> 4, (bytes.length & 15) << 4];
  for (const b of bytes) {
    data[data.length - 1] |= b >> 4;
    data.push((b & 15) << 4);
  }
  for (let i = 0; data.length < 136; i++) data.push(i % 2 ? 0x11 : 0xec);
  const multiply = (a: number, b: number) => {
    let n = 0;
    while (b) {
      if (b & 1) n ^= a;
      b >>= 1;
      a = (a << 1) ^ ((a & 128) ? 0x11d : 0);
    }
    return n;
  };
  let poly = [1];
  for (let i = 0, root = 1; i < 18; i++, root = multiply(root, 2)) {
    const next = [...poly, 0];
    poly.forEach((n, j) => next[j + 1] ^= multiply(n, root));
    poly = next;
  }
  const parity = (block: number[]) => {
    const work = block.concat(Array(18).fill(0));
    for (let i = 0; i < block.length; i++) {
      const factor = work[i];
      poly.forEach((n, j) => work[i + j] ^= multiply(n, factor));
    }
    return work.slice(block.length);
  };
  const left = data.slice(0, 68), right = data.slice(68);
  const stream = [...left, ...parity(left)].flatMap((n, i) => [n, i < 68 ? right[i] : 0]);
  parity(right).forEach((n, i) => stream[137 + 2 * i] = n);
  const grid = Array.from({ length: 41 }, () => Array<boolean | null>(41).fill(null));
  for (let i = 0; i < 41; i++) grid[i][6] = grid[6][i] = !(i % 2);
  for (const [x, y] of [[3, 3], [37, 3], [3, 37], [34, 34]]) {
    const radius = x === 34 ? 2 : 4;
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      if (grid[y + dy]?.[x + dx] === undefined) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      grid[y + dy][x + dx] = radius === 2 ? d !== 1 : d !== 2 && d !== 4;
    }
  }
  const format = (i: number) => Boolean(0x77c4 & (1 << i));
  for (let i = 0; i < 15; i++) {
    if (i < 8) grid[8][40 - i] = format(i);
    else grid[26 + i][8] = format(i);
    if (i < 8) grid[i < 6 ? i : i + 1][8] = format(i);
    else grid[8][i === 8 ? 7 : 14 - i] = format(i);
  }
  grid[33][8] = true;
  let index = 0, up = true;
  for (let x = 40; x > 0; x -= 2) {
    if (x === 6) x--;
    for (let k = 0; k < 41; k++) for (const col of [x, x - 1]) {
      const y = up ? 40 - k : k;
      if (grid[y][col] !== null) continue;
      const bit = (stream[index >> 3] >> (7 - index % 8)) & 1;
      grid[y][col] = Boolean(bit ^ (1 - (col + y) % 2));
      index++;
    }
    up = !up;
  }
  return grid;
}

function QR({ url }: { url: string }) {
  const { s } = useWords();
  const matrix = makeQR(url);
  if (!matrix) return <p>{s('Use Copy link for this long address.', 'استخدم نسخ الرابط لهذا العنوان الطويل.')}</p>;
  return <svg role="img" aria-label={s('Store QR code', 'رمز المتجر للمسح')} viewBox="0 0 49 49" width="245" height="245"
    style={{ height: 'auto', display: 'block', margin: '1rem auto' }} shapeRendering="crispEdges">
    <rect width="49" height="49" fill="white"/>
    <path fill="black" d={matrix.map((row, y) => row.map((on, x) => on ? 'M' + (x + 4) + ' ' + (y + 4) + 'h1v1h-1z' : '').join('')).join('')}/>
  </svg>;
}

export function Share() {
  const api = useApi();
  return own(api) ? <MakerLinks key={scopeKey(api)}/> : null;
}
function MakerLinks() {
  const { client, marketId, ownedMaker, isSessionCurrent } = useApi();
  const { s, ui } = useWords();
  const [show, setShow] = useState(false);
  const [notice, setNotice] = useState('');
  const [unknown, setUnknown] = useState(false);
  const task = useTask();
  const load = useCallback(async () => {
    const [links, view] = await Promise.all([client.listReferralLinks(), client.getTrustDiscovery(marketId)]);
    return { active: links.links.find(l => l.status === 'active'), maker: view.listings.find(l => l.maker.id === ownedMaker?.id)?.maker };
  }, [client, ownedMaker?.id, marketId]);
  const read = useRead(load);
  const active = read.value?.active;
  const url = active?.shareUrl && new URL(active.shareUrl).origin === window.location.origin ? active.shareUrl : null;
  const change = (action: 'create' | 'replace' | 'revoke', reason = '') => task.run(async () => {
    setNotice(''); setShow(false);
    if (!isSessionCurrent()) return;
    try {
      if (!active) await client.issueReferralLink(key());
      else if (action === 'replace') await client.replaceReferralLink(active.linkId, { reason }, key());
      else await client.revokeReferralLink(active.linkId, { reason }, key());
      await read.reload();
      setNotice(s('Store link updated.', 'تم تحديث رابط المتجر.'));
    } catch (error) {
      setUnknown(true);
      throw error;
    }
  });
  return <section className="p05 panel" data-testid="p05-share"><PlanStyle/>
    <p className="eyebrow">{read.value?.maker?.publicName ?? ui('makernav')}</p>
    <h2>{s('Share my store', 'مشاركة متجري')}</h2>
    <p>{s('Invite buyers to see your store. Replacing or revoking a link also retires its QR code.',
      'ادعُ المشترين إلى متجرك. استبدال الرابط أو إلغاؤه يوقف رمز المسح الخاص به أيضًا.')}</p>
    <Fault error={task.error ?? read.error}/>
    <p role="status">{task.pending || read.pending ? ui('loading') : notice}</p>
    {unknown || read.error ? <button onClick={() => { task.clear(); setUnknown(false); void read.reload(); }}>{ui('refresh')}</button> :
      read.value && !read.pending && <>{!active ?
        <button onClick={() => void change('create')} disabled={task.pending}>{s('Create store link', 'إنشاء رابط المتجر')}</button> :
        <><div className="actions">
          {url ? <>
            <button disabled={task.pending} onClick={() => void task.run(async () => {
              await navigator.clipboard.writeText(url);
              setNotice(s('Link copied.', 'تم نسخ الرابط.'));
            })}>{s('Copy link', 'نسخ الرابط')}</button>
            <button className="secondary" aria-expanded={show} onClick={() => setShow(!show)}>{show ?
              s('Hide QR code', 'إخفاء الرمز') : s('Show QR code', 'إظهار رمز المسح')}</button>
          </> : <p className="warm">{s('This address cannot be shared from this site.', 'لا يمكن مشاركة هذا العنوان من هذا الموقع.')}</p>}
        </div>
        {show && url && <QR url={url}/>}
        <details><summary>{s('Replace or revoke', 'استبدال أو إلغاء')}</summary>
          <form onSubmit={e => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            void change(data.get('action') === 'replace' ? 'replace' : 'revoke', field(data, 'reason'));
          }}>
            <label>{ui('reason')}<input name="reason" required maxLength={500}/></label>
            <label>{s('Action', 'الإجراء')}<select name="action" required defaultValue="">
              <option value="" disabled>—</option><option value="replace">{s('Replace link', 'استبدال الرابط')}</option>
              <option value="revoke">{s('Revoke link', 'إلغاء الرابط')}</option>
            </select></label>
            <button disabled={task.pending}>{s('Confirm retirement of old link', 'تأكيد إيقاف الرابط القديم')}</button>
          </form>
        </details></>}</>}
  </section>;
}


const contextSlot = (scope: string) => scope + ':signup-context';
function context(scope: string) {
  const existing = ReferralContextId.safeParse(sessionStorage.getItem(contextSlot(scope)));
  return existing.success ? existing.data : undefined;
}
// A tab holds one guest flow per backend and market. Only the server-issued
// context is persisted. Never let two first scans race or a late reply restore
// a context after the account has changed.
const pending = new Map<string, Promise<void>>();
const generations = new Map<string, number>();
function clearContext(scope: string) {
  generations.set(scope, (generations.get(scope) ?? 0) + 1);
  try { sessionStorage.removeItem(contextSlot(scope)); } catch { /* Storage may be disabled. */ }
}
function scan(api: ReturnType<typeof useApi>, token: string) {
  const { client, person, storage } = api;
  const scope = storage.scope;
  const generation = generations.get(scope);
  const result = (pending.get(scope) ?? Promise.resolve()).then(async () => {
    if (generation !== generations.get(scope)) throw new ApiError(401, 'unauthenticated');
    let contextId: string | undefined;
    try { contextId = context(scope); } catch { /* Browsing is still possible. */ }
    const reply = await client.resolveReferral({ linkToken: token, contextId });
    if (generation !== generations.get(scope)) return reply;
    if (person) clearContext(scope);
    else if (reply.contextId) {
      try {
        if (!sessionStorage.getItem(storage.sessionKey)) sessionStorage.setItem(contextSlot(scope), reply.contextId);
      } catch { /* Continue as an ordinary guest. */ }
    }
    return reply;
  });
  const done = result.then(() => {}, () => {});
  pending.set(scope, done);
  void done.then(() => { if (pending.get(scope) === done) pending.delete(scope); });
  return result;
}

export function ReferralLanding({ token }: { token: string }) {
  const api = useApi();
  const { client, mode, restoring, person, storage } = api;
  const { s, href } = useWords();
  const router = useRouter();
  // A single in-flight exchange also covers a Strict Mode effect replay.
  const exchange = useRef<{ token: string; client: typeof client; result: ReturnType<typeof client.resolveReferral> } | null>(null);
  useEffect(() => {
    if (restoring) return;
    let live = true;
    const invalid = () => { if (live) router.replace(href('?link=invalid')); };
    if (mode !== 'real' || !/^[a-zA-Z0-9_-]{43}$/.test(token)) { invalid(); return; }
    if (exchange.current?.token !== token || exchange.current.client !== client) {
      exchange.current = { token, client, result: scan(api, token) };
    }
    void exchange.current.result.then(value => {
      if (!live) return;
      router.replace(href('?store=' + value.makerId));
    }).catch(invalid);
    return () => { live = false; };
  }, [client, token, mode, person, restoring, storage.scope, router, href]);
  return <p className="notice" role="status">{s('Checking store link…', 'جارٍ التحقّق من رابط المتجر…')}</p>;
}

const navigateHome = (href: string) => window.location.replace(href);
type EntryProps = { store?: string; navigate?: (path: string) => void };
export function AccountEntry(props: EntryProps) {
  const api = useApi();
  return <ScopedEntry key={scopeKey(api) + String(api.restoring)} {...props}/>;
}

function ScopedEntry({ store, navigate = navigateHome }: EntryProps) {
  const { client, mode, storage, marketId, person, restoring } = useApi();
  const { s, ui, href, locale } = useWords();
  const [signup, setSignup] = useState(false);
  // Store a tab-local flag before dispatch. It contains no account details.
  // A remount during a lost reply must still require the login check.
  const recoverySlot = storage.scope + ':signup-unconfirmed';
  const [recover, setRecover] = useState(() => {
    try { return typeof window !== 'undefined' && sessionStorage.getItem(recoverySlot) !== null; }
    catch { return true; }
  });
  const task = useTask();
  const maker = useRead(useCallback(async () => store && mode === 'real'
    ? (await client.getTrustDiscovery(marketId)).listings.find(c => c.maker.id === store)?.maker ?? null : null, [client, store, marketId, mode]));
  useEffect(() => {
    if (!person) return;
    clearContext(storage.scope);
    try { sessionStorage.removeItem(recoverySlot); } catch { /* Storage may be unavailable. */ }
  }, [person, storage.scope, recoverySlot]);
  if (mode !== 'real' || person) return <SignInPage/>;
  if (restoring) return <p role="status">{ui('loading')}</p>;
  return <div className="p05" data-testid="p05-auth"><PlanStyle/>
    <section className="narrow panel">
      <p className="eyebrow">{maker.value?.publicName ?? ui('account')}</p>
      <h2>{signup ? s('Create account', 'إنشاء حساب') : ui('signIn')}</h2>
      <p className="muted">{s('Use synthetic details in this sandbox. Existing accounts keep their original store association.',
        'استخدم بيانات تجريبية هنا. تحتفظ الحسابات الحالية بارتباطها الأصلي بالمتجر.')}</p>
      <Fault error={task.error}/>
      {recover && !task.error && <p className="notice">{s('Sign in to check whether registration completed.', 'سجّل الدخول للتحقق من اكتمال التسجيل.')}</p>}
      <form className="stack" key={String(signup)} onSubmit={e => {
        e.preventDefault();
        const data = new FormData(e.currentTarget);
        void task.run(async () => {
          await pending.get(storage.scope);
          if (!task.live()) return;
          if (sessionStorage.getItem(storage.sessionKey)) throw new ApiError(401, 'unauthenticated');
          const account = { email: field(data, 'email'), password: String(data.get('password')), referralContextId: context(storage.scope) };
          if (signup) {
            if (sessionStorage.getItem(recoverySlot) !== null) {
              setSignup(false); setRecover(true);
              throw new ApiError(0, 'signup_unconfirmed');
            }
            sessionStorage.setItem(recoverySlot, 'pending');
          }
          let response;
          try {
            response = signup ? await client.accountSignup({ ...account, displayName: field(data, 'name'), preferredLanguage: locale })
              : await client.accountLogin(account);
          } catch (error) {
            if (!task.live() || sessionStorage.getItem(storage.sessionKey)) return;
            if (signup) {
              if (!(error instanceof ApiError) || !error.status || error.status === 409 || error.status >= 500) {
                setSignup(false); setRecover(true);
                throw new ApiError(0, 'signup_unconfirmed');
              }
              sessionStorage.removeItem(recoverySlot);
            } else if (recover && error instanceof ApiError && error.status === 401 && error.code === 'unauthenticated') {
              // The service checked the credentials. Let the buyer correct them
              // or explicitly choose registration. Never replay automatically.
              sessionStorage.removeItem(recoverySlot);
              setRecover(false);
              throw new ApiError(401, 'signup_login_rejected');
            }
            throw error;
          }
          if (!task.live() || sessionStorage.getItem(storage.sessionKey)) return;
          // The existing provider verifies /me and maker ownership on a fresh navigation.
          // Do not insert a second account into its live session.
          const session = Session.parse(response);
          clearContext(storage.scope);
          sessionStorage.setItem(storage.sessionKey, JSON.stringify(session));
          sessionStorage.removeItem(recoverySlot);
          navigate(href(store ? '?store=' + store : ''));
        });
      }}>
        {signup && <label>{s('Display name', 'اسم العرض')}<input name="name" autoComplete="nickname" required maxLength={80}/></label>}
        <label>{s('Email', 'البريد الإلكتروني')}<input name="email" dir="ltr" type="email" required autoComplete="email" maxLength={254}/></label>
        <label>{s('Password', 'كلمة المرور')}<input name="password" dir="ltr" type="password" minLength={signup ? 12 : 1} maxLength={128}
          required autoComplete={signup ? 'new-password' : 'current-password'}/></label>
        {signup && <small>{s('Use at least 12 characters.', 'استخدم ١٢ حرفًا على الأقل.')}</small>}
        <div className="actions"><button disabled={task.pending}>{signup ? s('Create my account', 'إنشاء حسابي') : ui('signIn')}</button>
          {!recover && <button type="button" className="secondary" disabled={task.pending} onClick={() => { setSignup(!signup); task.clear(); }}>
            {signup ? ui('signIn') : s('Create account', 'إنشاء حساب')}</button>}</div>
        {task.pending && <p role="status">{ui('loading')}</p>}
      </form>
    </section>
    <fieldset disabled={task.pending} onClickCapture={e => {
      if (e.target instanceof Element && e.target.closest('button')) clearContext(storage.scope);
    }} style={{ border: 0, padding: 0 }}><SignInPage/></fieldset>
  </div>;
}
