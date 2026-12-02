import { Redirect } from 'expo-router';

export default function MakerQueueRoute() {
  if (__DEV__) {
    const { MakerQueue }: typeof import('../../src/screens/MakerQueue') = require('../../src/screens/MakerQueue');
    return <MakerQueue />;
  }
  return <Redirect href="/" />;
}
