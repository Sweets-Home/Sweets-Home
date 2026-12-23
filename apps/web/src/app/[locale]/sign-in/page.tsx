import { z } from 'zod';
import { AccountEntry } from '../../../components/plan05/Share';

export default async function Page({ searchParams }: { searchParams: Promise<{ store?: string }> }) {
  const store = z.uuid().toLowerCase().safeParse((await searchParams).store).data;
  return <AccountEntry key={store} store={store}/>;
}
