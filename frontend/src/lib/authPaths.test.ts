import { describe, expect, it } from 'vitest';
import { afterSignIn, isPublicAuthPath, returnPathOf } from './authPaths';

describe('afterSignIn', () => {
  it('goes back to the page that sent you to sign in', () => {
    expect(afterSignIn({ from: '/Observations/c1' }, '/Home')).toBe('/Observations/c1');
    expect(afterSignIn({ from: '/GrowthMap/c1?q=focus#top' }, '/Home')).toBe(
      '/GrowthMap/c1?q=focus#top',
    );
  });

  it.each([
    ['no state', undefined],
    ['no page', {}],
    ['not a string', { from: 42 }],
    ['another site', { from: '//evil.example/x' }],
    ['a full address', { from: 'https://evil.example/' }],
    ['a backslash trick', { from: '/\\evil.example' }],
    ['the sign-in page', { from: '/Login' }],
    ['the sign-in page with a query', { from: '/Login?auth_error=x' }],
  ])('falls back to Home for %s', (_, state) => {
    expect(afterSignIn(state, '/Home')).toBe('/Home');
  });
});

describe('isPublicAuthPath', () => {
  it('is true only for the sign-in page', () => {
    expect(isPublicAuthPath('/Login')).toBe(true);
    expect(isPublicAuthPath('/Register')).toBe(false);
    expect(isPublicAuthPath('/Home')).toBe(false);
  });
});

describe('returnPathOf', () => {
  it("keeps the page's query and hash, but not the edge's auth_error", () => {
    expect(returnPathOf({ pathname: '/GrowthMap/c1', search: '?q=focus', hash: '#top' })).toBe(
      '/GrowthMap/c1?q=focus#top',
    );
    expect(
      returnPathOf({ pathname: '/Home', search: '?auth_error=signin_failed&x=1', hash: '' }),
    ).toBe('/Home?x=1');
    expect(returnPathOf({ pathname: '/Home', search: '?auth_error=x', hash: '' })).toBe('/Home');
  });
});
