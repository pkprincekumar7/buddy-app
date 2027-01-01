import { account, displayName, firstName } from '@/api/account';
import { httpErrorMessage } from '@/lib/apiError';

jest.mock('@/lib/env', () => ({ env: { API_URL: 'https://api.test' } }));
const mockRefresh = jest.fn<Promise<void>, []>();
jest.mock('@/api/session', () => ({
  session: { accessToken: () => Promise.resolve('access-1') },
  ensureRefreshed: () => mockRefresh(),
}));

// The account through the users service, as the web app's (frontend/src/api/account.ts).

type Sent = { call: string; body: unknown };

function json(status: number, body: unknown): Response {
  return new Response(body === null ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function network(...answers: (() => Response)[]): Sent[] {
  const seen: Sent[] = [];
  globalThis.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input as RequestInfo, init);
      const text = await request.text();
      seen.push({
        call: `${request.method} ${new URL(request.url).pathname}`,
        body: text ? JSON.parse(text) : undefined,
      });
      const answer = answers.shift();
      if (!answer) throw new Error(`unexpected call to ${request.url}`);
      return answer();
    },
  ) as typeof fetch;
  return seen;
}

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
const ACCOUNT = {
  id: 'u1',
  location: 'in',
  email: 'sarah@example.com',
  onboarded: true,
  country_code: 'IN',
  consents: [],
  consent_versions: {
    terms: 'v1',
    privacy: 'v1',
    child_data: 'v1',
    ai_processing: 'v1',
  },
  profile: PROFILE,
  preferences: null,
};

beforeEach(() => {
  mockRefresh.mockReset().mockResolvedValue(undefined);
});

describe('the account', () => {
  it('is /users/me, with the name from its profile', async () => {
    const seen = network(() => json(200, ACCOUNT));
    const user = await account.current();
    expect(seen.map(s => s.call)).toEqual(['GET /api/v1/users/me']);
    expect(firstName(user)).toBe('Sarah');
    expect(displayName(user)).toBe('Sarah Johnson');
    expect(firstName({ profile: { ...PROFILE, first_name: '  ' } })).toBeNull();
    expect(displayName({ profile: null })).toBeNull();
    expect(
      displayName({ profile: { ...PROFILE, first_name: '', last_name: null } }),
    ).toBeNull();
  });

  it('sends the first-run step, then refreshes for the onboarded claim', async () => {
    const seen = network(() => json(200, ACCOUNT));
    const step = {
      country_code: 'IN',
      first_name: 'Sarah',
      adult_and_guardian: true as const,
      consents: [{ type: 'terms' as const, version: 'v1' }],
    };
    await account.completeOnboarding(step);
    expect(seen).toEqual([
      { call: 'PUT /api/v1/users/me/onboarding', body: step },
    ]);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('says the step was saved when only the refresh after it fails', async () => {
    network(() => json(200, ACCOUNT));
    mockRefresh.mockRejectedValueOnce(new TypeError('Network request failed'));
    const step = {
      country_code: 'IN',
      first_name: 'Sarah',
      adult_and_guardian: true as const,
      consents: [{ type: 'terms' as const, version: 'v1' }],
    };
    await expect(account.completeOnboarding(step)).rejects.toMatchObject({
      status: 503,
      code: 'refresh_unavailable',
    });
  });

  it('signs out everywhere, deletes, withdraws and exports through the users service', async () => {
    const seen = network(
      () => new Response(null, { status: 204 }),
      () => new Response(null, { status: 202 }),
      () => new Response(null, { status: 202 }),
      () => new Response(null, { status: 202 }),
      () => json(200, { account: { id: 'u1' } }),
    );
    await account.signOutEverywhere();
    await account.deleteAccount('sarah@example.com');
    await account.withdrawChildData();
    await account.withdrawAiProcessing();
    const copy = await account.export();
    expect(seen).toEqual([
      { call: 'POST /api/v1/users/me/signout-everywhere', body: undefined },
      {
        call: 'DELETE /api/v1/users/me',
        body: { confirm_email: 'sarah@example.com' },
      },
      { call: 'DELETE /api/v1/users/me/consents/child_data', body: undefined },
      {
        call: 'DELETE /api/v1/users/me/consents/ai_processing',
        body: undefined,
      },
      { call: 'GET /api/v1/users/me/export', body: undefined },
    ]);
    expect(copy).toEqual({ account: { id: 'u1' } });
  });

  it('changes the email with a code', async () => {
    const seen = network(
      () => new Response(null, { status: 202 }),
      () => json(200, { email: 'new@example.com' }),
    );
    await account.email.change('new@example.com');
    expect(await account.email.verify('123456')).toBe('new@example.com');
    expect(seen).toEqual([
      {
        call: 'POST /api/v1/users/me/email',
        body: { email: 'new@example.com' },
      },
      { call: 'POST /api/v1/users/me/email/verify', body: { code: '123456' } },
    ]);
  });

  it('reads and writes the profile and preferences', async () => {
    const seen = network(
      () => json(200, PROFILE),
      () => json(200, { ...PROFILE, first_name: 'Sam' }),
      () => json(200, { tts_enabled: false }),
      () => json(200, { tts_enabled: true }),
    );
    await account.profile.get();
    expect(
      (await account.profile.update({ first_name: 'Sam' })).first_name,
    ).toBe('Sam');
    await account.preferences.get();
    expect(
      (await account.preferences.patch({ tts_enabled: true })).tts_enabled,
    ).toBe(true);
    expect(seen.map(s => s.call)).toEqual([
      'GET /api/v1/users/me/profile',
      'PATCH /api/v1/users/me/profile',
      'GET /api/v1/users/me/preferences',
      'PATCH /api/v1/users/me/preferences',
    ]);
  });

  it("gives the service's code for a refusal", async () => {
    network(() =>
      json(409, { detail: { code: 'email_in_use', msg: 'Taken' } }),
    );
    const err = await account.email.change('a@b.c').then(
      () => null,
      (e: Error) => e,
    );
    expect(
      httpErrorMessage(err, { codeMessages: { email_in_use: 'Taken here.' } }),
    ).toBe('Taken here.');
  });
});
