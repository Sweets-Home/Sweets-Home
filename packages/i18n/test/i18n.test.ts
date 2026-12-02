import { describe, expect, it, vi } from 'vitest';
import {
  ar, AR_REVIEW_STATUS, createTranslator, direction, en, formatInstant, formatMoney,
  isolate, localDateOf, type Locale, normalizeDigits,
} from '../src';

describe('catalogs', () => {
  it('has a nonempty Arabic entry for every English key and no extras', () => {
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(ar[key].trim(), key).not.toBe('');
      expect(en[key].trim(), key).not.toBe('');
    }
  });

  it('keeps every placeholder, including repetitions, in both languages', () => {
    const placeholders = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      expect(placeholders(ar[key]), key).toEqual(placeholders(en[key]));
    }
  });

  it('includes the amended checkout consent, conflict and recovery messages', () => {
    expect(en).toMatchObject({
      'checkout.review': 'Review',
      'checkout.place_request': 'Place request',
      'checkout.send_again': 'Send again',
      'errors.intent_body_changed': 'This request was already sent from another tab or device.',
      'result.claimed_by_other_device': 'This request was already sent from your other device.',
      'result.needs_attention': "We couldn't finish placing this request. Nothing was charged; our team is checking.",
    });
    expect(en['errors.purchase_in_progress']).toBeTruthy();
    expect(en['orders.maker_needs_attention']).toBeTruthy();
    expect(en['errors.offer_changed']).toBe('The offer changed. Review the new details.');
  });

  it('marks Arabic as draft pending bilingual review', () => {
    expect(AR_REVIEW_STATUS).toBe('draft_pending_bilingual_review');
  });

  it('identifies the recipient of a queued refund and the maker’s handoff action in both locales', () => {
    expect(en['maker_cancel.confirm']).toBe('Cancel and start the customer refund');
    expect(ar['maker_cancel.confirm']).toBe('ألغِ الطلب وابدأ ردّ المبلغ للعميل');
    expect(en['handoff.submit']).toBe('Complete pickup');
    expect(ar['handoff.submit']).toBe('إتمام التسليم بالرمز');
    expect(en['ops.checkout_admitted']).toBe('The request is awaiting maker acceptance.');
    expect(ar['ops.checkout_admitted']).toBe('الطلب الآن بانتظار قبول الصانع.');
  });

  it('describes the declaration when possible cross-contact or a listed allergen changes', () => {
    const values = { item: 'Brownies', list: 'peanut' };
    const enText = createTranslator('en');
    const arText = createTranslator('ar');
    expect(enText('change.cross_contact_added', values)).toBe('The maker’s declaration for Brownies now lists possible cross-contact with: peanut.');
    expect(arText('change.cross_contact_added', values)).toBe('يذكر تصريح الصانع لمنتج Brownies الآن احتمال التلامس مع: peanut.');
    expect(enText('change.allergens_removed', values)).toBe('The maker’s allergen declaration for Brownies no longer lists: peanut.');
    expect(arText('change.allergens_removed', values)).toBe('لم يعد تصريح الصانع بمسبّبات الحساسية لمنتج Brownies يذكر: peanut.');
  });
});

describe('translate', () => {
  it('substitutes variables and reports a key missing in both languages', () => {
    const onMissing = vi.fn();
    const t = createTranslator('ar', { onMissing });
    expect(createTranslator('en')('listing.available', { count: 3 })).toBe('3 available');
    expect(t('listing.available', { count: 3 })).toBe('متوفر 3');
    expect(t('does.not.exist')).toBe('does.not.exist');
    expect(onMissing).toHaveBeenCalledExactlyOnceWith('ar', 'does.not.exist');
  });

  it('reports a missing Arabic entry and interpolates its English fallback', () => {
    const onMissing = vi.fn();
    const key = 'listing.available';
    const original = ar[key];
    Reflect.deleteProperty(ar, key);
    try {
      expect(createTranslator('ar', { onMissing })(key, { count: 0 })).toBe('0 available');
      expect(onMissing).toHaveBeenCalledExactlyOnceWith('ar', key);
    } finally {
      ar[key] = original;
    }
  });

  it('treats prototype names as missing keys and returns unknown keys literally', () => {
    const onMissing = vi.fn();
    const t = createTranslator('en', { onMissing });
    expect(t('constructor')).toBe('constructor');
    expect(t('__proto__')).toBe('__proto__');
    expect(t('unknown.{name}', { name: 'other' })).toBe('unknown.{name}');
    expect(onMissing.mock.calls).toEqual([
      ['en', 'constructor'], ['en', '__proto__'], ['en', 'unknown.{name}'],
    ]);
  });

  it('inserts values as literal text without processing markup, braces or replacement tokens', () => {
    const t = createTranslator('en');
    const maker = '<b>& "$&" {what}</b>';
    expect(t('basket.terms_changed', { maker, what: 'pickup' }))
      .toBe('Details for <b>& "$&" {what}</b> changed: pickup. Review them before you accept.');
    const inherited = Object.create({ count: 7 }) as Record<string, number>;
    expect(t('listing.available', inherited)).toBe('{count} available');
    expect(t('listing.available', { count: '' })).toBe(' available');
  });

  it('maps locale to direction', () => {
    expect(direction('en')).toBe('ltr');
    expect(direction('ar')).toBe('rtl');
  });
});

describe('money formatting', () => {
  it('formats integer minor units with the given currency and exponent', () => {
    expect(formatMoney('en', 2120, 'USD', 2)).toBe('$21.20');
    expect(formatMoney('en', 5, 'JPY', 0)).toBe('¥5');
    expect(formatMoney('en', 7, 'KWD', 3)).toBe('KWD\u00a00.007');
    expect(formatMoney('en', 7, 'USD', 3)).toBe('$0.007');
    expect(formatMoney('en', -1, 'USD', 2)).toBe('-$0.01');
    expect(formatMoney('en', 0, 'USD', 2)).toBe('$0.00');
  });

  it('preserves exact cents across the signed safe-integer range', () => {
    expect(formatMoney('en', Number.MAX_SAFE_INTEGER, 'USD', 2)).toBe('$90,071,992,547,409.91');
    expect(formatMoney('en', Number.MIN_SAFE_INTEGER, 'USD', 2)).toBe('-$90,071,992,547,409.91');
  });

  it('keeps localized currency affixes and digits including leading fraction zeros', () => {
    const english = formatMoney('en', 2120, 'USD', 2);
    const arabic = formatMoney('ar', 2120, 'USD', 2);
    expect(arabic).not.toBe(english);
    const localFormat = new Intl.NumberFormat(['ar', 'en'], {
      style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
    });
    expect(arabic).toBe(localFormat.format(21.20));
    expect(formatMoney('ar', -1, 'USD', 2)).toBe(localFormat.format(-0.01));
  });

  it('preserves currency and exact minor units if Intl falls back from the requested locale', () => {
    const unavailable = 'zxx' as Locale;
    expect(Intl.NumberFormat.supportedLocalesOf([unavailable])).toEqual([]);
    expect(formatMoney(unavailable, Number.MAX_SAFE_INTEGER, 'EUR', 2))
      .toBe('€90,071,992,547,409.91');
  });

  it.each([1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects invalid minor units (%s)', (minor) => {
    expect(() => formatMoney('en', minor, 'USD', 2)).toThrow(RangeError);
  });

  it.each([-1, 1.5, NaN, Infinity, 101])('rejects invalid currency exponents (%s)', (exponent) => {
    expect(() => formatMoney('en', 5, 'USD', exponent)).toThrow(RangeError);
  });

  it('rejects malformed currency codes', () => {
    expect(() => formatMoney('en', 5, 'dollars', 2)).toThrow(RangeError);
  });
});

describe('market date and time', () => {
  const timeZone = 'America/New_York';
  const time = (iso: string, zone = timeZone) => formatInstant('en', iso, zone).replace(/\u202f/g, ' ');

  it('shows an absolute time in the supplied timezone, including an offset input', () => {
    expect(time('2026-12-07T15:05:00.000Z')).toBe('10:05 AM');
    expect(time('2026-12-07T10:05:00-05:00', 'UTC')).toBe('3:05 PM');
  });

  it('formats both sides of spring and fall DST transitions', () => {
    expect(time('2026-03-08T06:59:00Z')).toBe('1:59 AM');
    expect(time('2026-03-08T07:00:00Z')).toBe('3:00 AM');
    expect(time('2026-11-01T05:30:00Z')).toBe('1:30 AM');
    expect(time('2026-11-01T06:30:00Z')).toBe('1:30 AM');
  });

  it('finds the market calendar date across midnight and changing UTC offsets', () => {
    expect(localDateOf(new Date('2026-12-08T04:59:00Z'), timeZone)).toBe('2026-12-07');
    expect(localDateOf(new Date('2026-12-08T05:00:00Z'), timeZone)).toBe('2026-12-08');
    expect(localDateOf(new Date('2026-03-09T03:59:59Z'), timeZone)).toBe('2026-03-08');
    expect(localDateOf(new Date('2026-03-09T04:00:00Z'), timeZone)).toBe('2026-03-09');
    expect(localDateOf(new Date('2026-11-02T04:59:59Z'), timeZone)).toBe('2026-11-01');
    expect(localDateOf(new Date('2026-11-02T05:00:00Z'), timeZone)).toBe('2026-11-02');
    expect(localDateOf(new Date('0000-01-01T00:00:00Z'), 'UTC')).toBe('0000-01-01');
  });

  it('rejects invalid dates and timestamps with no explicit offset', () => {
    expect(() => time('not a date')).toThrow(RangeError);
    expect(() => time('2026-02-30T15:05:00Z')).toThrow(RangeError);
    expect(() => time('2026-12-07T15:05:00')).toThrow(RangeError);
    expect(() => time('2026-12-07')).toThrow(RangeError);
    expect(() => localDateOf(new Date(NaN), timeZone)).toThrow(RangeError);
  });

  it('rejects missing and invalid market zones', () => {
    for (const zone of ['Not/AZone', '', undefined] as string[]) {
      expect(() => formatInstant('en', '2026-12-07T15:05:00.000Z', zone)).toThrow(RangeError);
      expect(() => localDateOf(new Date('2026-12-07T15:05:00.000Z'), zone)).toThrow(RangeError);
    }
  });
});

describe('bidirectional text', () => {
  it('wraps codes, references and prices between FSI and PDI even within Arabic text', () => {
    expect(isolate('048291')).toBe('\u2068048291\u2069');
    expect(isolate('REF-123')).toBe('\u2068REF-123\u2069');
    const price = createTranslator('ar')('charge.charged', { amount: isolate('$21.20') });
    expect(price).toBe('تم خصم \u2068$21.20\u2069');
  });

  it('normalizes only Arabic-Indic and Eastern Arabic-Indic digits and preserves leading zeros', () => {
    expect(normalizeDigits('٠٤٨٢٩١')).toBe('048291');
    expect(normalizeDigits('۰۴۸۲۹۱')).toBe('048291');
    expect(normalizeDigits('482913')).toBe('482913');
    expect(normalizeDigits('REF-٠١۲ 3،٤')).toBe('REF-012 3،4');
  });
});
