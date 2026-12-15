import { ApiError, randomId, type CommandOptions } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';
import { useApi } from '../api';
import { Action } from '../components/CheckoutReview';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from '../screens/styles';

export function useSupportText() {
  const { locale } = useLocale();
  const { market } = useApi();
  const zone = market?.timezone ?? 'UTC';
  const date = useMemo(() => new Intl.DateTimeFormat([locale, 'en'], {
    timeZone: zone, year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }), [locale, zone]);
  return {
    text: (en: string, ar: string) => locale === 'ar' ? ar : en,
    when: (iso: string) => isolate(date.format(new Date(iso))),
  };
}

export function Heading({ children }: { children: ReactNode }) {
  return <LocalizedText accessibilityRole="header" style={styles.title}>{children}</LocalizedText>;
}

export function Field({ label, value, onChange, disabled, maxLength = 2000, single, numeric }: {
  label: string; value: string; onChange: (value: string) => void;
  disabled?: boolean; maxLength?: number; single?: boolean; numeric?: boolean;
}) {
  const { dir } = useLocale();
  return <View style={styles.group}>
    <LocalizedText style={styles.bold}>{label}</LocalizedText>
    <TextInput accessibilityLabel={label} value={value} maxLength={maxLength} multiline={!single}
      editable={!disabled} onChangeText={onChange} keyboardType={numeric ? 'number-pad' : 'default'}
      autoCapitalize={single ? 'none' : 'sentences'} autoCorrect={!single}
      style={[styles.input, !single && styles.multiline, { writingDirection: dir }]} />
  </View>;
}

export function Choice({ label, checked, toggle, multiple, disabled }: {
  label: string; checked: boolean; toggle: () => void; multiple?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityLabel={label} accessibilityRole={multiple ? 'checkbox' : 'radio'}
    accessibilityState={{ checked, disabled }} onPress={toggle} disabled={disabled}
    style={[styles.option, checked && styles.selected]}>
    <View style={[styles.mark, multiple && styles.square, checked && styles.filled]}>
      {checked && <LocalizedText style={styles.tick}>✓</LocalizedText>}
    </View>
    <LocalizedText style={[screenStyles.body, styles.optionLabel]}>{label}</LocalizedText>
  </Pressable>;
}

export function LoadState({ error, retry }: { error: unknown; retry: () => void }) {
  const copy = useCopy();
  const { text } = useSupportText();
  if (!error) return <LocalizedText accessibilityLiveRegion="polite">{copy('loading')}</LocalizedText>;
  return <>
    <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('Unable to retrieve this record. Check your access and try again.', 'تعذّر تحميل السجل. تحقّق من صلاحية الوصول وحاول مجددًا.')}
    </LocalizedText>
    <Action label={copy('refresh')} onPress={retry} />
  </>;
}

/** Retain the original, immutable form submission until the server acknowledges it or declines it. */
export function useCommand<T>(onSuccess: (receipt: T) => void, onConflict?: () => void) {
  const { isScopeCurrent } = useApi();
  const mounted = useRef(false);
  const sending = useRef(false);
  const pending = useRef<(() => Promise<T>) | null>(null);
  const [state, setState] = useState<'idle' | 'busy' | 'retry' | 'declined'>('idle');
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function current() { return mounted.current && isScopeCurrent(); }

  async function submit(send: (call: CommandOptions) => Promise<T>) {
    if (!current() || sending.current) return;
    sending.current = true;
    setState('busy');
    try {
      if (!pending.current) {
        const call = { idempotencyKey: randomId() };
        pending.current = () => send(call);
      }
      const receipt = await pending.current();
      if (current()) onSuccess(receipt);
    } catch (error) {
      if (!current()) return;
      if (!pending.current || (error instanceof ApiError && error.status >= 400 && error.status < 500)) {
        pending.current = null;
        setState('declined');
        if (error instanceof ApiError && [401, 403, 409].includes(error.status)) onConflict?.();
      } else {
        setState('retry');
      }
    } finally {
      sending.current = false;
    }
  }
  return { submit, state, locked: state === 'busy' || state === 'retry' };
}

export function Send({ label, state, submit, valid }: {
  label: string; state: ReturnType<typeof useCommand>['state']; submit: () => void; valid: boolean;
}) {
  const { text } = useSupportText();
  const retry = state === 'retry';
  return <>
    {retry && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('The result is unknown. Retry this request to check it.', 'النتيجة غير معروفة. أعد إرسال الطلب نفسه للتحقق منها.')}
    </LocalizedText>}
    {state === 'declined' && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('Unable to submit. Check the details and your access.', 'تعذّر الإرسال. تحقّق من البيانات وصلاحية الوصول.')}
    </LocalizedText>}
    <Action primary label={retry ? text('Retry same request', 'إعادة إرسال الطلب نفسه') : label}
      busy={state === 'busy' || (!retry && !valid)} onPress={submit} />
  </>;
}

export const styles = StyleSheet.create({
  card: { backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#C9D3CC', borderRadius: 14, padding: 16, gap: 14 },
  group: { gap: 8 },
  title: { color: '#19352B', fontSize: 20, fontWeight: '700' },
  bold: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  note: { color: '#4B5D53', fontSize: 14, lineHeight: 20 },
  inset: { backgroundColor: '#E7F2EC', borderRadius: 10, padding: 14, gap: 6 },
  warning: { color: '#542E13', backgroundColor: '#FFF1D6', padding: 12, borderRadius: 8, fontSize: 15, lineHeight: 21 },
  item: { borderStartColor: '#B6CFC0', borderStartWidth: 3, paddingStart: 12, gap: 6 },
  input: { backgroundColor: '#FFFFFF', minHeight: 50, borderWidth: 1, borderColor: '#697F72', borderRadius: 9, padding: 12, color: '#19352B', fontSize: 16, textAlign: 'left' },
  multiline: { minHeight: 96, textAlignVertical: 'top' },
  option: { borderColor: '#83998B', borderWidth: 1, borderRadius: 9, flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, minHeight: 48 },
  optionLabel: { flex: 1 },
  selected: { backgroundColor: '#E7F2EC', borderColor: '#15543C' },
  mark: { width: 22, height: 22, borderRadius: 11, borderColor: '#4B6D5C', borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  square: { borderRadius: 5 },
  filled: { backgroundColor: '#15543C' },
  tick: { fontSize: 14, color: '#FFFFFF', fontWeight: '700' },
});
