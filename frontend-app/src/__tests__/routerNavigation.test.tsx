import React from 'react';
import { Text } from 'react-native';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from '@testing-library/react-native';
import { NavigationRouteContext } from '@react-navigation/native';
import {
  Link,
  Navigate,
  navigate,
  navigationRef,
  resetTo,
  syncCurrentRoute,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from '@/lib/router';

const ROUTES = ['Home', 'GrowthAreas', 'PersonalityJourney', 'Login'];

let ready = true;
let canGoBack = true;
let currentRoute: { name: string; params?: object } | undefined;
const dispatch = jest.fn();
const goBack = jest.fn();

beforeEach(() => {
  ready = true;
  canGoBack = true;
  currentRoute = undefined;
  dispatch.mockReset();
  goBack.mockReset();
  jest.spyOn(navigationRef, 'isReady').mockImplementation(() => ready);
  jest.spyOn(navigationRef, 'canGoBack').mockImplementation(() => canGoBack);
  jest.spyOn(navigationRef, 'goBack').mockImplementation(goBack);
  jest.spyOn(navigationRef, 'dispatch').mockImplementation(dispatch);
  jest
    .spyOn(navigationRef, 'getRootState')
    .mockImplementation(() => ({ routeNames: ROUTES } as never));
  jest
    .spyOn(navigationRef, 'getCurrentRoute')
    .mockImplementation(() => currentRoute as never);
});

/** The last action sent to the navigator. */
const sent = () =>
  dispatch.mock.calls.at(-1)?.[0] as {
    type: string;
    payload?: Record<string, unknown>;
  };

describe('navigate', () => {
  it('pushes a page with its child, sub-path, search and state', () => {
    navigate('/PersonalityJourney/c1/DimensionCircles?x=1', {
      state: { from: 'a' },
    });
    expect(sent()).toEqual(
      expect.objectContaining({
        type: 'PUSH',
        payload: {
          name: 'PersonalityJourney',
          params: {
            childId: 'c1',
            sub: 'DimensionCircles',
            search: 'x=1',
            state: { from: 'a' },
          },
        },
      }),
    );
  });

  it('replaces, and replacing onto Home resets the stack', () => {
    navigate('/GrowthAreas/c1', { replace: true });
    expect(sent().type).toBe('REPLACE');
    navigate('/', { replace: true });
    expect(sent()).toEqual(
      expect.objectContaining({
        type: 'RESET',
        payload: expect.objectContaining({
          index: 0,
          routes: [{ name: 'Home', params: {} }],
        }),
      }),
    );
  });

  it('ignores a page not mounted for this auth state, or a navigator not ready', () => {
    navigate('/Register');
    ready = false;
    navigate('/Home');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('goes back for a negative number, when it can', () => {
    navigate(-1);
    expect(goBack).toHaveBeenCalledTimes(1);
    canGoBack = false;
    navigate(-1);
    navigate(1);
    expect(goBack).toHaveBeenCalledTimes(1);
  });

  it('useNavigate hands back the same navigate', () => {
    const { result } = renderHook(() => useNavigate());
    result.current('/Home');
    expect(sent().type).toBe('PUSH');
  });
});

describe('resetTo', () => {
  it('asks to be tried again while the navigator is not ready', () => {
    ready = false;
    expect(resetTo('/Home')).toBe(false);
  });

  it('resets onto a mounted page, and treats an unmounted one as handled', () => {
    expect(resetTo('/PersonalityJourney/c1')).toBe(true);
    expect(sent().type).toBe('RESET');
    dispatch.mockReset();
    expect(resetTo('/Register')).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe('the current route, outside a screen', () => {
  it('follows the navigator once it is ready', () => {
    const { result } = renderHook(() => useLocation());
    currentRoute = {
      name: 'GrowthAreas',
      params: { childId: 'c9', search: 'tab=2' },
    };
    act(() => syncCurrentRoute());
    expect(result.current).toEqual({
      pathname: '/GrowthAreas/c9',
      search: '?tab=2',
      state: null,
    });
  });

  it('ignores the sync before the navigator is ready, or with no route', () => {
    (navigationRef.getCurrentRoute as jest.Mock).mockClear();
    ready = false;
    syncCurrentRoute();
    ready = true;
    currentRoute = undefined;
    syncCurrentRoute();
    expect(navigationRef.getCurrentRoute).toHaveBeenCalledTimes(1);
  });

  it('a route without params reads as none', () => {
    const { result } = renderHook(() => useParams());
    currentRoute = { name: 'Login' };
    act(() => syncCurrentRoute());
    expect(result.current).toEqual({ childId: undefined, sub: undefined });
  });
});

describe('inside a screen', () => {
  const inScreen =
    (route: { key: string; name: string; params?: object }) =>
    ({ children }: { children: React.ReactNode }) =>
      (
        <NavigationRouteContext.Provider value={route as never}>
          {children}
        </NavigationRouteContext.Provider>
      );

  it("reads the screen's own route", () => {
    const wrapper = inScreen({
      key: 'k',
      name: 'PersonalityJourney',
      params: { childId: 'c1', sub: 'Grow', state: { a: 1 } },
    });
    const { result } = renderHook(
      () => ({ loc: useLocation(), params: useParams() }),
      {
        wrapper,
      },
    );
    expect(result.current.loc).toEqual({
      pathname: '/PersonalityJourney/c1/Grow',
      search: '',
      state: { a: 1 },
    });
    expect(result.current.params).toEqual({ childId: 'c1', sub: 'Grow' });
  });

  it('reads and sets the search params', () => {
    const wrapper = inScreen({
      key: 'k',
      name: 'Home',
      params: { search: 'a=1' },
    });
    const { result } = renderHook(() => useSearchParams(), { wrapper });
    const [sp, setSearch] = result.current;
    expect(sp.get('a')).toBe('1');
    expect(sp.has('b')).toBe(false);

    setSearch({ b: 'x y' });
    expect(sent()).toEqual(
      expect.objectContaining({
        type: 'SET_PARAMS',
        payload: { params: { search: 'b=x%20y' } },
      }),
    );
    sp.set('c', '3');
    setSearch(sp);
    expect(sent().payload).toEqual({ params: { search: 'a=1&c=3' } });
    setSearch({});
    expect(sent().payload).toEqual({ params: { search: undefined } });

    dispatch.mockReset();
    ready = false;
    setSearch({ z: '1' });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('a screen with no params reads as none', () => {
    const wrapper = inScreen({ key: 'k', name: 'Home' });
    const { result } = renderHook(() => useLocation(), { wrapper });
    expect(result.current.pathname).toBe('/Home');
  });
});

describe('Link and Navigate', () => {
  it('Link navigates on press, after its own onPress', () => {
    const onPress = jest.fn();
    render(
      <Link to="/Login" replace onPress={onPress}>
        <Text>Sign in</Text>
      </Link>,
    );
    fireEvent.press(screen.getByRole('link'));
    expect(onPress).toHaveBeenCalled();
    expect(sent().type).toBe('REPLACE');
  });

  it('Navigate navigates once on mount', () => {
    render(<Navigate to="/GrowthAreas/c1" />);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(sent().type).toBe('PUSH');
  });
});
