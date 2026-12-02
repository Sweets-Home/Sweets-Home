import { render, screen } from '@testing-library/react-native';
import { LocaleProvider, LocalizedText } from '../src/locale';

// React Native mirrors textAlign 'left' and 'right' inside an RTL layout
// (I18nManager.doLeftAndRightSwapInRTL, on by default). LocaleProvider makes
// the layout RTL for Arabic, so start alignment must be written as 'left'.
// Writing 'right' renders Arabic text on the left (device defect D-M1-01).

test('aligns Arabic text to the start of the RTL layout', async () => {
  await render(<LocaleProvider initial="ar"><LocalizedText>صانع تجريبي</LocalizedText></LocaleProvider>);
  expect(screen.getByText('صانع تجريبي')).toHaveStyle({ writingDirection: 'rtl', textAlign: 'left' });
});

test('aligns English text to the start of the LTR layout', async () => {
  await render(<LocaleProvider initial="en"><LocalizedText>Buyer One</LocalizedText></LocaleProvider>);
  expect(screen.getByText('Buyer One')).toHaveStyle({ writingDirection: 'ltr', textAlign: 'left' });
});
