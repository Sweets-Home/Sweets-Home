jest.mock('expo-router', () => {
  const replace = jest.fn();
  return {
    Stack: () => null,
    Redirect: () => null,
    useRouter: () => ({ replace }),
    __router: { replace },
  };
});

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
