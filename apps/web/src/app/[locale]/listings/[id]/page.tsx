import { ListingPage } from '../../../../components/catalog';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <ListingPage id={(await params).id} />;
}
