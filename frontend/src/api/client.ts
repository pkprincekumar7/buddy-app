// The session's refresh, shared by every call (api/services.ts). The tokens are HttpOnly
// cookies the page never sees (docs/cognito-auth-plan.md 5.1): when an API call answers 401,
// `POST /auth/refresh` asks the edge token handler for a new access token from the refresh
// cookie, and the call is sent again.
//
//   204 (the edge) or 200 (the local sign-in): new cookies are set.
//   401 {"detail": {"code": "not_signed_in" | "session_ended"}}: the session is over.
//   503 refresh_unavailable, or no answer: Cognito couldn't be reached; still signed in.

import { authUrl } from '@/lib/signIn';
import { ApiError } from './errors';

let refreshPromise: Promise<void> | null = null;

/** One refresh at a time, shared by every caller. */
export function ensureRefreshed(): Promise<void> {
  refreshPromise ??= refresh().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function refresh(): Promise<void> {
  const response = await fetch(authUrl('refresh'), { method: 'POST', credentials: 'include' });
  if (response.ok) return;
  throw new ApiError(response.status, await detailOf(response));
}

async function detailOf(response: Response): Promise<string | Record<string, unknown>> {
  try {
    const body: unknown = await response.json();
    const detail =
      body !== null && typeof body === 'object' ? (body as { detail?: unknown }).detail : null;
    if (typeof detail === 'string') return detail;
    if (detail !== null && typeof detail === 'object' && !Array.isArray(detail)) {
      return detail as Record<string, unknown>;
    }
  } catch {
    /* no JSON body: the status says enough */
  }
  return `${response.status} ${response.statusText}`.trim();
}

/** Only a refresh the edge refused (401) ends the session: a network error or a 503 leaves the
 *  person signed in, and the call that needed it fails with that error instead. */
export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/** Tell the app the session is over (AuthContext goes back to the sign-in screen). */
export function dispatchAuthExpired(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('superpower:auth-expired'));
}

/** Tell the app a service refused a freshly refreshed token as not onboarded
 *  (`403 onboarding_required`, serviceFetch): a consent withdrawn, or the claim never set
 *  (the first-run step's save failed half-way). AuthContext shows the first-run step. */
export function dispatchOnboardingRequired(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('superpower:onboarding-required'));
}
