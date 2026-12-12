import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { DeviceEventEmitter } from 'react-native';
import { GoogleSignin } from '@react-native-google-signin/google-signin';
import { ApiError } from '@/api/errors';

const mockCurrent = jest.fn();
const mockLogout = jest.fn();
jest.mock('@/api/account', () => ({
  account: {
    current: (...a: unknown[]) => mockCurrent(...a),
    logout: (...a: unknown[]) => mockLogout(...a),
  },
}));
const mockSilentRefresh = jest.fn();
jest.mock('@/api/client', () => {
  const actual = jest.requireActual<object>('@/api/client');
  return {
    ...actual,
    api: {
      auth: { silentRefresh: (...a: unknown[]) => mockSilentRefresh(...a) },
    },
  };
});
const mockToastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));
const mockClear = jest.fn();
jest.mock('@/lib/query-client', () => ({
  queryClientInstance: { clear: (...a: unknown[]) => mockClear(...a) },
}));

import { AuthProvider, useAuth } from '@/lib/AuthContext';
import { AUTH_EXPIRED_EVENT } from '@/api/client';

const alice = { id: 'u1', email: 'a@test' };
const bob = { id: 'u2', email: 'b@test' };

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <AuthProvider>{children}</AuthProvider>
);

async function signedIn() {
  const rendered = renderHook(() => useAuth(), { wrapper });
  await waitFor(() =>
    expect(rendered.result.current.isLoadingAuth).toBe(false),
  );
  return rendered;
}

const REFRESH_AT = 29 * 60 * 1000;

beforeEach(() => {
  mockCurrent.mockReset().mockResolvedValue(alice);
  mockLogout.mockReset().mockResolvedValue(undefined);
  mockSilentRefresh.mockReset().mockResolvedValue(undefined);
  mockToastError.mockReset();
  mockClear.mockReset();
  (GoogleSignin.signOut as jest.Mock).mockClear();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.useRealTimers();
});

describe('AuthContext', () => {
  it('throws when used outside the provider', () => {
    expect(() => renderHook(() => useAuth())).toThrow(
      'useAuth must be used within an AuthProvider',
    );
  });

  it('loads the signed-in user on mount', async () => {
    const { result } = await signedIn();
    expect(result.current.user).toEqual(alice);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.authError).toBeNull();
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('treats a 401 as signed out, ends the server session and clears the cache', async () => {
    mockCurrent.mockRejectedValue(new ApiError(401, 'Not authenticated'));
    const { result } = await signedIn();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeNull();
    expect(result.current.authError).toBeNull();
    expect(mockLogout).toHaveBeenCalled();
    expect(mockClear).toHaveBeenCalled();
  });

  it('reports other failures as an auth error without signing out on the server', async () => {
    mockCurrent.mockRejectedValue(new Error('Network down'));
    const { result } = await signedIn();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.authError).toEqual({
      type: 'unknown',
      message: 'Network down',
    });
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('falls back to a generic message when the error has none', async () => {
    mockCurrent.mockRejectedValue(null);
    const { result } = await signedIn();
    expect(result.current.authError?.message).toBe(
      'Service temporarily unavailable. Please try again later.',
    );
  });

  it('clears the cache when a different account signs in, not when the same one re-checks', async () => {
    const { result } = await signedIn();
    await act(async () => {
      await result.current.checkAppState();
    });
    expect(mockClear).not.toHaveBeenCalled();

    mockCurrent.mockResolvedValue(bob);
    await act(async () => {
      await result.current.checkAppState();
    });
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(result.current.user).toEqual(bob);
  });

  it('re-checks without the loading flag when asked', async () => {
    const { result } = await signedIn();
    let release: (u: unknown) => void = () => {};
    mockCurrent.mockReturnValue(new Promise(r => (release = r)));
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.checkAppState({ withLoading: false });
    });
    expect(result.current.isLoadingAuth).toBe(false);
    await act(async () => {
      release(alice);
      await pending;
    });
    expect(result.current.isAuthenticated).toBe(true);
  });

  it('logout ends both sessions and signs out locally, even if Google sign-out fails', async () => {
    (GoogleSignin.signOut as jest.Mock).mockRejectedValueOnce(new Error('no'));
    const { result } = await signedIn();
    await act(async () => {
      await result.current.logout();
    });
    expect(mockLogout).toHaveBeenCalled();
    expect(GoogleSignin.signOut).toHaveBeenCalled();
    expect(mockClear).toHaveBeenCalled();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.user).toBeNull();
  });

  describe('auth-expired event', () => {
    it('signs out silently on a routine expiry', async () => {
      const { result } = await signedIn();
      act(() => {
        DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT, undefined);
      });
      expect(result.current.isAuthenticated).toBe(false);
      expect(mockLogout).toHaveBeenCalled();
      expect(mockToastError).not.toHaveBeenCalled();
    });

    it("doesn't toast the plain 'Session expired' message", async () => {
      await signedIn();
      act(() => {
        DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT, {
          message: 'Session expired',
        });
      });
      expect(mockToastError).not.toHaveBeenCalled();
    });

    it('toasts a specific reason such as a locked account', async () => {
      const { result } = await signedIn();
      act(() => {
        DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT, {
          message: 'Account locked',
        });
      });
      expect(mockToastError).toHaveBeenCalledWith('Account locked');
      expect(result.current.isAuthenticated).toBe(false);
    });

    it('ignores a message that is not a string', async () => {
      await signedIn();
      act(() => {
        DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT, { message: 42 });
      });
      expect(mockToastError).not.toHaveBeenCalled();
    });
  });

  describe('silent refresh', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    it('refreshes a minute before the access token expires, and again after that', async () => {
      await signedIn();
      expect(mockSilentRefresh).not.toHaveBeenCalled();
      await act(async () => {
        jest.advanceTimersByTime(REFRESH_AT);
      });
      expect(mockSilentRefresh).toHaveBeenCalledTimes(1);
      await act(async () => {
        jest.advanceTimersByTime(REFRESH_AT);
      });
      expect(mockSilentRefresh).toHaveBeenCalledTimes(2);
    });

    it('retries after 30 seconds when the refresh fails for another reason', async () => {
      await signedIn();
      mockSilentRefresh.mockRejectedValueOnce(new Error('offline'));
      await act(async () => {
        jest.advanceTimersByTime(REFRESH_AT);
      });
      expect(mockSilentRefresh).toHaveBeenCalledTimes(1);
      // The retry re-schedules the full wait, which then refreshes.
      await act(async () => {
        jest.advanceTimersByTime(30_000 + REFRESH_AT);
      });
      expect(mockSilentRefresh).toHaveBeenCalledTimes(2);
    });

    it.each([401, 403])(
      'signs out when the refresh is refused with %i',
      async status => {
        const { result } = await signedIn();
        mockSilentRefresh.mockRejectedValueOnce(
          new ApiError(status, 'Refused'),
        );
        await act(async () => {
          jest.advanceTimersByTime(REFRESH_AT);
        });
        expect(result.current.isAuthenticated).toBe(false);
        expect(mockLogout).toHaveBeenCalled();
      },
    );

    it('stops refreshing after sign-out', async () => {
      const { result } = await signedIn();
      await act(async () => {
        await result.current.logout();
      });
      await act(async () => {
        jest.advanceTimersByTime(REFRESH_AT * 2);
      });
      expect(mockSilentRefresh).not.toHaveBeenCalled();
    });
  });
});
