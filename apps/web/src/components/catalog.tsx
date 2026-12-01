'use client';

import { addToBasket } from '@sah/contracts';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useMemo, useState } from 'react';
import { useApi } from '../lib/api';
import { useBasket } from '../lib/cart';
import { useLocale } from '../lib/locale';
import { useRead } from '../lib/read';
import { sandboxMarketId } from '../lib/sandbox-config';
import { canOpenOps } from '../lib/staff-access';
import { Allergens, ErrorBanner, isMaker } from './common';

export function DiscoverPage() {
  const { client, marketId = sandboxMarketId } = useApi();
  const { t, ui, money, href } = useLocale();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const load = useCallback(() => client.discovery(marketId, query || undefined), [client, marketId, query]);
  const { value, error, pending } = useRead(load);
  return <>
    <section className="hero">
      <div className="hero-copy"><p className="eyebrow">{ui('pickup')}</p><h1>{t('discover.title')}</h1><p>{ui('subtitle')}</p></div>
      <form className="search" onSubmit={(event) => { event.preventDefault(); setQuery(search.trim()); }}>
        <label className="sr-only" htmlFor="search-products">{t('discover.search')}</label>
        <input id="search-products" value={search} onChange={(event) => setSearch(event.target.value)}
          type="search" placeholder={t('discover.search')} />
        <button type="submit">{t('discover.search')}</button>
      </form>
    </section>
    <ErrorBanner error={error} />
    {pending && <p role="status">{ui('loading')}</p>}
    {value && value.listings.length === 0 && <p className="empty">{t('discover.empty')}</p>}
    {value && <div className="catalog-grid">
      {value.listings.map((listing) => <article className="catalog-card" key={listing.listingId}>
        <div className={`dessert dessert-${listing.maker.id}`} aria-hidden="true">
          <div className="dessert-plate"><i /><i /><i /><i /><i /><i /></div>
        </div>
        <div className="card-content">
          <p className="eyebrow">{listing.maker.publicName}</p>
          <h2><Link href={href(`/listings/${listing.listingId}`)}>{listing.title}</Link></h2>
          <p className="muted">{listing.maker.locality} · {listing.portion}</p>
          <div className="between"><strong>{money(listing.priceMinor, listing.currency)}</strong>
            <span className="badge">{listing.available ? t('listing.available', { count: listing.available }) : t('listing.sold_out')}</span>
          </div>
        </div>
      </article>)}
    </div>}
  </>;
}

type ListingWrite = { scope: object; status: 'pending' | 'added' | 'failed'; error?: unknown };

export function ListingPage({ id }: { id: string }) {
  const api = useApi();
  const { client, market, person } = api;
  const { cart, error: storageError, edit } = useBasket();
  const { t, ui, money, href } = useLocale();
  const load = useCallback(() => client.listing(id), [client, id]);
  const { value, error, pending } = useRead(load);
  const scope = useMemo(() => ({}), [client, id]);
  const [write, setWrite] = useState<ListingWrite | null>(null);
  const currentWrite = write?.scope === scope ? write : null;
  const added = currentWrite?.status === 'added';
  if (!value) return <><ErrorBanner error={error} />{pending && <p role="status">{ui('loading')}</p>}</>;
  const listing = value;
  async function add() {
    const pending: ListingWrite = { scope, status: 'pending' };
    setWrite(pending);
    try {
      await edit((lines) => addToBasket(lines, listing));
      setWrite((previous) => previous === pending ? { scope, status: 'added' } : previous);
    } catch (error) {
      setWrite((previous) => previous === pending ? { scope, status: 'failed', error } : previous);
    }
  }
  return <>
    <Link className="back" href={href()}>{ui('browse')}</Link>
    <div className="listing-layout">
      <div className={`dessert dessert-${listing.maker.id} large-dessert`} aria-hidden="true"><div className="dessert-plate"><i /><i /><i /><i /><i /><i /></div></div>
      <article className="panel listing-info">
        <p className="eyebrow">{listing.maker.publicName} · {listing.maker.locality}</p>
        <h1>{listing.title}</h1><p className="lede">{listing.description}</p>
        <p className="price">{money(listing.priceMinor, listing.currency)} <small>{listing.portion}</small></p>
        <p className="badge">{t('listing.pickup_only')} · {listing.available ? t('listing.available', { count: listing.available }) : t('listing.sold_out')}</p>
        <ErrorBanner error={currentWrite?.error ?? storageError} />
        {person && !isMaker(api) && <button onClick={() => void add()} disabled={currentWrite?.status === 'pending' || !cart || !listing.available || market?.checkoutEnabled === false}>{t('basket.add')}</button>}
        {!person && <Link className="button" href={href('/sign-in')}>{ui('signIn')}</Link>}
        <p role="status" className="action-status">{added ? t('basket.added') : ''}</p>
        {added && <Link href={href('/basket')}>{t('nav.basket')}</Link>}
      </article>
    </div>
    <section className="panel details">
      <h2>{t('listing.ingredients')}</h2><p>{listing.ingredients.join(', ')}</p>
      <Allergens declared={listing.allergensDeclared} crossContact={listing.crossContact} />
      <h2>{ui('storage')}</h2><p>{listing.storage}</p>
    </section>
  </>;
}

export function SignInPage() {
  const { client, signIn, person, mode, marketId = sandboxMarketId } = useApi();
  const { t, ui, href } = useLocale();
  const router = useRouter();
  const load = useCallback(() => client.personas(), [client]);
  const { value, pending, error } = useRead(load);
  const [busy, setBusy] = useState(false);
  const [signInError, setError] = useState<unknown>(null);
  async function pick(id: string) {
    setBusy(true); setError(null);
    try {
      const account = await signIn(id);
      router.replace(href(canOpenOps(account.person, marketId, mode === 'real') ? '/ops' : account.maker ? '/maker' : ''));
    } catch (problem) { setError(problem); }
    finally { setBusy(false); }
  }
  return <section className="narrow panel">
    <p className="eyebrow">{ui('demo')}</p><h1>{t('persona.title')}</h1>
    <ErrorBanner error={signInError ?? error} />
    {pending && <p role="status">{ui('loading')}</p>}
    <div className="stack">
      {value?.personas.map((persona) => <button className="secondary persona" key={persona.id} onClick={() => void pick(persona.id)} disabled={busy}>
        <span>{persona.displayName}</span>{person?.personId === persona.id ? <span aria-hidden="true">✓</span>
          : mode !== 'real' && <span>{persona.id.startsWith('maker') ? ui('makernav') : ui('browse')}</span>}
      </button>)}
    </div>
  </section>;
}
