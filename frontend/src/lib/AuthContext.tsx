import {
  createContext,
  useState,
  useContext,
  useEffect,
  useCallback,
  useRef,
  useMemo,
} from 'react';
import type { ReactNode } from 'react';
import { useNavigate, useLocation } from 'react-router';
import { account, type CurrentUser } from '@/api/account';
import { ApiError } from '@/api/errors';
import { queryClientInstance } from '@/lib/query-client';
import { createPageUrl } from '@/utils';
import { pagesConfig } from '@/pages.config';
import { afterSignIn, isPublicAuthPath, SIGN_IN_PATH } from '@/lib/authPaths';
import { submitSignOut, takeReturnPath } from '@/lib/signIn';

// Who is signed in, from `GET /api/v1/users/me` (docs/cognito-auth-plan.md 4.3): the page holds
// no token, so a 401 there (after the one refresh serviceFetch makes) means signed out. An
// account whose first-run step isn't done sees only that step (App.tsx, `needsFirstRun`).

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
  /** Sign out on the edge: the page leaves for managed login's logout and comes back. */
  logout: () => void;
  checkAppState: (options?: { withLoading?: boolean }) => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const navigate = useNavigate();
  const location = useLocation();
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
        const currentUser = await account.current();
        if (cachedUserIdRef.current !== null && cachedUserIdRef.current !== currentUser.id) {
          queryClientInstance.clear();
        }
        cachedUserIdRef.current = currentUser.id;
        setUser(currentUser);
      } catch (error) {
        if (error instanceof ApiError && error.status === 401) {
          signedOut();
        } else {
          console.error('Auth check failed:', error);
          setUser(null);
          const msg =
            error instanceof Error && error.message
              ? error.message
              : 'Service temporarily unavailable. Please try again later.';
          setAuthError({ type: 'unknown', message: msg });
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
    if (typeof window === 'undefined') return undefined;
    // The refresh was refused: the session ended (signed out elsewhere, or deleted).
    const onExpired = () => {
      signedOut();
      // On the sign-in screen already: stay. Elsewhere, sign in and come back here.
      // The query string goes along: the edge reports a failed sign-in as `/?auth_error=…`.
      const here = window.location.pathname;
      if (!isPublicAuthPath(here)) {
        void navigate(
          { pathname: SIGN_IN_PATH, search: window.location.search },
          { replace: true, state: { from: here } },
        );
      }
    };
    // A service refused a freshly refreshed token as not onboarded (serviceFetch): a consent
    // withdrawn, or the claim never set. The first-run step shows either way, with the
    // account read again (the requests of a busy page are coalesced into one read).
    const onOnboardingRequired = () => {
      setClaimMissing(true);
      if (claimBusyRef.current) return;
      claimBusyRef.current = true;
      void checkAppState({ withLoading: false }).finally(() => {
        claimBusyRef.current = false;
      });
    };
    window.addEventListener('superpower:auth-expired', onExpired);
    window.addEventListener('superpower:onboarding-required', onOnboardingRequired);
    return () => {
      window.removeEventListener('superpower:auth-expired', onExpired);
      window.removeEventListener('superpower:onboarding-required', onOnboardingRequired);
    };
  }, [navigate, signedOut, checkAppState]);

  // Nothing is cleared here: the page leaves at once, and the app starts afresh when it's back
  // (clearing first would re-render the sign-in screen before the form is sent).
  const logout = useCallback(() => {
    submitSignOut();
  }, []);

  const finishFirstRun = useCallback(async () => {
    setClaimMissing(false);
    await checkAppState({ withLoading: false });
  }, [checkAppState]);

  const isAuthenticated = user !== null;
  const needsFirstRun = user !== null && (!user.onboarded || claimMissing);
  const mainPath = createPageUrl(pagesConfig.mainPage ?? 'Home');

  // Back from managed login (the edge returns to `/`): open the page sign-in was started from.
  const returnChecked = useRef(false);
  useEffect(() => {
    if (isLoadingAuth || !isAuthenticated || returnChecked.current) return;
    returnChecked.current = true;
    const back = takeReturnPath();
    if (back && location.pathname === '/') {
      void navigate(afterSignIn({ from: back }, mainPath), { replace: true });
    }
  }, [isLoadingAuth, isAuthenticated, location.pathname, navigate, mainPath]);

  useEffect(() => {
    if (isLoadingAuth || !isAuthenticated || !isPublicAuthPath(location.pathname)) return;
    // Signed in on the sign-in screen: back to the page that sent the person there, or Home.
    void navigate(afterSignIn(location.state, mainPath), { replace: true });
  }, [isLoadingAuth, isAuthenticated, location.pathname, location.state, navigate, mainPath]);

  const contextValue = useMemo(
    () => ({
      user,
      isAuthenticated,
      isLoadingAuth,
      authError,
      needsFirstRun,
      finishFirstRun,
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
      logout,
      checkAppState,
    ],
  );

  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
};

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = (): AuthContextValue => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
