jest.mock('expo-router', () => {
  const replace = jest.fn();
  const push = jest.fn();
  return {
    Stack: () => null,
    Redirect: () => null,
    useRouter: () => ({ replace, push }),
    __router: { replace, push },
  };
});

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
