// Signing in and out on the web (docs/cognito-auth-plan.md 4.1, 4.4, 5.1). The page never holds
// a token: sign-in is a full-page visit to the edge's `/auth/signin`, which sends the browser to
// the location's managed login and comes back through `/auth/callback` with HttpOnly cookies;
// sign-out is a form POST to `/auth/signout`, which revokes the refresh token, clears the
// cookies and sends the browser to managed login's logout. Locally the gateway sends `/auth/*`
// to the dev-only sign-in (backend/tools/local_signin.py), which does the same with a form.

import { COUNTRIES } from '@/lib/countries';
import { locationHint } from '@/lib/locationHint';

/** What the sign-in screen remembers on this device: the country chosen and its location. */
export interface SignInChoice {
  country: string;
  location: string;
}

const CHOICE_KEY = 'superpower.signin';
const RETURN_KEY = 'superpower.signin.return';

const base = (): string => (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

/** An `/auth/*` route of the edge token handler (outside `/api/v1`). */
export const authUrl = (path: string): string => `${base()}/auth/${path}`;

const COUNTRY_CODES = new Set(COUNTRIES.map((c) => c.code));

/** The location a served country signs in to; `undefined` for any other code. */
export function locationOf(country: string): string | undefined {
  return COUNTRY_CODES.has(country) ? locationHint(country) : undefined;
}

const LOCATIONS = new Set(COUNTRIES.map((c) => locationOf(c.code)));

/** `value` if it's a location the app has (an invitation link's `?location=`), else `undefined`. */
export function knownLocation(value: string | null | undefined): string | undefined {
  return value && LOCATIONS.has(value) ? value : undefined;
}

/** What the sign-in screen starts with: the country, and whether the picker is open. */
export interface InitialChoice {
  country: string;
  choosing: boolean;
}

/**
 * The sign-in screen's starting country. An invitation link names the account's location
 * (`invited`), so it wins: the country remembered on this device if it's there, else the
 * guess if it's there, else the location's only country; with none of those, the picker
 * opens empty. Without a link, the remembered country, else the picker opens on the guess
 * for the person to confirm.
 */
export function initialChoice(
  remembered: SignInChoice | null,
  invited: string | undefined,
  guess: string | undefined,
): InitialChoice {
  if (invited) {
    if (remembered?.location === invited) return { country: remembered.country, choosing: false };
    if (guess && locationOf(guess) === invited) return { country: guess, choosing: false };
    const only = COUNTRIES.filter((c) => locationOf(c.code) === invited);
    if (only.length === 1 && only[0]) return { country: only[0].code, choosing: false };
    return { country: '', choosing: true };
  }
  if (remembered) return { country: remembered.country, choosing: false };
  return { country: guess && locationOf(guess) ? guess : '', choosing: true };
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null; // storage blocked: nothing is remembered
  }
}

/** The country chosen on this device, if it still signs in where it did. */
export function rememberedChoice(): SignInChoice | null {
  const raw = storage()?.getItem(CHOICE_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const country = (parsed as { country?: unknown }).country;
    if (typeof country !== 'string') return null;
    const location = locationOf(country);
    return location ? { country, location } : null;
  } catch {
    return null;
  }
}

/**
 * Remember `country` and send the browser to its location's managed login. `returnTo`, an
 * in-app path, is where the app goes once it's back (the edge always returns to `/`).
 */
export function startSignIn(country: string, returnTo?: string): void {
  const location = locationOf(country);
  if (!location) return;
  const store = storage();
  store?.setItem(CHOICE_KEY, JSON.stringify({ country }));
  try {
    if (returnTo) window.sessionStorage.setItem(RETURN_KEY, returnTo);
    else window.sessionStorage.removeItem(RETURN_KEY);
  } catch {
    /* storage blocked: the app opens Home after signing in */
  }
  window.location.assign(`${authUrl('signin')}?location=${encodeURIComponent(location)}`);
}

/** The page to open after signing in, once: what `startSignIn` was given. */
export function takeReturnPath(): string | null {
  try {
    const path = window.sessionStorage.getItem(RETURN_KEY);
    window.sessionStorage.removeItem(RETURN_KEY);
    return path;
  } catch {
    return null;
  }
}

/** Sign out: a top-level form POST, so the edge's redirect to managed login's logout is followed. */
export function submitSignOut(): void {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = authUrl('signout');
  form.style.display = 'none';
  document.body.appendChild(form);
  form.submit();
}

/** Why the edge sent the browser back (`/?auth_error=…`), as a sentence for the sign-in screen. */
export function signInErrorMessage(code: string | null): string | null {
  switch (code) {
    case null:
    case '':
      return null;
    case 'cancelled':
      return 'Sign-in was cancelled.';
    case 'unknown_location':
      return "That region isn't available. Choose your country again.";
    default: // signin_failed, and any code this version doesn't know
      return "Sign-in didn't work. Make sure you chose the country you signed up with.";
  }
}
