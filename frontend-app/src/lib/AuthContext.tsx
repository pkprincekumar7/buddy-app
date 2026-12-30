import React, {
  createContext,
  useState,
  useContext,
  useEffect,
  useCallback,
  useRef,
  useMemo,
} from 'react';
import type { ReactNode } from 'react';
import { DeviceEventEmitter } from 'react-native';
import { AUTH_EXPIRED_EVENT, ONBOARDING_REQUIRED_EVENT } from '@/api/client';
import { ApiError } from '@/api/errors';
import { account, type CurrentUser } from '@/api/account';
import { session, type Credentials } from '@/api/session';
import { queryClientInstance } from '@/lib/query-client';
import { authErrorMessage } from '@/lib/apiError';
import { forgetExports } from '@/lib/exportFile';

// Who is signed in, from `GET /api/v1/users/me` (docs/cognito-auth-plan.md 4.3), as on the web
// (frontend/src/lib/AuthContext.tsx): the session (api/session.ts) holds the tokens, and a 401
// from /me (after the one refresh serviceFetch makes) means signed out. An account whose
// first-run step isn't done sees only that step (`needsFirstRun`).
//
// Navigation differs on purpose: the root navigator renders a different screen set for each
// state (src/navigation/index.tsx), so flipping `isAuthenticated` or `needsFirstRun` IS the
// redirect.

interface AuthErrorValue {
  type: 'unknown';
  message: string;
}

interface AuthContextValue {
  user: CurrentUser | null;
  isAuthenticated: boolean;
  isLoadingAuth: boolean;
  authError: AuthErrorValue | null;
  /** The first-run step is due: `onboarded` is false, or the services keep refusing the
   *  token's missing `onboarded` claim after a refresh (the step's save then sets it again). */
  needsFirstRun: boolean;
  /** The first-run step was saved and the tokens refreshed: read the account again. */
  finishFirstRun: () => Promise<void>;
  /** Sign in to `location` (managed login, or the dev-only form's `credentials`), then read
   *  the account. Throws what the sign-in threw. */
  signIn: (location: string, credentials?: Credentials) => Promise<void>;
  /** End the session (managed login's logout opens briefly), then show the sign-in screen. */
  logout: () => Promise<void>;
  checkAppState: (options?: { withLoading?: boolean }) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [isLoadingAuth, setIsLoadingAuth] = useState(true);
  const [authError, setAuthError] = useState<AuthErrorValue | null>(null);
  // The account the query cache was filled for: keys like ['children'] aren't per-user,
  // so the cache is cleared whenever that account changes or signs out.
  const cachedUserIdRef = useRef<string | null>(null);
  // A fresh token without the `onboarded` claim, though the account may say onboarded (the
  // step's save set the record but not the claim): the step, safe to repeat, sets it again.
  const [claimMissing, setClaimMissing] = useState(false);
  const claimBusyRef = useRef(false);

  const signedOut = useCallback(() => {
    cachedUserIdRef.current = null;
    // The account's copy, if one is still in the cache, goes with the session.
    forgetExports();
    queryClientInstance.clear();
    setUser(null);
    setAuthError(null);
    setClaimMissing(false);
  }, []);

  const checkAppState = useCallback(
    async (options: { withLoading?: boolean } = {}) => {
      const withLoading = options.withLoading !== false;
      setAuthError(null);
      if (withLoading) setIsLoadingAuth(true);
      try {
        await session.restore();
        // No session on this device: signed out, without asking the API.
        if ((await session.accessToken()) === null) {
          signedOut();
          return;
        }
        const currentUser = await account.current();
        if (
          cachedUserIdRef.current !== null &&
          cachedUserIdRef.current !== currentUser.id
        ) {
          queryClientInstance.clear();
        }
        cachedUserIdRef.current = currentUser.id;
        setUser(currentUser);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          // Refused after the one refresh (an account being deleted, say): the tokens kept
          // here are no use, and left in the Keychain they'd bring this back on every start.
          await session.forget();
          signedOut();
        } else {
          console.error('Auth check failed:', error);
          setUser(null);
          setAuthError({ type: 'unknown', message: authErrorMessage(error) });
        }
      } finally {
        if (withLoading) setIsLoadingAuth(false);
      }
    },
    [signedOut],
  );

  useEffect(() => {
    void checkAppState();
  }, [checkAppState]);

  useEffect(() => {
    // The refresh was refused: the session ended (signed out elsewhere, or deleted). Forgotten
    // here only: a sign-out would open managed login's logout in the browser, unasked.
    const onExpired = () => {
      void session.forget();
      signedOut();
    };
    // A service refused a freshly refreshed token as not onboarded (serviceFetch): a consent
    // withdrawn, or the claim never set. The first-run step shows either way, with the
    // account read again (the requests of a busy screen are coalesced into one read).
    const onOnboardingRequired = () => {
      setClaimMissing(true);
      if (claimBusyRef.current) return;
      claimBusyRef.current = true;
      void checkAppState({ withLoading: false }).finally(() => {
        claimBusyRef.current = false;
      });
    };
    const subs = [
      DeviceEventEmitter.addListener(AUTH_EXPIRED_EVENT, onExpired),
      DeviceEventEmitter.addListener(
        ONBOARDING_REQUIRED_EVENT,
        onOnboardingRequired,
      ),
    ];
    return () => subs.forEach(sub => sub.remove());
  }, [checkAppState, signedOut]);

  const signIn = useCallback(
    async (location: string, credentials?: Credentials) => {
      await session.signIn(location, credentials);
      await checkAppState({ withLoading: false });
    },
    [checkAppState],
  );

  const logout = useCallback(async () => {
    // The session ends on the server best effort; the local sign-out happens either way.
    await session.signOut();
    signedOut();
  }, [signedOut]);

  const finishFirstRun = useCallback(async () => {
    setClaimMissing(false);
    await checkAppState({ withLoading: false });
  }, [checkAppState]);

  const isAuthenticated = user !== null;
  const needsFirstRun = user !== null && (!user.onboarded || claimMissing);

  const contextValue = useMemo(
    () => ({
      user,
      isAuthenticated,
      isLoadingAuth,
      authError,
      needsFirstRun,
      finishFirstRun,
      signIn,
      logout,
      checkAppState,
    }),
    [
      user,
      isAuthenticated,
      isLoadingAuth,
      authError,
      needsFirstRun,
      finishFirstRun,
      signIn,
      logout,
      checkAppState,
    ],
  );

  return (
    <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextValue => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
