import * as SecureStore from 'expo-secure-store';
import { account, displayName, firstName } from '@/api/account';
import { ApiError } from '@/api/errors';
import { httpErrorMessage } from '@/lib/apiError';

jest.mock('@/lib/env', () => ({ env: { API_URL: 'https://api.test' } }));

const ACCESS = 'superpower.access_token';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function network(...answers: ((url: string) => Response)[]): string[] {
  const seen: string[] = [];
  globalThis.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      seen.push(`${request.method} ${new URL(request.url).pathname}`);
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected call to ${request.url}`);
      return answer(request.url);
    },
  ) as typeof fetch;
  return seen;
}

const ME = {
  id: 'u1',
  email: 'sarah@example.com',
  role: 'parent',
  auth_provider: 'password',
  location: 'in',
};
const PROFILE = {
  id: 'u1',
  location: 'in',
  first_name: 'Sarah',
  middle_name: null,
  last_name: 'Johnson',
  address_line_one: null,
  address_line_two: null,
  address_line_three: null,
  created_at: '2026-10-28T00:00:00Z',
  updated_at: '2026-10-28T00:00:00Z',
};

beforeEach(async () => {
  await SecureStore.setItemAsync(ACCESS, 'access-1');
});

describe('the account (build plan 7.2)', () => {
  it('reads the name from the profile, next to /auth/me', async () => {
    const seen = network(
      () => json(200, ME),
      () => json(200, PROFILE),
    );
    const user = await account.current();
    expect(seen).toEqual([
      'GET /api/v1/auth/me',
      'GET /api/v1/users/me/profile',
    ]);
    expect(firstName(user)).toBe('Sarah');
    expect(displayName(user)).toBe('Sarah Johnson');
  });

  it('still signs in without the profile, greeting "there"', async () => {
    network(
      () => json(200, ME),
      () => json(503, { detail: 'users is down' }),
    );
    const user = await account.current();
    expect(user.profile).toBeNull();
    expect(firstName(user) ?? 'there').toBe('there');
    expect(displayName(user)).toBeNull();
    expect(firstName({ profile: { ...PROFILE, first_name: '  ' } })).toBeNull();
  });

  it('registers with the names and address lines, and keeps the tokens', async () => {
    let sent: Record<string, unknown> = {};
    globalThis.fetch = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input as RequestInfo, init);
        sent = (await request.json()) as Record<string, unknown>;
        return json(201, {
          status: 'ok',
          access_token: 'a-2',
          refresh_token: 'r-2',
        });
      },
    ) as typeof fetch;
    await account.register('sarah@example.com', 'pass-word-1', 'IN', {
      first_name: 'Sarah',
      last_name: 'Johnson',
      address_line_one: '1 High Street',
    });
    expect(sent).toMatchObject({
      email: 'sarah@example.com',
      country_code: 'IN',
      first_name: 'Sarah',
      last_name: 'Johnson',
      address_line_one: '1 High Street',
    });
    expect(sent).not.toHaveProperty('full_name');
    expect(await SecureStore.getItemAsync(ACCESS)).toBe('a-2');
  });

  it('signs out (even if the server is unreachable) and forgets the tokens', async () => {
    network(() => {
      throw new TypeError('Network request failed');
    });
    await account.logout();
    expect(await SecureStore.getItemAsync(ACCESS)).toBeNull();
  });

  it('signs out with the refresh token, so the server ends that session', async () => {
    await SecureStore.setItemAsync(ACCESS, 'access-1');
    await SecureStore.setItemAsync('superpower.refresh_token', 'refresh-1');
    let sent: string | null = null;
    globalThis.fetch = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        sent = new Request(input as RequestInfo, init).headers.get(
          'Authorization',
        );
        return new Response(null, { status: 204 });
      },
    ) as typeof fetch;
    await account.logout();
    expect(sent).toBe('Bearer refresh-1');
    expect(
      await SecureStore.getItemAsync('superpower.refresh_token'),
    ).toBeNull();
  });

  it('signs out of every device with logout-all', async () => {
    const seen = network(() => new Response(null, { status: 204 }));
    await account.logoutAll();
    expect(seen).toEqual(['POST /api/v1/auth/logout-all']);
  });

  it('keeps only tts_enabled in the preferences', async () => {
    const seen = network(() => json(200, { tts_enabled: false }));
    expect(await account.preferences.patch({ tts_enabled: false })).toEqual({
      tts_enabled: false,
    });
    expect(seen).toEqual(['PATCH /api/v1/users/me/preferences']);
  });
});

describe('error messages matched on detail.code', () => {
  const tooMany = new ApiError(429, {
    code: 'too_many_attempts',
    msg: 'Too many attempts.',
  });

  it('prefer the code, then the status, then the service message', () => {
    const options = {
      codeMessages: { too_many_attempts: 'Wait 15 minutes.' },
      statusMessages: { 429: 'Slow down.' },
    };
    expect(httpErrorMessage(tooMany, options)).toBe('Wait 15 minutes.');
    expect(
      httpErrorMessage(tooMany, { statusMessages: { 429: 'Slow down.' } }),
    ).toBe('Slow down.');
    expect(httpErrorMessage(tooMany)).toBe('Too many attempts.');
  });

  it("show a 422's first problem, without pydantic's prefix", () => {
    const invalid = new ApiError(422, {
      code: 'invalid_request',
      errors: [
        { msg: 'Value error, Password must contain at least one digit' },
      ],
    });
    expect(httpErrorMessage(invalid)).toBe(
      'Password must contain at least one digit',
    );
  });

  it('fall back for a detail with nothing to show', () => {
    expect(
      httpErrorMessage(new ApiError(500, { code: 'x' }), { fallback: 'Oops.' }),
    ).toBe('Oops.');
    expect(httpErrorMessage(new ApiError(500, 'Server error'))).toBe(
      'Server error',
    );
    expect(httpErrorMessage(new Error('offline'))).toBe('offline');
  });
});

describe('the account calls', () => {
  /** Answers every call with `answer`, keeping each request's method, path and body. */
  function capture(answer: () => Response) {
    const calls: { route: string; body: unknown }[] = [];
    globalThis.fetch = jest.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input as RequestInfo, init);
        const text = await request.text();
        calls.push({
          route: `${request.method} ${new URL(request.url).pathname}`,
          body: text ? JSON.parse(text) : undefined,
        });
        return answer();
      },
    ) as typeof fetch;
    return calls;
  }
  const noContent = () => new Response(null, { status: 204 });

  it('signs in with a password', async () => {
    const calls = capture(noContent);
    await account.login('a@test', 'pw');
    expect(calls).toEqual([
      {
        route: 'POST /api/v1/auth/login',
        body: { email: 'a@test', password: 'pw' },
      },
    ]);
  });

  it('signs in with Google, with the country only when known', async () => {
    const calls = capture(noContent);
    await account.google('id-1');
    await account.google('id-2', 'IN');
    expect(calls.map(c => c.body)).toEqual([
      { id_token: 'id-1' },
      { id_token: 'id-2', country_code: 'IN' },
    ]);
  });

  it('deletes the account, confirming the email', async () => {
    const calls = capture(noContent);
    await account.deleteAccount('a@test');
    expect(calls).toEqual([
      {
        route: 'DELETE /api/v1/auth/account',
        body: { confirm_email: 'a@test' },
      },
    ]);
  });

  it('reads and updates the profile, and reads the preferences', async () => {
    const calls = capture(() => json(200, PROFILE));
    expect(await account.profile.get()).toEqual(PROFILE);
    await account.profile.update({ first_name: 'Sam' });
    capture(() => json(200, { tts_enabled: true }));
    expect(await account.preferences.get()).toEqual({ tts_enabled: true });
    expect(calls).toEqual([
      { route: 'GET /api/v1/users/me/profile', body: undefined },
      { route: 'PATCH /api/v1/users/me/profile', body: { first_name: 'Sam' } },
    ]);
  });

  it('still signs out when the tokens cannot be read or deleted', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const store = SecureStore as jest.Mocked<typeof SecureStore>;
    store.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    store.deleteItemAsync.mockRejectedValueOnce(new Error('keystore'));
    const calls = capture(noContent);
    await expect(account.logout()).resolves.toBeUndefined();
    expect(calls.map(c => c.route)).toEqual(['POST /api/v1/auth/logout']);
    expect(warn).toHaveBeenCalledWith(
      '[account] Could not read the refresh token to sign out:',
      expect.any(Error),
    );
    expect(warn).toHaveBeenCalledWith(
      '[account] Could not delete the tokens:',
      expect.any(Error),
    );
    warn.mockRestore();
  });

  it('a redirect to sign-in signs out once and says the session expired', async () => {
    const { DeviceEventEmitter } =
      jest.requireActual<typeof import('react-native')>('react-native');
    const { AUTH_EXPIRED_EVENT } =
      jest.requireActual<typeof import('@/api/client')>('@/api/client');
    const expired = jest.fn();
    const sub = DeviceEventEmitter.addListener(AUTH_EXPIRED_EVENT, expired);
    const calls = capture(noContent);
    await Promise.all([account.redirectToLogin(), account.redirectToLogin()]);
    expect(calls.map(c => c.route)).toEqual(['POST /api/v1/auth/logout']);
    expect(expired).toHaveBeenCalledTimes(1);
    // Done: a later expiry redirects again.
    await account.redirectToLogin();
    expect(expired).toHaveBeenCalledTimes(2);
    sub.remove();
  });
});
