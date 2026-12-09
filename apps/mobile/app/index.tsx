import { StyleSheet, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Redirect } from 'expo-router';
import { useApi } from '../src/api';

export default function IndexRoute() {
  if (__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') {
    const { PersonaPicker }: typeof import('../src/screens/PersonaPicker') = require('../src/screens/PersonaPicker');
    return <PersonaPicker />;
  }
  if (process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') return <SafeAreaView style={styles.empty}><Text accessibilityRole="header" style={styles.title}>Online Cook Portal</Text></SafeAreaView>;
  return <CustomerIndex />;
}

function CustomerIndex() { const { session } = useApi(); return <><Text accessibilityRole="header">Online Cook Portal</Text><Redirect href={session ? '/home' : '/login'} /></>; }

const styles = StyleSheet.create({
  empty: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#FAF8F2' },
  title: { color: '#19352B', fontSize: 28, fontWeight: '700', textAlign: 'center' },
});
