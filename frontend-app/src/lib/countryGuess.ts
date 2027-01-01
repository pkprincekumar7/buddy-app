// The sign-in screen's guess at the person's country (docs/cognito-auth-plan.md 4.1), which
// they confirm or change: from the device's time zone first, which names one country for
// most zones, then from a language tag's region (`en-IN`), which many devices leave at
// `en-US` wherever they are. Only a country the app serves is guessed. A guess is where the
// device is set, not where the account is: a traveller's is wrong, so it never signs anyone
// in on its own. A copy of the web's (frontend/src/lib/countryGuess.ts); only the device read
// differs: React Native has no navigator.languages, so the language is Intl's.

import { locationHint } from '@/lib/locationHint';
import { countryOfTimeZone } from '@/lib/timeZoneCountry';

/** A language tag's region (`en-IN` → IN, `zh-Hant-TW` → TW), or `undefined` (`en`, `es-419`). */
function regionOf(locale: string): string | undefined {
  const parts = locale.split(/[-_]/);
  const region = parts[parts[1]?.length === 4 ? 2 : 1]; // after the language and any script
  return region && /^[A-Za-z]{2}$/.test(region) ? region : undefined;
}

const served = (code: string | undefined): string | undefined =>
  code && locationHint(code) ? code.toUpperCase() : undefined;

/** The served country these settings point to, or `undefined`. */
export function guessCountry(
  timeZone: string | undefined,
  locales: readonly string[],
): string | undefined {
  const fromZone = served(timeZone ? countryOfTimeZone(timeZone) : undefined);
  if (fromZone) return fromZone;
  for (const locale of locales) {
    const region = served(regionOf(locale));
    if (region) return region;
  }
  return undefined;
}

/** This device's guess: its time zone, then its language. */
export function deviceCountryGuess(): string | undefined {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions();
    return guessCountry(timeZone, locale ? [locale] : []);
  } catch {
    return undefined; // no Intl: no guess, the picker starts empty
  }
}
