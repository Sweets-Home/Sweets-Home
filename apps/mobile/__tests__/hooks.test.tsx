import { act, renderHook } from '@testing-library/react-native';
import { AppState } from 'react-native';
import { useSandboxResource } from '../src/hooks';
import { deferred } from './helpers';

const initialState = AppState.currentState;

beforeEach(() => {
  jest.useFakeTimers();
  AppState.currentState = 'active';
});

afterEach(() => {
  AppState.currentState = initialState;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('publishes each response when a load takes longer than the polling interval', async () => {
  let version = 0;
  const load = jest.fn(() => {
    const data = ++version;
    return new Promise<number>((resolve) => setTimeout(() => resolve(data), 1100));
  });
  const { result } = await renderHook(() => useSandboxResource(load, 1000));

  await act(() => jest.advanceTimersByTimeAsync(1100));
  expect(result.current).toMatchObject({ data: 1, error: null });
  expect(load).toHaveBeenCalledTimes(1);

  await act(() => jest.advanceTimersByTimeAsync(2000));
  expect(result.current.data).toBe(2);
  expect(load).toHaveBeenCalledTimes(2);

  await act(() => jest.advanceTimersByTimeAsync(2000));
  expect(result.current.data).toBe(3);
  expect(load).toHaveBeenCalledTimes(3);
});

test('refreshes immediately on foreground entry and ignores the superseded response', async () => {
  const earlier = deferred<number>();
  const foreground = deferred<number>();
  const load = jest.fn(() => Promise.resolve(3))
    .mockReturnValueOnce(earlier.promise)
    .mockReturnValueOnce(foreground.promise);
  let changeAppState: (state: 'active' | 'background') => void = () => {};
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
    changeAppState = listener;
    return { remove: jest.fn() };
  });
  const { result } = await renderHook(() => useSandboxResource(load, 1000));

  await act(() => changeAppState('background'));
  await act(() => jest.advanceTimersByTimeAsync(1000));
  expect(load).toHaveBeenCalledTimes(1);

  await act(() => changeAppState('active'));
  expect(load).toHaveBeenCalledTimes(2);
  await act(() => earlier.resolve(1));
  expect(result.current.data).toBeNull();

  await act(() => jest.advanceTimersByTimeAsync(1000));
  expect(load).toHaveBeenCalledTimes(2);
  await act(() => foreground.resolve(2));
  expect(result.current.data).toBe(2);
});

test('removes polling and the app state listener when unmounted during a load', async () => {
  const pending = deferred<number>();
  const load = jest.fn(() => pending.promise);
  const remove = jest.fn();
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove });
  const view = await renderHook(() => useSandboxResource(load, 1000));

  await view.unmount();
  await act(() => pending.resolve(1));
  await act(() => jest.advanceTimersByTimeAsync(3000));

  expect(remove).toHaveBeenCalledTimes(1);
  expect(load).toHaveBeenCalledTimes(1);
});
