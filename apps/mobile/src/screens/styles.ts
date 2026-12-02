import { StyleSheet } from 'react-native';

export const screenStyles = StyleSheet.create({
  canvas: { backgroundColor: '#FAF8F2' },
  page: { padding: 20, gap: 14, alignSelf: 'center', width: '100%', maxWidth: 560 },
  heading: { color: '#19352B', fontSize: 28, fontWeight: '700', marginBottom: 4 },
  body: { color: '#19352B', fontSize: 16 },
  primaryButton: {
    minHeight: 50,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 10,
    backgroundColor: '#15543C',
  },
  primaryLabel: { color: '#FFFFFF', fontSize: 16, fontWeight: '700' },
  secondaryButton: {
    minHeight: 50,
    justifyContent: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#15543C',
    backgroundColor: '#FFFFFF',
  },
  secondaryLabel: { color: '#15543C', fontSize: 16, fontWeight: '700' },
});
