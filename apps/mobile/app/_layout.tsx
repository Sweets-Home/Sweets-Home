import { Stack } from 'expo-router';

export default function RootLayout() {
  if (__DEV__) {
    const { SandboxLayout }: typeof import('../src/SandboxLayout') = require('../src/SandboxLayout');
    return <SandboxLayout />;
  }
  return <Stack screenOptions={{ headerShown: false }} />;
}
