// The session: who signs in where, and the access token every request carries
// (docs/cognito-auth-plan.md 4.3, 4.4). Two kinds, one per build:
//
// - **Managed login** (every release build): AWS Amplify Auth, configured at run time for the
//   location's pool from the settings built into the app (env.USER_POOLS, decision 13.1
//   item 3). `signInWithRedirect` opens managed login in the system browser
//   (ASWebAuthenticationSession on iOS, Custom Tabs on Android; never a web view, RFC 8252),
//   exchanges the code with PKCE and keeps the tokens in the Keychain / Keystore
//   (client.ts's secureStorage). Amplify refreshes them; sign-out revokes the refresh token
//   and opens managed login's logout.
// - **The dev-only password form** (`LOCAL_SIGNIN=1`: the Maestro test build and a local
//   build): the local stack has no managed login, so the app signs in with the local
//   sign-in's JSON API (backend/tools/local_signin.py, behind the gateway's `/auth/*`), or
//   the stand-in's (frontend-app/e2e-stand-in/), and keeps the pair in the Keychain too.
//
// The location signed in to is remembered (not secret, AsyncStorage), so the right pool is
// configured again when the app starts.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Amplify, type ResourcesConfig } from 'aws-amplify';
import {
  fetchAuthSession,
  signInWithRedirect,
  signOut as amplifySignOut,
} from 'aws-amplify/auth';
import { loadAmplifyWebBrowser } from '@aws-amplify/react-native';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { env, type PoolSettings } from '@/lib/env';
import { secureStorage } from './client';
import { ApiError } from './errors';

/** The app's own scheme: the mobile client's callback and sign-out URLs (infra-live-identity). */
export const REDIRECT_SIGN_IN = 'com.superpowerapp://auth/callback';
export const REDIRECT_SIGN_OUT = 'com.superpowerapp://auth/signout';
/** Where managed login's add-a-passkey page returns to: the mobile client's third URL. */
export const REDIRECT_PASSKEY = 'com.superpowerapp://auth/passkey';
const SCOPES = ['openid', 'email', 'aws.cognito.signin.user.admin'];

const LOCATION_KEY = 'superpower.session.location';
const ACCESS_KEY = 'superpower.local.access';
const REFRESH_KEY = 'superpower.local.refresh';

export interface Credentials {
  email: string;
  password: string;
}

export interface Session {
  /** Before anything else, once per app start: set up the location signed in to. */
  restore(): Promise<void>;
  /** Sign in to `location`. Managed login opens the browser; the password form sends `credentials`. */
  signIn(location: string, credentials?: Credentials): Promise<void>;
  /** The access token for the next request, or null when signed out. Throws when it can't
   *  tell (an expired token that couldn't be refreshed: offline). */
  accessToken(): Promise<string | null>;
  /** A new access token. Throws a 401 ApiError when the session is over. */
  refresh(): Promise<void>;
  /** End the session here and revoke it on the server, best effort. Never throws. */
  signOut(): Promise<void>;
  /** Forget a session the server already ended (a refused refresh): the tokens here only, with
   *  no request and, for managed login, no browser. Never throws. */
  forget(): Promise<void>;
}

const signedOut = (code: 'not_signed_in' | 'session_ended') =>
  new ApiError(401, { code, msg: 'Signed out' });

async function rememberedLocation(): Promise<string | null> {
  return AsyncStorage.getItem(LOCATION_KEY);
}

// ---------------------------------------------------------------------------
// Managed login, through Amplify
// ---------------------------------------------------------------------------

/** Amplify's sign-in cancelled by the person (the browser closed, Cancel tapped). */
export function isCancelled(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /cancel/i.test(err.name) || /cancel/i.test(err.message);
}

let configuredFor: string | null = null;

/** Point Amplify at `location`'s pool. Throws `unknown_location` for one this build lacks. */
export function configureAmplify(
  location: string,
  pools = env.USER_POOLS,
): PoolSettings {
  const pool = pools[location];
  if (!pool)
    throw new ApiError(422, {
      code: 'unknown_location',
      msg: 'No pool for that location',
    });
  if (configuredFor !== location) {
    const auth: NonNullable<ResourcesConfig['Auth']> = {
      Cognito: {
        userPoolId: pool.user_pool_id,
        userPoolClientId: pool.client_id,
        loginWith: {
          oauth: {
            domain: pool.domain,
            scopes: SCOPES,
            redirectSignIn: [REDIRECT_SIGN_IN],
            redirectSignOut: [REDIRECT_SIGN_OUT],
            responseType: 'code',
          },
        },
      },
    };
    Amplify.configure({ Auth: auth });
    // Amplify hands the pool to its token provider on the first configure only: told here
    // each time, or after a change of location the tokens would be stored under, and
    // refreshed against, the first pool's client.
    cognitoUserPoolsTokenProvider.setAuthConfig(auth);
    cognitoUserPoolsTokenProvider.setKeyValueStorage(secureStorage);
    configuredFor = location;
  }
  return pool;
}

export const cognitoSession: Session = {
  async restore() {
    const location = await rememberedLocation();
    if (location && env.USER_POOLS[location]) configureAmplify(location);
  },

  async signIn(location) {
    configureAmplify(location);
    await AsyncStorage.setItem(LOCATION_KEY, location);
    try {
      await signInWithRedirect();
    } catch (err) {
      // Signed in already (a session left from before): that's the session wanted.
      if (
        err instanceof Error &&
        err.name === 'UserAlreadyAuthenticatedException'
      )
        return;
      await AsyncStorage.removeItem(LOCATION_KEY);
      throw err;
    }
  },

  async accessToken() {
    if (configuredFor === null) return null;
    try {
      // No tokens here: undefined, signed out. An expired access token is refreshed first.
      const { tokens } = await fetchAuthSession();
      return tokens?.accessToken.toString() ?? null;
    } catch (err) {
      // A refresh token Cognito refused: the session is over, so the request goes without and
      // its 401 says so. Anything else (offline, Cognito unreachable) is thrown, as refresh()
      // does: the session stays, and the app shows its retry screen, not the sign-in screen.
      if (err instanceof Error && err.name === 'NotAuthorizedException')
        return null;
      throw err;
    }
  },

  async refresh() {
    if (configuredFor === null) throw signedOut('not_signed_in');
    let tokens;
    try {
      ({ tokens } = await fetchAuthSession({ forceRefresh: true }));
    } catch (err) {
      // A revoked or expired refresh token is the end of the session; anything else (offline,
      // Cognito unreachable) keeps it.
      if (err instanceof Error && err.name === 'NotAuthorizedException') {
        throw signedOut('session_ended');
      }
      throw err;
    }
    if (!tokens) throw signedOut('session_ended');
  },

  // Opens managed login's logout in the system browser (to end its own session too, so the
  // next sign-in asks again): for the person's own Sign out, never for an ended session. The
  // tokens here go even when that browser is cancelled or fails, so a sign-out always signs out.
  async signOut() {
    try {
      if (configuredFor !== null) await amplifySignOut();
    } catch (err) {
      console.warn('[session] Sign-out did not finish:', err);
    } finally {
      await cognitoSession.forget();
    }
  },

  async forget() {
    try {
      await cognitoUserPoolsTokenProvider.tokenOrchestrator.clearTokens();
    } catch (err) {
      console.warn('[session] Could not delete the tokens:', err);
    }
  },
};

// ---------------------------------------------------------------------------
// The dev-only password form (LOCAL_SIGNIN=1)
// ---------------------------------------------------------------------------

function authUrl(path: string): string {
  return `${env.API_URL.replace(/\/$/, '')}/auth/${path}`;
}

async function postJson(path: string, body: unknown): Promise<unknown> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let res: Response;
  try {
    res = await fetch(authUrl(path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    // Not an AbortError: callers read that as "the screen went away".
    if (controller.signal.aborted)
      throw new Error('The sign-in service timed out.');
    throw err;
  } finally {
    clearTimeout(timeout);
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    /* an empty body (204) */
  }
  if (!res.ok) {
    const detail =
      json !== null && typeof json === 'object'
        ? (json as { detail?: unknown }).detail
        : undefined;
    throw new ApiError(
      res.status,
      typeof detail === 'string' ||
        (detail !== null &&
          typeof detail === 'object' &&
          !Array.isArray(detail))
        ? (detail as string | Record<string, unknown>)
        : `${res.status}`,
    );
  }
  return json;
}

function field(json: unknown, name: string): string | null {
  if (json === null || typeof json !== 'object') return null;
  const value = (json as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : null;
}

export const passwordSession: Session = {
  async restore() {},

  async signIn(location, credentials) {
    if (!credentials)
      throw new ApiError(422, {
        code: 'invalid_body',
        msg: 'Give an email and a password',
      });
    const json = await postJson('signin', { location, ...credentials });
    const access = field(json, 'access_token');
    const refresh = field(json, 'refresh_token');
    if (!access || !refresh)
      throw new Error('The sign-in service sent no tokens.');
    await secureStorage.setItem(ACCESS_KEY, access);
    await secureStorage.setItem(REFRESH_KEY, refresh);
    await AsyncStorage.setItem(LOCATION_KEY, location);
  },

  accessToken: () => secureStorage.getItem(ACCESS_KEY),

  async refresh() {
    const [token, location] = await Promise.all([
      secureStorage.getItem(REFRESH_KEY),
      rememberedLocation(),
    ]);
    if (!token || !location) throw signedOut('not_signed_in');
    let json: unknown;
    try {
      json = await postJson('refresh', { location, refresh_token: token });
    } catch (err) {
      // Only a refused refresh spends the pair: a 5xx or a timeout keeps it for the next try.
      if (err instanceof ApiError && err.status === 401) await clearPair();
      throw err;
    }
    const access = field(json, 'access_token');
    if (!access) throw new Error('The sign-in service sent no access token.');
    await secureStorage.setItem(ACCESS_KEY, access);
  },

  async signOut() {
    await postJson('signout', {}).catch((err: unknown) => {
      console.warn('[session] Sign-out did not reach the server:', err);
    });
    await clearPair();
  },

  forget: clearPair,
};

async function clearPair(): Promise<void> {
  await Promise.all([
    secureStorage.removeItem(ACCESS_KEY),
    secureStorage.removeItem(REFRESH_KEY),
  ]).catch((err: unknown) => {
    console.warn('[session] Could not delete the tokens:', err);
  });
}

/**
 * Managed login's add-a-passkey page for `location`'s pool (phase 3), which returns to the app;
 * `null` with the dev-only password form (no managed login) or a location this build has no
 * pool for. The web app gets there through the edge's `GET /auth/passkey`.
 */
export function passkeyUrl(location: string): string | null {
  if (env.LOCAL_SIGNIN) return null;
  const pool = env.USER_POOLS[location];
  if (!pool) return null;
  const query = new URLSearchParams({
    client_id: pool.client_id,
    redirect_uri: REDIRECT_PASSKEY,
  });
  return `https://${pool.domain}/passkeys/add?${query.toString()}`;
}

/**
 * Opens the add-a-passkey page for `location` in the same browser session sign-in used
 * (Amplify's: ASWebAuthenticationSession on iOS, Custom Tabs on Android), so managed login
 * finds the session it made at sign-in. The default browser (`Linking.openURL`) may not hold
 * it (another browser than Safari or Chrome, or one signed in to someone else), and would then
 * ask for a sign-in again, or add the passkey to the wrong account. Resolves when the page
 * returns to the app (REDIRECT_PASSKEY) or is closed; `false` where the build has no page.
 */
export async function openPasskeyPage(location: string): Promise<boolean> {
  const url = passkeyUrl(location);
  if (!url) return false;
  await loadAmplifyWebBrowser().openAuthSessionAsync(url, [REDIRECT_PASSKEY]);
  return true;
}

/** This build's session. */
export const session: Session = env.LOCAL_SIGNIN
  ? passwordSession
  : cognitoSession;

let refreshPromise: Promise<void> | null = null;

/** One refresh at a time, shared by every caller: a 401 from several requests at once, or the
 *  first-run step's (the new access token carries `onboarded`). */
export function ensureRefreshed(): Promise<void> {
  refreshPromise ??= session.refresh().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}
