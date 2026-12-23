import { z } from 'zod';
import { Discover } from '../../components/plan05/Trust';

export default async function Page({ searchParams }: { searchParams: Promise<{ store?: string; link?: string }> }) {
  const params = await searchParams;
  const store = z.uuid().toLowerCase().safeParse(params.store).data;
  return <Discover key={store} store={store} invalid={params.link === 'invalid'}/>;
}
