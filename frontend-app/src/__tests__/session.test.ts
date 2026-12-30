import AsyncStorage from '@react-native-async-storage/async-storage';
import { Amplify } from 'aws-amplify';
import {
  fetchAuthSession,
  signInWithRedirect,
  signOut,
} from 'aws-amplify/auth';
import { cognitoUserPoolsTokenProvider } from 'aws-amplify/auth/cognito';
import { secureStorage } from '../api/client';
import { ApiError } from '../api/errors';
import {
  REDIRECT_SIGN_IN,
  REDIRECT_SIGN_OUT,
  cognitoSession,
  configureAmplify,
  REDIRECT_PASSKEY,
  isCancelled,
  openPasskeyPage,
  passkeyUrl,
  passwordSession,
} from '../api/session';
import { loadAmplifyWebBrowser } from '@aws-amplify/react-native';
import { env } from '../lib/env';

// The two sessions (docs/cognito-auth-plan.md 4.3, 4.4): managed login through Amplify, and the
// dev-only password form against the local sign-in's JSON API.

const POOLS = {
  in: {
    user_pool_id: 'ap-south-1_in',
    client_id: 'client-in',
    domain: 'auth-in.example.test',
  },
  eu: {
    user_pool_id: 'eu-central-1_eu',
    client_id: 'client-eu',
    domain: 'auth-eu.example.test',
  },
};

const token = (value: string) => ({ toString: () => value });
const named = (name: string, message = name) =>
  Object.assign(new Error(message), { name });

function json(status: number, body: unknown): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let fetchMock: jest.Mock;
beforeEach(async () => {
  fetchMock = jest.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  await AsyncStorage.clear();
  await AsyncStorage.setItem('superpower:installed', '1');
  await secureStorage.clear();
});

describe('managed login (Amplify)', () => {
  it("points Amplify at the location's pool, with the app's scheme and PKCE code flow", () => {
    expect(configureAmplify('eu', POOLS)).toEqual(POOLS.eu);
    expect(Amplify.configure).toHaveBeenLastCalledWith({
      Auth: {
        Cognito: {
          userPoolId: 'eu-central-1_eu',
          userPoolClientId: 'client-eu',
          loginWith: {
            oauth: {
              domain: 'auth-eu.example.test',
              scopes: ['openid', 'email', 'aws.cognito.signin.user.admin'],
              redirectSignIn: [REDIRECT_SIGN_IN],
              redirectSignOut: [REDIRECT_SIGN_OUT],
              responseType: 'code',
            },
          },
        },
      },
    });
    // The tokens go to the Keychain / Keystore, not Amplify's default AsyncStorage.
    expect(
      cognitoUserPoolsTokenProvider.setKeyValueStorage,
    ).toHaveBeenCalledWith(secureStorage);
    expect(REDIRECT_SIGN_IN).toBe('com.superpowerapp://auth/callback');
  });

  it("moves Amplify's token provider to the new pool when the location changes", () => {
    const setAuth = jest.mocked(cognitoUserPoolsTokenProvider.setAuthConfig);
    configureAmplify('in', POOLS);
    configureAmplify('eu', POOLS);
    configureAmplify('in', POOLS);
    // Each change of location, not only the first configure: the tokens are kept under,
    // and refreshed against, the pool the provider was last told.
    const clients = setAuth.mock.calls.map(([c]) => c.Cognito.userPoolClientId);
    expect(clients.slice(-3)).toEqual(['client-in', 'client-eu', 'client-in']);
    expect(jest.mocked(Amplify.configure).mock.calls.at(-1)?.[0]).toEqual({
      Auth: setAuth.mock.calls.at(-1)?.[0],
    });
  });

  it('refuses a location this build has no pool for', () => {
    expect(() => configureAmplify('us', POOLS)).toThrow(ApiError);
    try {
      configureAmplify('us', POOLS);
    } catch (e) {
      expect((e as ApiError).code).toBe('unknown_location');
    }
  });

  it('signs in through the browser and remembers the location', async () => {
    await cognitoSession.signIn('in');
    expect(signInWithRedirect).toHaveBeenCalled();
    expect(await AsyncStorage.getItem('superpower.session.location')).toBe(
      'in',
    );
  });

  it('a session left from before is the one wanted', async () => {
    (signInWithRedirect as jest.Mock).mockRejectedValueOnce(
      named('UserAlreadyAuthenticatedException'),
    );
    await expect(cognitoSession.signIn('in')).resolves.toBeUndefined();
  });

  it('a cancelled sign-in forgets the location and says so', async () => {
    const cancelled = named(
      'UserCancelledException',
      'The user cancelled the sign-in.',
    );
    (signInWithRedirect as jest.Mock).mockRejectedValueOnce(cancelled);
    await expect(cognitoSession.signIn('in')).rejects.toBe(cancelled);
    expect(isCancelled(cancelled)).toBe(true);
    expect(isCancelled(new Error('boom'))).toBe(false);
    expect(isCancelled('cancel')).toBe(false);
    expect(
      await AsyncStorage.getItem('superpower.session.location'),
    ).toBeNull();
  });

  it('restores the remembered pool, then hands out the access token', async () => {
    await AsyncStorage.setItem('superpower.session.location', 'in');
    await cognitoSession.restore();
    (fetchAuthSession as jest.Mock).mockResolvedValueOnce({
      tokens: { accessToken: token('access-in') },
    });
    expect(await cognitoSession.accessToken()).toBe('access-in');
    (fetchAuthSession as jest.Mock).mockResolvedValueOnce({});
    expect(await cognitoSession.accessToken()).toBeNull();
    // A refused refresh token: signed out.
    (fetchAuthSession as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('Refresh Token has been revoked'), {
        name: 'NotAuthorizedException',
      }),
    );
    expect(await cognitoSession.accessToken()).toBeNull();
    // Offline with an expired access token: not signed out, so it says so.
    const offline = Object.assign(new Error('Network error'), {
      name: 'NetworkError',
    });
    (fetchAuthSession as jest.Mock).mockRejectedValueOnce(offline);
    await expect(cognitoSession.accessToken()).rejects.toBe(offline);
  });

  it('refreshes by force; a revoked refresh token ends the session, a network error keeps it', async () => {
    configureAmplify('in');
    (fetchAuthSession as jest.Mock).mockResolvedValueOnce({
      tokens: { accessToken: token('new') },
    });
    await cognitoSession.refresh();
    expect(fetchAuthSession).toHaveBeenLastCalledWith({ forceRefresh: true });

    (fetchAuthSession as jest.Mock).mockRejectedValueOnce(
      named('NotAuthorizedException'),
    );
    await expect(cognitoSession.refresh()).rejects.toMatchObject({
      status: 401,
      code: 'session_ended',
    });
    (fetchAuthSession as jest.Mock).mockResolvedValueOnce({});
    await expect(cognitoSession.refresh()).rejects.toMatchObject({
      status: 401,
    });

    const offline = new Error('Network request failed');
    (fetchAuthSession as jest.Mock).mockRejectedValueOnce(offline);
    await expect(cognitoSession.refresh()).rejects.toBe(offline);
  });

  it('signs out through Amplify, and a failure there never throws', async () => {
    configureAmplify('in');
    await cognitoSession.signOut();
    expect(signOut).toHaveBeenCalled();
    const clear = cognitoUserPoolsTokenProvider.tokenOrchestrator
      .clearTokens as jest.Mock;
    clear.mockClear();
    (signOut as jest.Mock).mockRejectedValueOnce(new Error('browser closed'));
    await expect(cognitoSession.signOut()).resolves.toBeUndefined();
    // The tokens here go even so.
    expect(clear).toHaveBeenCalled();
  });

  it('forgets an ended session in the token store only: no sign-out, no browser', async () => {
    const clear = cognitoUserPoolsTokenProvider.tokenOrchestrator
      .clearTokens as jest.Mock;
    (signOut as jest.Mock).mockClear();
    await cognitoSession.forget();
    expect(clear).toHaveBeenCalled();
    expect(signOut).not.toHaveBeenCalled();
    clear.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(cognitoSession.forget()).resolves.toBeUndefined();
  });
});

describe("managed login's add-a-passkey page", () => {
  it("is the location's pool's page, coming back to the app", () => {
    const url = new URL(passkeyUrl('in') ?? '');
    expect(url.origin + url.pathname).toBe(
      'https://auth-in.example.test/passkeys/add',
    );
    expect(url.searchParams.get('client_id')).toBe('test-client');
    expect(url.searchParams.get('redirect_uri')).toBe(REDIRECT_PASSKEY);
    expect(REDIRECT_PASSKEY).toBe('com.superpowerapp://auth/passkey');
  });

  it('is none for a location without a pool, or with the dev-only form', () => {
    expect(passkeyUrl('xx')).toBeNull();
    jest.replaceProperty(env, 'LOCAL_SIGNIN', true);
    expect(passkeyUrl('in')).toBeNull();
    jest.restoreAllMocks();
  });

  it("opens in sign-in's browser session, not the default browser, and comes back to the app", async () => {
    const { openAuthSessionAsync } = loadAmplifyWebBrowser();
    const open = jest.mocked(openAuthSessionAsync);
    open.mockClear();
    await expect(openPasskeyPage('in')).resolves.toBe(true);
    expect(open).toHaveBeenCalledWith(passkeyUrl('in'), [REDIRECT_PASSKEY]);
    open.mockClear();
    await expect(openPasskeyPage('xx')).resolves.toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});

describe('the dev-only password form', () => {
  const signIn = () =>
    passwordSession.signIn('in', { email: 'p@example.test', password: 'pw' });

  it("signs in with the local sign-in's JSON API and keeps the pair in the Keychain", async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, {
        access_token: 'a1',
        refresh_token: 'r1',
        expires_in: 300,
        location: 'in',
      }),
    );
    await signIn();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/auth/signin');
    expect(JSON.parse(String(init.body))).toEqual({
      location: 'in',
      email: 'p@example.test',
      password: 'pw',
    });
    expect(await passwordSession.accessToken()).toBe('a1');
    expect(await AsyncStorage.getItem('superpower.session.location')).toBe(
      'in',
    );
    await passwordSession.restore();
  });

  it("gives the service's refusal, and needs both fields", async () => {
    fetchMock.mockResolvedValueOnce(
      json(401, { detail: { code: 'invalid_credentials', msg: 'No' } }),
    );
    await expect(signIn()).rejects.toMatchObject({
      status: 401,
      code: 'invalid_credentials',
    });
    await expect(passwordSession.signIn('in')).rejects.toMatchObject({
      code: 'invalid_body',
    });
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'a' }));
    await expect(signIn()).rejects.toThrow('no tokens');
    fetchMock.mockResolvedValueOnce(json(500, ['odd']));
    await expect(signIn()).rejects.toMatchObject({ status: 500 });
  });

  it('refreshes with the stored token; a refused refresh forgets the pair, a 5xx keeps it', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { access_token: 'a1', refresh_token: 'r1' }),
    );
    await signIn();
    fetchMock.mockResolvedValueOnce(
      json(200, { access_token: 'a2', expires_in: 300 }),
    );
    await passwordSession.refresh();
    expect(
      JSON.parse(
        String((fetchMock.mock.calls[1] as [string, RequestInit])[1].body),
      ),
    ).toEqual({
      location: 'in',
      refresh_token: 'r1',
    });
    expect(await passwordSession.accessToken()).toBe('a2');

    fetchMock.mockResolvedValueOnce(json(503, { detail: 'down' }));
    await expect(passwordSession.refresh()).rejects.toMatchObject({
      status: 503,
    });
    expect(await passwordSession.accessToken()).toBe('a2');

    fetchMock.mockResolvedValueOnce(json(200, {}));
    await expect(passwordSession.refresh()).rejects.toThrow('no access token');

    // A new token the device can't save (a locked Keychain) fails the refresh, not kept silently.
    fetchMock.mockResolvedValueOnce(json(200, { access_token: 'a3' }));
    const SecureStore = jest.requireMock<{ setItemAsync: jest.Mock }>(
      'expo-secure-store',
    );
    SecureStore.setItemAsync.mockRejectedValueOnce(new Error('locked'));
    await expect(passwordSession.refresh()).rejects.toThrow('locked');

    fetchMock.mockResolvedValueOnce(
      json(401, { detail: { code: 'not_signed_in' } }),
    );
    await expect(passwordSession.refresh()).rejects.toMatchObject({
      status: 401,
    });
    expect(await passwordSession.accessToken()).toBeNull();
    // Nothing left to refresh with: signed out, without asking.
    await expect(passwordSession.refresh()).rejects.toMatchObject({
      status: 401,
      code: 'not_signed_in',
    });
  });

  it('signs out on the server best effort and forgets the pair either way', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { access_token: 'a1', refresh_token: 'r1' }),
    );
    await signIn();
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    await passwordSession.signOut();
    expect(await passwordSession.accessToken()).toBeNull();
    fetchMock.mockResolvedValueOnce(json(204, null));
    await passwordSession.signOut();
    expect((fetchMock.mock.calls[2] as [string])[0]).toBe('/auth/signout');
  });

  it('forgets an ended session here without a request', async () => {
    fetchMock.mockResolvedValueOnce(
      json(200, { access_token: 'a1', refresh_token: 'r1' }),
    );
    await signIn();
    const calls = fetchMock.mock.calls.length;
    await passwordSession.forget();
    expect(await passwordSession.accessToken()).toBeNull();
    expect(fetchMock.mock.calls.length).toBe(calls);
  });

  it('a request that never answers is a plain failure, not an abort', async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementationOnce(
      (_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        }),
    );
    const pending = signIn();
    jest.advanceTimersByTime(10_000);
    await expect(pending).rejects.toThrow('timed out');
    jest.useRealTimers();
    fetchMock.mockRejectedValueOnce(new Error('Network request failed'));
    await expect(signIn()).rejects.toThrow('Network request failed');
  });
});
