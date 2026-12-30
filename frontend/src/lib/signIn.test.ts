import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  locationOf,
  rememberedChoice,
  signInErrorMessage,
  startSignIn,
  takeReturnPath,
} from './signIn';

describe('locationOf', () => {
  it('gives the location a served country signs in to', () => {
    expect(locationOf('FR')).toBe('eu');
    expect(locationOf('IN')).toBe('in');
  });

  it.each(['RU', 'ZZ', '', 'fr'])('gives nothing for %j', (code) => {
    expect(locationOf(code)).toBeUndefined();
  });
});

describe('startSignIn', () => {
  const assign = vi.fn();

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal('location', { ...window.location, assign });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    assign.mockReset();
  });

  it("remembers the country and opens its location's sign-in", () => {
    startSignIn('FR', '/Observations/c1');
    expect(assign).toHaveBeenCalledWith('/auth/signin?location=eu');
    expect(rememberedChoice()).toEqual({ country: 'FR', location: 'eu' });
    expect(takeReturnPath()).toBe('/Observations/c1');
    expect(takeReturnPath()).toBeNull(); // once
  });

  it('forgets an older return path when given none', () => {
    sessionStorage.setItem('superpower.signin.return', '/Old');
    startSignIn('IN');
    expect(takeReturnPath()).toBeNull();
  });

  it('does nothing for a country the app does not serve', () => {
    startSignIn('RU');
    expect(assign).not.toHaveBeenCalled();
    expect(rememberedChoice()).toBeNull();
  });

  it('ignores a remembered value that is not a served country', () => {
    localStorage.setItem('superpower.signin', JSON.stringify({ country: 'RU' }));
    expect(rememberedChoice()).toBeNull();
    localStorage.setItem('superpower.signin', '{not json');
    expect(rememberedChoice()).toBeNull();
  });
});

describe('signInErrorMessage', () => {
  it('says nothing without an error', () => {
    expect(signInErrorMessage(null)).toBeNull();
  });

  it.each([
    ['cancelled', 'Sign-in was cancelled.'],
    ['unknown_location', "That region isn't available. Choose your country again."],
    ['signin_failed', "Sign-in didn't work. Make sure you chose the country you signed up with."],
    ['something_new', "Sign-in didn't work. Make sure you chose the country you signed up with."],
  ])('explains %s', (code, message) => {
    expect(signInErrorMessage(code)).toBe(message);
  });
});
