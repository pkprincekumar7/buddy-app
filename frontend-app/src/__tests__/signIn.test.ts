import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiError } from '@/api/errors';
import { parsePools } from '@/lib/env';
import {
  initialChoice,
  knownLocation,
  locationOf,
  rememberChoice,
  rememberedChoice,
  signInErrorMessage,
} from '@/lib/signIn';

// The sign-in screen's choice and messages (docs/cognito-auth-plan.md 4.1), as the web's
// frontend/src/lib/signIn.test.ts, and the pools built into the build.

beforeEach(async () => {
  await AsyncStorage.removeItem('superpower.signin');
});

describe('the location of a country', () => {
  it('is its location for a served country, nothing for any other', () => {
    expect(locationOf('IN')).toBe('in');
    expect(locationOf('FR')).toBe('eu');
    expect(locationOf('ZZ')).toBeUndefined();
  });
});

describe('knownLocation', () => {
  it('keeps a location the app has', () => {
    expect(knownLocation('eu')).toBe('eu');
  });

  it.each([null, undefined, '', 'EU', 'mars', 'FR'])('drops %j', value => {
    expect(knownLocation(value)).toBeUndefined();
  });
});

describe('initialChoice', () => {
  const india = { country: 'IN', location: 'in' };

  it("an invitation's location wins over the country remembered elsewhere", () => {
    expect(initialChoice(india, 'eu', 'DE')).toEqual({
      country: 'DE',
      choosing: false,
    });
  });

  it('with an invitation, a remembered country there comes first', () => {
    expect(
      initialChoice({ country: 'FR', location: 'eu' }, 'eu', 'DE'),
    ).toEqual({
      country: 'FR',
      choosing: false,
    });
  });

  it("with an invitation, a location's only country needs no guess", () => {
    expect(initialChoice(null, 'in', 'US')).toEqual({
      country: 'IN',
      choosing: false,
    });
  });

  it('with an invitation and a guess elsewhere, the picker opens empty', () => {
    expect(initialChoice(null, 'eu', 'US')).toEqual({
      country: '',
      choosing: true,
    });
    expect(initialChoice(null, 'eu', undefined)).toEqual({
      country: '',
      choosing: true,
    });
  });

  it('without one, the remembered country, else the picker on the guess', () => {
    expect(initialChoice(india, undefined, 'DE')).toEqual({
      country: 'IN',
      choosing: false,
    });
    expect(initialChoice(null, undefined, 'DE')).toEqual({
      country: 'DE',
      choosing: true,
    });
    expect(initialChoice(null, undefined, 'RU')).toEqual({
      country: '',
      choosing: true,
    });
    expect(initialChoice(null, undefined, undefined)).toEqual({
      country: '',
      choosing: true,
    });
  });
});

describe('the remembered choice', () => {
  it('is nothing at first, then the country chosen with its location', async () => {
    expect(await rememberedChoice()).toBeNull();
    await rememberChoice('DE');
    expect(await rememberedChoice()).toEqual({ country: 'DE', location: 'eu' });
  });

  it('is nothing when what was kept is broken or no longer served', async () => {
    for (const raw of [
      '{not json',
      '"DE"',
      '{"country": 7}',
      '{"country": "ZZ"}',
    ]) {
      await AsyncStorage.setItem('superpower.signin', raw);
      expect(await rememberedChoice()).toBeNull();
    }
  });

  it("doesn't fail when storage does", async () => {
    (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(
      new Error('full'),
    );
    await expect(rememberChoice('IN')).resolves.toBeUndefined();
    (AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(
      new Error('locked'),
    );
    expect(await rememberedChoice()).toBeNull();
  });
});

describe('what a failed sign-in says', () => {
  it('names a cancellation, a region the build lacks and a wrong password', () => {
    expect(
      signInErrorMessage(
        Object.assign(new Error('x'), { name: 'UserCancelledException' }),
      ),
    ).toBe('Sign-in was cancelled.');
    expect(
      signInErrorMessage(new ApiError(422, { code: 'unknown_location' })),
    ).toMatch(/region isn't available/);
    expect(
      signInErrorMessage(new ApiError(401, { code: 'invalid_credentials' })),
    ).toBe('Invalid email or password.');
    expect(signInErrorMessage(new ApiError(500, 'boom'))).toMatch(
      /country you signed up with/,
    );
    expect(signInErrorMessage(new Error('boom'))).toMatch(
      /country you signed up with/,
    );
  });
});

describe('the pools built into the build', () => {
  it('keeps each complete entry and leaves the rest out', () => {
    expect(
      parsePools(
        'in,p,c,d; eu,p,,d;us;me,p;br,p,c,d,extra;apac , p2 , c2 , d2',
      ),
    ).toEqual({
      in: { user_pool_id: 'p', client_id: 'c', domain: 'd' },
      apac: { user_pool_id: 'p2', client_id: 'c2', domain: 'd2' },
    });
    expect(parsePools(undefined)).toEqual({});
    expect(parsePools('')).toEqual({});
    expect(parsePools('{"in":{}}')).toEqual({});
  });
});
