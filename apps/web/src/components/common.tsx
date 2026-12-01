'use client';

import { ApiError } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, type ReactNode } from 'react';
import { ApiProvider, useApi } from '../lib/api';
import { BasketProvider, useBasket } from '../lib/cart';
import { canOpenOps } from '../lib/staff-access';
import { useLocale } from '../lib/locale';
import type { SandboxBackend } from '../lib/sandbox-backend';

export function isMaker({ mode, person, ownedMaker }: Pick<ReturnType<typeof useApi>, 'mode' | 'person' | 'ownedMaker'>): boolean {
  return mode === 'real' ? Boolean(ownedMaker) : Boolean(person?.grants.some(({ role }) => role === 'maker'));
}

export function ErrorBanner({ error }: { error: unknown }) {
  const { t, ui, href } = useLocale();
  if (!error) return null;
  const code = error instanceof ApiError ? error.code : 'internal_error';
  const reason = code === 'checkout_storage_invalid' || code === 'checkout_indexeddb_unavailable' ? ui('storageError')
    : code === 'cart_changed' ? ui('cartChanged')
    : code === 'sandbox_backend_invalid' || code === 'sandbox_health_invalid' ? ui('backendError')
    : code === 'sandbox_payment_unavailable' ? ui('cardSetupError') : t(`errors.${code}`);
  return <div className="notice error" role="alert">
    <span>{reason === `errors.${code}` ? t('errors.internal_error') : reason}</span>
    {error instanceof ApiError && error.status === 401 && <Link href={href('/sign-in')}>{ui('signIn')}</Link>}
  </div>;
}

export function AuthGate({ children, maker = false }: { children: ReactNode; maker?: boolean }) {
  const api = useApi();
  const { person, restoring } = api;
  const { t, ui, href } = useLocale();
  if (restoring) return <p className="notice" role="status">{ui('loading')}</p>;
  if (!person || isMaker(api) !== maker) {
    return <section className="empty"><h1>{maker ? ui('makernav') : ui('account')}</h1>
      <p>{t('errors.unauthenticated')}</p><Link className="button" href={href('/sign-in')}>{ui('signIn')}</Link>
    </section>;
  }
  return children;
}

export function Allergens({ declared, crossContact }: { declared: string[]; crossContact: string[] }) {
  const { t } = useLocale();
  return <div className="allergens">
    {declared.length ? <p><strong>{t('listing.allergens_declared')}</strong> {declared.join(', ')}</p>
      : <p>{t('listing.no_allergens_declared')}</p>}
    {crossContact.length > 0 && <p><strong>{t('listing.cross_contact')}</strong> {crossContact.join(', ')}</p>}
  </div>;
}

function LanguageLink() {
  const { locale } = useLocale();
  const path = usePathname();
  const query = useSearchParams().toString();
  const target = locale === 'en' ? 'ar' : 'en';
  const suffix = path.replace(/^\/(en|ar)(?=\/|$)/, '');
  return <Link href={`/${target}${suffix}${query ? `?${query}` : ''}`} lang={target} hrefLang={target} className="language">
    {locale === 'en' ? 'العربية' : 'English'}
  </Link>;
}

function Navigation() {
  const api = useApi();
  const { person, signOut, build, market, backendError, mode } = api;
  const { cart } = useBasket();
  const { t, ui, locale, href } = useLocale();
  const path = usePathname();
  const maker = isMaker(api);
  const quantity = cart?.lines.reduce((sum, line) => sum + line.quantity, 0) ?? 0;
  const staff = market && canOpenOps(person, market.id, mode === 'real');
  const links = maker ? [['/maker', ui('makernav')], ['/maker/statement', t('statement.title')]]
    : [['', t('nav.discover')], ['/basket', t('nav.basket')], ['/orders', t('nav.orders')]];
  if (staff) links.push(['/ops', t('nav.ops')]);
  return <>
    <a className="skip" href="#main">{ui('skip')}</a>
    <header className="site-header">
      <div className="wrap header-inner">
        <Link href={href()} className="brand"><span className="brand-mark" aria-hidden="true">✿</span>{ui('brand')}</Link>
        <nav className="tabs" aria-label={ui('account')}>
          {links.map(([suffix, title]) => <Link key={suffix} href={href(suffix)} aria-current={path === href(suffix) ? 'page' : undefined}>
            {title}{suffix === '/basket' && quantity > 0 && <span className="counter">{quantity}</span>}
          </Link>)}
        </nav>
        <div className="header-actions">
          <Suspense fallback={<Link className="language" href={locale === 'en' ? '/ar' : '/en'}>{t('nav.language')}</Link>}><LanguageLink /></Suspense>
          {person ? <details className="session"><summary>{person.displayName}</summary><div className="session-menu">
            <Link href={href('/sign-in')}>{t('persona.title')}</Link>
            <button className="flat" onClick={signOut}>{ui('signOut')}</button>
          </div></details> : <Link className="small-button" href={href('/sign-in')}>{ui('signIn')}</Link>}
        </div>
      </div>
    </header>
    <div className="sandbox-strip"><div className="wrap sandbox-inner">
      <span>{t('app.sandbox_banner')}</span>
      {locale === 'ar' ? <span>{ui('draft')}</span>
        : build && market && <span>{t('app.build', { build: isolate(build.build), market: market.name })}</span>}
    </div></div>
    {backendError ? <div className="wrap"><ErrorBanner error={backendError} /></div> : null}
    {market && !market.checkoutEnabled && <div className="wrap"><p className="notice" role="status">{t('discover.paused')}</p></div>}
  </>;
}

export function WebShell({ backend, children }: { backend: SandboxBackend; children: ReactNode }) {
  const { ui } = useLocale();
  if (backend.kind === 'disabled') return <main className="wrap main" id="main"><h1>{ui('brand')}</h1><p>{ui('unavailable')}</p></main>;
  return <ApiProvider backend={backend}><BasketProvider>
    <Navigation />
    <main className="wrap main" id="main" tabIndex={-1}>{children}</main>
    <footer className="site-footer"><div className="wrap">{ui('brand')} <span>·</span> {ui('demo')}</div></footer>
  </BasketProvider></ApiProvider>;
}
