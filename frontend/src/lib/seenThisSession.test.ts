import { afterEach, describe, expect, it, vi } from 'vitest';
import { markSeenThisSession, seenThisSession } from './seenThisSession';

// What has played once in this tab (lib/seenThisSession.ts): remembered in sessionStorage,
// and everything plays each time when storage can't be used.

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('seenThisSession', () => {
  it('remembers each key on its own, once', () => {
    expect(seenThisSession('splash:/GrowthAreas/c1')).toBe(false);
    markSeenThisSession('splash:/GrowthAreas/c1');
    markSeenThisSession('splash:/GrowthAreas/c1');
    expect(seenThisSession('splash:/GrowthAreas/c1')).toBe(true);
    expect(seenThisSession('splash:/GrowthAreas/c2')).toBe(false);
    expect(JSON.parse(sessionStorage.getItem('superpower.seen') ?? '[]')).toEqual([
      'splash:/GrowthAreas/c1',
    ]);
  });

  it('ignores a stored value that is not a list of keys', () => {
    sessionStorage.setItem('superpower.seen', '{"not":"a list"}');
    expect(seenThisSession('hub:c1')).toBe(false);
    sessionStorage.setItem('superpower.seen', '["hub:c1", 7]');
    expect(seenThisSession('hub:c1')).toBe(true);
    sessionStorage.setItem('superpower.seen', 'not json');
    expect(seenThisSession('hub:c1')).toBe(false);
  });

  it('with storage refused, nothing is remembered and nothing throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('blocked', 'SecurityError');
    });
    expect(() => markSeenThisSession('hub:c1')).not.toThrow();
    expect(seenThisSession('hub:c1')).toBe(false);
  });
});
