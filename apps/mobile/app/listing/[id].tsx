import { Redirect, useLocalSearchParams } from 'expo-router';

export default function ListingRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if (__DEV__ && typeof id === 'string') {
    const { ListingDetail }: typeof import('../../src/screens/ListingDetail') = require('../../src/screens/ListingDetail');
    return <ListingDetail listingId={id} />;
  }
  return <Redirect href="/" />;
}
