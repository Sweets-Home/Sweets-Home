import { CheckoutResultPage } from '../../../components/purchase';

export default async function Page({ searchParams }: { searchParams: Promise<{ intent?: string | string[] }> }) {
  const { intent } = await searchParams;
  return <CheckoutResultPage intent={typeof intent === 'string' ? intent : undefined} />;
}
