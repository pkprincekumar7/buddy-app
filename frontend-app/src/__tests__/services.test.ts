import { DeviceEventEmitter } from 'react-native';
import {
  AUTH_EXPIRED_EVENT,
  ONBOARDING_REQUIRED_EVENT,
  isSessionEnded,
} from '@/api/client';
import { ApiError } from '@/api/errors';
import { services, unwrap } from '@/api/services';

jest.mock('@/lib/env', () => ({ env: { API_URL: 'https://api.test' } }));

// The session, as serviceFetch sees it: the token it hands out and the refresh.
let mockToken: string | null = 'access-1';
const mockRefresh = jest.fn<Promise<void>, []>();
jest.mock('@/api/session', () => ({
  session: { accessToken: () => Promise.resolve(mockToken) },
  ensureRefreshed: () => mockRefresh(),
}));

type Seen = { path: string; auth: string | null };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const ONBOARDING_REQUIRED = {
  detail: { code: 'onboarding_required', msg: 'Finish first' },
};

/** A fake network: each call answered by the next handler, and what was sent kept. */
function network(...answers: (() => Response)[]): Seen[] {
  const seen: Seen[] = [];
  globalThis.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      seen.push({
        path: new URL(request.url).pathname,
        auth: request.headers.get('authorization'),
      });
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected call to ${request.url}`);
      return answer();
    },
  ) as typeof fetch;
  return seen;
}

const getMe = () => unwrap(services.users.GET('/api/v1/users/me'));

let expired: jest.Mock;
let onboarding: jest.Mock;
let subs: { remove(): void }[];
beforeEach(() => {
  mockToken = 'access-1';
  mockRefresh.mockReset().mockImplementation(async () => {
    mockToken = 'access-2';
  });
  expired = jest.fn();
  onboarding = jest.fn();
  subs = [
    DeviceEventEmitter.addListener(AUTH_EXPIRED_EVENT, expired),
    DeviceEventEmitter.addListener(ONBOARDING_REQUIRED_EVENT, onboarding),
  ];
});
afterEach(() => subs.forEach(s => s.remove()));

describe('the generated service clients', () => {
  it('send the access token as a Bearer header and return the typed data', async () => {
    const seen = network(() =>
      json(200, {
        url: 'https://s3.test/apk',
        filename: 'a.apk',
        expires_in: 300,
      }),
    );
    const link = await unwrap(services.shared.GET('/api/v1/downloads/apk'));
    expect(link.expires_in).toBe(300);
    expect(seen).toEqual([
      { path: '/api/v1/downloads/apk', auth: 'Bearer access-1' },
    ]);
  });

  it('send no header when signed out', async () => {
    mockToken = null;
    const seen = network(() => json(200, { id: 'u1' }));
    await getMe();
    expect(seen[0]?.auth).toBeNull();
  });

  it('refresh once on a 401 and retry with the new token', async () => {
    const seen = network(
      () => json(401, { detail: 'Not authenticated' }),
      () => json(200, { id: 'u1' }),
    );
    await getMe();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(seen.map(s => s.auth)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
  });

  it('end the session when the refresh is refused', async () => {
    mockRefresh.mockRejectedValueOnce(
      new ApiError(401, { code: 'session_ended' }),
    );
    network(() => json(401, { detail: 'Not authenticated' }));
    await expect(getMe()).rejects.toMatchObject({ status: 401 });
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it('keep the session when the refresh merely failed: the caller gets that error', async () => {
    const offline = new Error('Network request failed');
    mockRefresh.mockRejectedValueOnce(offline);
    network(() => json(401, { detail: 'Not authenticated' }));
    await expect(getMe()).rejects.toBe(offline);
    expect(expired).not.toHaveBeenCalled();
  });
});

describe('a token without the onboarded claim', () => {
  it('is refreshed and retried once: a token that was only stale goes through', async () => {
    const seen = network(
      () => json(403, ONBOARDING_REQUIRED),
      () => json(200, { id: 'u1' }),
    );
    await getMe();
    expect(seen.map(s => s.auth)).toEqual([
      'Bearer access-1',
      'Bearer access-2',
    ]);
    expect(onboarding).not.toHaveBeenCalled();
  });

  it('tells the app when the fresh token is refused too', async () => {
    network(
      () => json(403, ONBOARDING_REQUIRED),
      () => json(403, ONBOARDING_REQUIRED),
    );
    await expect(getMe()).rejects.toMatchObject({
      code: 'onboarding_required',
    });
    expect(onboarding).toHaveBeenCalledTimes(1);
  });

  it("keeps the 403 and tells nothing when the refresh can't be made", async () => {
    mockRefresh.mockRejectedValueOnce(new ApiError(503, 'down'));
    network(() => json(403, ONBOARDING_REQUIRED));
    await expect(getMe()).rejects.toMatchObject({ status: 403 });
    expect(onboarding).not.toHaveBeenCalled();
    expect(expired).not.toHaveBeenCalled();
  });

  it('leaves any other 403 alone', async () => {
    network(
      () => json(403, { detail: { code: 'circle_locked' } }),
      () => new Response('Forbidden', { status: 403 }),
    );
    await expect(getMe()).rejects.toMatchObject({ code: 'circle_locked' });
    await expect(getMe()).rejects.toMatchObject({ status: 403 });
    expect(mockRefresh).not.toHaveBeenCalled();
  });

  it('tells the app when the retry after an expired token is refused for the claim', async () => {
    network(
      () => json(401, { detail: 'expired' }),
      () => json(403, ONBOARDING_REQUIRED),
    );
    await expect(getMe()).rejects.toMatchObject({ status: 403 });
    expect(onboarding).toHaveBeenCalledTimes(1);
  });
});

describe('errors', () => {
  it("carry the service's code; FastAPI's 422 list becomes invalid_request", async () => {
    network(
      () => json(422, { detail: [{ loc: ['body'], msg: 'bad' }] }),
      () => new Response('nope', { status: 500, statusText: 'Server Error' }),
    );
    await expect(getMe()).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(getMe()).rejects.toMatchObject({ status: 500 });
  });

  it('only a 401 ends the session', () => {
    expect(isSessionEnded(new ApiError(401, 'x'))).toBe(true);
    expect(isSessionEnded(new ApiError(403, 'x'))).toBe(false);
    expect(isSessionEnded(new Error('x'))).toBe(false);
  });
});
