import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';
import { DeviceEventEmitter } from 'react-native';
import { ApiError } from '@/api/errors';

const mockCurrent = jest.fn();
jest.mock('@/api/account', () => ({
  account: { current: (...a: unknown[]) => mockCurrent(...a) },
}));
const mockSession = {
  restore: jest.fn(),
  accessToken: jest.fn(),
  signIn: jest.fn(),
  signOut: jest.fn(),
  forget: jest.fn(),
};
jest.mock('@/api/session', () => ({
  get session() {
    return mockSession;
  },
}));
const mockClear = jest.fn();
jest.mock('@/lib/query-client', () => ({
  queryClientInstance: { clear: (...a: unknown[]) => mockClear(...a) },
}));

import { AuthProvider, useAuth } from '@/lib/AuthContext';
import { AUTH_EXPIRED_EVENT, ONBOARDING_REQUIRED_EVENT } from '@/api/client';

const alice = { id: 'u1', email: 'a@test', onboarded: true };
const bob = { id: 'u2', email: 'b@test', onboarded: true };

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <AuthProvider>{children}</AuthProvider>
);

async function started() {
  const rendered = renderHook(() => useAuth(), { wrapper });
  await waitFor(() =>
    expect(rendered.result.current.isLoadingAuth).toBe(false),
  );
  return rendered;
}

beforeEach(() => {
  mockCurrent.mockReset().mockResolvedValue(alice);
  mockSession.restore.mockReset().mockResolvedValue(undefined);
  mockSession.accessToken.mockReset().mockResolvedValue('access');
  mockSession.signIn.mockReset().mockResolvedValue(undefined);
  mockSession.signOut.mockReset().mockResolvedValue(undefined);
  mockSession.forget.mockReset().mockResolvedValue(undefined);
  mockClear.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

describe('AuthContext', () => {
  it('throws when used outside the provider', () => {
    expect(() => renderHook(() => useAuth())).toThrow(
      'useAuth must be used within an AuthProvider',
    );
  });

  it('restores the session, then loads the signed-in account', async () => {
    const { result } = await started();
    expect(mockSession.restore).toHaveBeenCalled();
    expect(result.current.user).toEqual(alice);
    expect(result.current.isAuthenticated).toBe(true);
    expect(result.current.needsFirstRun).toBe(false);
  });

  it('is signed out without asking the API when the device has no session', async () => {
    mockSession.accessToken.mockResolvedValue(null);
    const { result } = await started();
    expect(mockCurrent).not.toHaveBeenCalled();
    expect(result.current.isAuthenticated).toBe(false);
  });

  it('treats a 401 as signed out and clears the cache', async () => {
    mockCurrent.mockRejectedValue(new ApiError(401, 'Not authenticated'));
    const { result } = await started();
    expect(result.current.isAuthenticated).toBe(false);
    expect(result.current.authError).toBeNull();
    expect(mockClear).toHaveBeenCalled();
    // The tokens refused go from the Keychain, or they'd bring this back on every start.
    expect(mockSession.forget).toHaveBeenCalled();
  });

  it('reports other failures as an auth error, in plain words', async () => {
    mockCurrent.mockRejectedValueOnce(new Error('Network error'));
    const { result } = await started();
    expect(result.current.authError).toEqual({
      type: 'unknown',
      message:
        "We couldn't reach Superpower. Check your connection and try again.",
    });
    mockCurrent.mockRejectedValueOnce(
      new ApiError(403, { code: 'account_not_linked', msg: 'raw' }),
    );
    await act(() => result.current.checkAppState());
    expect(result.current.authError?.message).toMatch(
      /isn't set up for Superpower/,
    );
    expect(mockSession.forget).not.toHaveBeenCalled();
  });

  it('offline with an expired token: the retry screen, not the sign-in screen', async () => {
    mockSession.accessToken.mockRejectedValueOnce(new Error('Network error'));
    const { result } = await started();
    expect(mockCurrent).not.toHaveBeenCalled();
    expect(result.current.authError?.type).toBe('unknown');
    expect(mockSession.forget).not.toHaveBeenCalled();
  });

  it('clears the cache when a different account signs in, not when the same one re-checks', async () => {
    const { result } = await started();
    mockClear.mockClear();
    await act(() => result.current.checkAppState({ withLoading: false }));
    expect(mockClear).not.toHaveBeenCalled();
    mockCurrent.mockResolvedValueOnce(bob);
    await act(() => result.current.checkAppState());
    expect(mockClear).toHaveBeenCalled();
    expect(result.current.user).toEqual(bob);
  });

  it('signs in to the location, then reads the account', async () => {
    mockSession.accessToken.mockResolvedValue(null);
    const { result } = await started();
    mockSession.accessToken.mockResolvedValue('access');
    const credentials = { email: 'a@test', password: 'pw' };
    await act(() => result.current.signIn('in', credentials));
    expect(mockSession.signIn).toHaveBeenCalledWith('in', credentials);
    expect(result.current.user).toEqual(alice);
  });

  it('logout ends the session and signs out here', async () => {
    const { result } = await started();
    await act(() => result.current.logout());
    expect(mockSession.signOut).toHaveBeenCalled();
    expect(result.current.isAuthenticated).toBe(false);
    expect(mockClear).toHaveBeenCalled();
  });

  it('an ended session is forgotten here, with no sign-out (no browser)', async () => {
    const { result } = await started();
    act(() => {
      DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT);
    });
    await waitFor(() => expect(result.current.isAuthenticated).toBe(false));
    expect(mockSession.forget).toHaveBeenCalled();
    expect(mockSession.signOut).not.toHaveBeenCalled();
  });

  describe('the first-run step', () => {
    it('is due while the account is not onboarded', async () => {
      mockCurrent.mockResolvedValue({ ...alice, onboarded: false });
      const { result } = await started();
      expect(result.current.needsFirstRun).toBe(true);
    });

    it("is due when a fresh token still lacks the claim, and done after it's sent", async () => {
      const { result } = await started();
      act(() => {
        // A busy screen's requests come together: one read of the account.
        DeviceEventEmitter.emit(ONBOARDING_REQUIRED_EVENT);
        DeviceEventEmitter.emit(ONBOARDING_REQUIRED_EVENT);
      });
      await waitFor(() => expect(result.current.needsFirstRun).toBe(true));
      await waitFor(() => expect(mockCurrent).toHaveBeenCalledTimes(2));
      await act(() => result.current.finishFirstRun());
      expect(result.current.needsFirstRun).toBe(false);
    });
  });
});
