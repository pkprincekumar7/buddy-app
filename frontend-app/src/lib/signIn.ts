// The sign-in screen's choice (docs/cognito-auth-plan.md 4.1), as on the web
// (frontend/src/lib/signIn.ts): the country picks the location, and so the user pool. Here it's
// remembered in AsyncStorage (not secret) and the session signs in (api/session.ts), where the
// web sends the browser to the edge.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { COUNTRIES } from '@/lib/countries';
import { locationHint } from '@/lib/locationHint';
import { isCancelled } from '@/api/session';
import { ApiError } from '@/api/errors';

/** What the sign-in screen remembers on this device: the country chosen and its location. */
export interface SignInChoice {
  country: string;
  location: string;
}

const CHOICE_KEY = 'superpower.signin';

const COUNTRY_CODES = new Set(COUNTRIES.map(c => c.code));

/** The location a served country signs in to; `undefined` for any other code. */
export function locationOf(country: string): string | undefined {
  return COUNTRY_CODES.has(country) ? locationHint(country) : undefined;
}

const LOCATIONS = new Set(COUNTRIES.map(c => locationOf(c.code)));

/** `value` if it's a location the app has (an invitation link's `?location=`), else `undefined`. */
export function knownLocation(
  value: string | null | undefined,
): string | undefined {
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
    if (remembered?.location === invited)
      return { country: remembered.country, choosing: false };
    if (guess && locationOf(guess) === invited)
      return { country: guess, choosing: false };
    const only = COUNTRIES.filter(c => locationOf(c.code) === invited);
    if (only.length === 1 && only[0])
      return { country: only[0].code, choosing: false };
    return { country: '', choosing: true };
  }
  if (remembered) return { country: remembered.country, choosing: false };
  return { country: guess && locationOf(guess) ? guess : '', choosing: true };
}

/** The country chosen on this device, if it still signs in where it did. */
export async function rememberedChoice(): Promise<SignInChoice | null> {
  const raw = await AsyncStorage.getItem(CHOICE_KEY).catch(() => null);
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

export async function rememberChoice(country: string): Promise<void> {
  await AsyncStorage.setItem(CHOICE_KEY, JSON.stringify({ country })).catch(
    () => undefined, // not remembered: the picker shows next time
  );
}

/** What a failed sign-in says. A cancel Amplify reports as an error says so; a browser
 *  closed with nothing sent may instead come back as no error at all (the screen resets). */
export function signInErrorMessage(err: unknown): string {
  if (isCancelled(err)) return 'Sign-in was cancelled.';
  if (err instanceof ApiError) {
    if (err.code === 'unknown_location') {
      return "That region isn't available. Choose your country again.";
    }
    if (err.code === 'invalid_credentials' || err.status === 401) {
      return 'Invalid email or password.';
    }
  }
  return "Sign-in didn't work. Make sure you chose the country you signed up with.";
}
