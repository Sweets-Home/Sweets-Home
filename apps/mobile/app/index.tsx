import { StyleSheet, Text } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function IndexRoute() {
  if (__DEV__) {
    const { PersonaPicker }: typeof import('../src/screens/PersonaPicker') = require('../src/screens/PersonaPicker');
    return <PersonaPicker />;
  }
  return (
    <SafeAreaView style={styles.empty}>
      <Text accessibilityRole="header" style={styles.title}>Online Cook Portal</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  empty: { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: '#FAF8F2' },
  title: { color: '#19352B', fontSize: 28, fontWeight: '700', textAlign: 'center' },
});
