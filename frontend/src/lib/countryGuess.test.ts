import { afterEach, describe, expect, it, vi } from 'vitest';
import { deviceCountryGuess, guessCountry } from './countryGuess';
import { countryOfTimeZone } from './timeZoneCountry';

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
    vi.restoreAllMocks();
  });

  it("reads the browser's time zone and languages", () => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      ...new Intl.DateTimeFormat().resolvedOptions(),
      timeZone: 'Etc/UTC',
    });
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-GB']);
    expect(deviceCountryGuess()).toBe('GB');
  });

  it('guesses nothing when Intl throws', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new Error('no Intl');
    });
    expect(deviceCountryGuess()).toBeUndefined();
  });
});
