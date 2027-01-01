import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceFetch } from './services';

const ONBOARDING_REQUIRED = { detail: { code: 'onboarding_required', msg: 'Finish first' } };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** The service's answers in turn, and the edge refresh's (always `refresh`). */
function stubFetch(
  answers: Response[],
  refresh: () => Response = () => new Response(null, { status: 204 }),
) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: Request | string) => {
      const url = typeof input === 'string' ? input : input.url;
      calls.push(url);
      if (url.endsWith('/auth/refresh')) return Promise.resolve(refresh());
      const next = answers.shift();
      if (!next) throw new Error(`unexpected request ${url}`);
      return Promise.resolve(next);
    }),
  );
  return calls;
}

describe('serviceFetch and a token without the onboarded claim', () => {
  const told = vi.fn();

  beforeEach(() => {
    window.addEventListener('superpower:onboarding-required', told);
  });
  afterEach(() => {
    window.removeEventListener('superpower:onboarding-required', told);
    told.mockReset();
    vi.unstubAllGlobals();
  });

  const request = () => new Request('http://localhost/api/v1/children');

  it('refreshes and retries once: a token that was only stale goes through', async () => {
    const calls = stubFetch([json(403, ONBOARDING_REQUIRED), json(200, [])]);
    const response = await serviceFetch(request());
    expect(response.status).toBe(200);
    expect(calls.filter((u) => u.endsWith('/auth/refresh'))).toHaveLength(1);
    expect(told).not.toHaveBeenCalled();
  });

  it('tells the app when the fresh token is refused too', async () => {
    stubFetch([json(403, ONBOARDING_REQUIRED), json(403, ONBOARDING_REQUIRED)]);
    const response = await serviceFetch(request());
    expect(response.status).toBe(403);
    expect(told).toHaveBeenCalledTimes(1);
  });

  it("keeps the 403 and tells nothing when the refresh can't be made", async () => {
    stubFetch([json(403, ONBOARDING_REQUIRED)], () =>
      json(503, { detail: { code: 'refresh_unavailable' } }),
    );
    const response = await serviceFetch(request());
    expect(response.status).toBe(403);
    expect(told).not.toHaveBeenCalled();
  });

  it('leaves any other 403 alone', async () => {
    const calls = stubFetch([json(403, { detail: { code: 'circle_locked' } })]);
    expect((await serviceFetch(request())).status).toBe(403);
    stubFetch([new Response('Forbidden', { status: 403 })]);
    expect((await serviceFetch(request())).status).toBe(403);
    expect(calls.some((u) => u.endsWith('/auth/refresh'))).toBe(false);
    expect(told).not.toHaveBeenCalled();
  });

  it('tells the app when the retry after an expired token is refused for the claim', async () => {
    stubFetch([json(401, { detail: 'expired' }), json(403, ONBOARDING_REQUIRED)]);
    expect((await serviceFetch(request())).status).toBe(403);
    expect(told).toHaveBeenCalledTimes(1);
  });
});
