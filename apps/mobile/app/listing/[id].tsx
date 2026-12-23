import { ListingDoor } from '../../src/screens/plan05/Trust';
import { Redirect, useLocalSearchParams } from 'expo-router';

export default function ListingRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  if ((__DEV__ || process.env.EXPO_PUBLIC_APP_MODE !== 'sandbox') && typeof id === 'string') {
    const { ListingDetail }: typeof import('../../src/screens/ListingDetail') = require('../../src/screens/ListingDetail');
    return <ListingDoor key={id} listingId={id}><ListingDetail listingId={id} /></ListingDoor>;
  }
  return <Redirect href="/" />;
}
