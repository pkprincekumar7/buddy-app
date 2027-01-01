// One typed client per service, from the specs in backend/openapi/: the
// types in ./generated are written by scripts/sync-api-clients.mjs, so a path, a body or a
// response that changes in a service fails the typecheck here.
//
//   await unwrap(services.users.GET('/api/v1/users/me'));
//
// Every call goes through serviceFetch: the session's access token as a Bearer header (React
// Native has no cookie jar), and one refresh and retry on a 401 or a `403 onboarding_required`,
// as the web app's does (frontend/src/api/services.ts). An error response becomes an ApiError
// whose `code` is the service's `detail.code`.

import createClient from 'openapi-fetch';
import {
  dispatchAuthExpired,
  dispatchOnboardingRequired,
  isSessionEnded,
} from './client';
import { ApiError } from './errors';
import type { paths as ChildrenPaths } from './generated/children';
import type { paths as DiscoverPaths } from './generated/discover';
import type { paths as GrowPaths } from './generated/grow';
import type { paths as OnboardingPaths } from './generated/onboarding';
import type { paths as ReleasePaths } from './generated/release';
import type { paths as SharedPaths } from './generated/shared';
import type { paths as TransformPaths } from './generated/transform';
import type { paths as UsersPaths } from './generated/users';
import { ensureRefreshed, session } from './session';
import { env } from '@/lib/env';

const baseUrl = (env.API_URL ?? '').replace(/\/$/, '');

async function withToken(input: Request): Promise<Request> {
  const access = await session.accessToken();
  if (!access) return input;
  const headers = new Headers(input.headers);
  headers.set('Authorization', `Bearer ${access}`);
  return new Request(input, { headers });
}

/** fetch for the generated clients: the Bearer token, then one refresh and retry on a 401 (an
 *  access token that expired while the app was open; they last 5 minutes), and on a
 *  `403 onboarding_required` (a token without the `onboarded` claim, which may only be older
 *  than the account's state). Refused that way by a fresh token, the app is told. */
export async function serviceFetch(input: Request): Promise<Response> {
  const retry = input.clone();
  const response = await fetch(await withToken(input));
  if (response.status === 401)
    return refreshAndRetry(response, retry, 'expired');
  if (await isOnboardingRequired(response)) {
    return refreshAndRetry(response, retry, 'claim');
  }
  return response;
}

async function refreshAndRetry(
  response: Response,
  retry: Request,
  why: 'expired' | 'claim',
): Promise<Response> {
  try {
    await ensureRefreshed();
  } catch (err) {
    if (isSessionEnded(err)) {
      dispatchAuthExpired();
      return response;
    }
    // A refresh that merely failed (offline, 5xx) keeps the session: after a 401 the caller
    // gets that error, not the 401, so nothing treats it as signed out (AuthContext shows its
    // retry screen instead); after a 403 it gets the 403, and the app isn't told, since the
    // token wasn't renewed.
    if (why === 'expired') throw err;
    return response;
  }
  const again = await fetch(await withToken(retry));
  if (await isOnboardingRequired(again)) dispatchOnboardingRequired();
  return again;
}

async function isOnboardingRequired(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  try {
    const body: unknown = await response.clone().json();
    const detail = isObject(body) ? body.detail : undefined;
    return isObject(detail) && detail.code === 'onboarding_required';
  } catch {
    return false; // not JSON: some other 403
  }
}

function client<Paths extends object>() {
  return createClient<Paths>({
    baseUrl,
    credentials: 'include',
    fetch: serviceFetch,
  });
}

export const services = {
  users: client<UsersPaths>(),
  children: client<ChildrenPaths>(),
  onboarding: client<OnboardingPaths>(),
  discover: client<DiscoverPaths>(),
  grow: client<GrowPaths>(),
  transform: client<TransformPaths>(),
  release: client<ReleasePaths>(),
  shared: client<SharedPaths>(),
};

type Result<T> = { data?: T; error?: unknown; response: Response };

/** The call's data, or an ApiError with the service's `detail` (and its `code`). */
export async function unwrap<T>(call: Promise<Result<T>>): Promise<T> {
  const { data, error, response } = await call;
  if (response.ok) return data as T;
  throw new ApiError(response.status, detailOf(error, response));
}

function detailOf(
  error: unknown,
  response: Response,
): string | Record<string, unknown> {
  const detail = isObject(error) ? error.detail : undefined;
  if (typeof detail === 'string') return detail;
  // FastAPI's 422: a list of problems, given a code like every other refusal.
  if (Array.isArray(detail)) return { code: 'invalid_request', errors: detail };
  if (isObject(detail)) return detail;
  return `${response.status} ${response.statusText}`.trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
