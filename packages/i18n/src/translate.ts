import { ar } from './ar';
import { en } from './en';

export type Locale = 'en' | 'ar';

type Catalog = Readonly<Record<string, string>>;
const catalogs: Record<Locale, Catalog> = { en, ar };

function lookup(catalog: Catalog, key: string): string | undefined {
  return Object.hasOwn(catalog, key) ? catalog[key] : undefined;
}

export function direction(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

/** Produces plain text for React and native text views. The rendering context handles escaping. */
export function createTranslator(locale: Locale, opts: { onMissing?: (locale: Locale, key: string) => void } = {}) {
  return (key: string, vars: Record<string, string | number> = {}): string => {
    let text = lookup(catalogs[locale], key);
    if (text === undefined) {
      opts.onMissing?.(locale, key);
      text = lookup(en, key);
    }
    if (text === undefined) return key;

    return text.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
      Object.hasOwn(vars, name) ? String(vars[name] ?? placeholder) : placeholder,
    );
  };
}
