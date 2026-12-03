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

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'));

beforeEach(async () => {
  await jest.requireMock('@react-native-async-storage/async-storage').clear();
});
