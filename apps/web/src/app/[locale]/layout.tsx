import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';
import { WebShell } from '../../components/common';
import { LocaleProvider } from '../../lib/locale';
import { resolveSandboxBackend } from '../../lib/sandbox-backend';
import './styles.css';

export const metadata: Metadata = {
  title: 'Sweets at Home',
  description: 'Small-batch desserts from local makers, ready to request for pickup.',
};

export function generateStaticParams() { return [{ locale: 'en' }, { locale: 'ar' }]; }

export default async function Layout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  if (locale !== 'en' && locale !== 'ar') notFound();
  const backend = resolveSandboxBackend({
    environment: process.env.NODE_ENV, mode: process.env.SAH_WEB_BACKEND,
    apiUrl: process.env.SAH_WEB_API_URL, marketId: process.env.SAH_WEB_MARKET_ID,
  });
  return <html lang={locale} dir={locale === 'ar' ? 'rtl' : 'ltr'}>
    <body><LocaleProvider locale={locale}>
      <WebShell backend={backend}>{children}</WebShell>
    </LocaleProvider></body>
  </html>;
}
