import { Pressable, StyleSheet, View } from 'react-native';
import { sandboxCards, useCopy } from '../copy';
import { LocalizedText } from '../locale';

/** Sandbox fake-provider cards only. M4 adds Stripe test-mode card entry. */
export function CardPicker({ value, onChange, disabled = false }: { value: string | undefined; onChange: (ref: string) => void; disabled?: boolean }) {
  const copy = useCopy();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={copy('card')} style={styles.group}>
      {sandboxCards.map(({ ref, key }) => {
        const selected = value === ref;
        return (
          <Pressable
            key={ref} accessibilityRole="radio" accessibilityLabel={copy(key)} accessibilityState={{ selected, disabled }}
            disabled={disabled} onPress={() => onChange(ref)} style={[styles.option, selected && styles.selected]}
          >
            <LocalizedText style={styles.label}>{copy(key)}</LocalizedText>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: 8 },
  option: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 14, borderRadius: 8, borderWidth: 1, borderColor: '#8A9A90', backgroundColor: '#FFFFFF' },
  selected: { borderWidth: 3, borderColor: '#15543C' },
  label: { color: '#19352B', fontSize: 16 },
});
