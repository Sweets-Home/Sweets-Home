import { OrderPage } from '../../../../components/order';
import { OrderReviews } from '../../../../components/plan05/Reviews';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <><OrderPage id={id}/><OrderReviews key={id} orderId={id}/></>;
}
