import { screen } from '@testing-library/react-native';
import { fakeClient, renderWithProviders } from '../../__tests__/helpers';
import { AllergenList } from '../components/AllergenList';

describe.each(['en', 'ar'] as const)('ingredient section in %s', locale => {
  const heading = locale === 'en' ? 'Ingredients' : 'المكوّنات';

  it('omits empty checkout ingredients while retaining both warning groups', async () => {
    await renderWithProviders(
      <AllergenList ingredients={[]} declared={['milk']} crossContact={['sesame']} />,
      { locale, client: fakeClient() },
    );
    expect(screen.queryByText(heading)).toBeNull();
    expect(screen.getByTestId('allergens-declared')).toHaveTextContent('milk');
    expect(screen.getByTestId('allergens-cross')).toHaveTextContent('sesame');
  });

  it('keeps populated details and the no-declaration warning', async () => {
    await renderWithProviders(
      <AllergenList ingredients={['cocoa', 'sugar']} declared={[]} crossContact={[]} />,
      { locale, client: fakeClient() },
    );
    expect(screen.getByText(heading)).toBeTruthy();
    expect(screen.getByText('cocoa, sugar')).toBeTruthy();
    expect(screen.getByText(locale === 'en' ? /maker declared no allergens/ : /اسأل الصانع/)).toBeTruthy();
  });
});
