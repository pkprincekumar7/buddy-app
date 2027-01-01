// The sign-in screen's guess at the country, as the web's frontend/src/lib/countryGuess.test.ts.

import { deviceCountryGuess, guessCountry } from '@/lib/countryGuess';
import { countryOfTimeZone } from '@/lib/timeZoneCountry';

describe('guessCountry', () => {
  it("takes the time zone's country first", () => {
    expect(guessCountry('Asia/Kolkata', ['en-US'])).toBe('IN');
    expect(guessCountry('Europe/Berlin', [])).toBe('DE');
  });

  it('knows the old names browsers still report', () => {
    expect(guessCountry('Asia/Calcutta', [])).toBe('IN');
    expect(guessCountry('Europe/Kiev', [])).toBe('UA');
  });

  it("falls back to a language's region", () => {
    expect(guessCountry('UTC', ['en', 'fr-FR'])).toBe('FR');
    expect(guessCountry(undefined, ['zh-Hant-TW'])).toBe('TW');
    expect(guessCountry(undefined, ['pt_BR'])).toBe('BR');
  });

  it('guesses only a country the app serves', () => {
    expect(guessCountry('Europe/Moscow', ['ru-RU'])).toBeUndefined(); // blocked
    expect(guessCountry('Europe/Moscow', ['ru-RU', 'de-AT'])).toBe('AT');
    expect(guessCountry('Etc/UTC', ['en', 'es-419', 'x'])).toBeUndefined();
  });

  it("doesn't read the table's prototype", () => {
    expect(countryOfTimeZone('constructor')).toBeUndefined();
    expect(guessCountry('toString', [])).toBeUndefined();
  });
});

describe('deviceCountryGuess', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("reads the device's time zone and language", () => {
    jest
      .spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({
        ...new Intl.DateTimeFormat().resolvedOptions(),
        timeZone: 'Etc/UTC',
        locale: 'en-GB',
      });
    expect(deviceCountryGuess()).toBe('GB');
  });

  it('guesses nothing when Intl throws', () => {
    jest.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('no Intl');
    });
    expect(deviceCountryGuess()).toBeUndefined();
  });
});
