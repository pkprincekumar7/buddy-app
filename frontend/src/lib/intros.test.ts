import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Which intros have played (lib/intros.ts): the server's answer, this tab's memory of it, a
// save that failed sent again, and a read that fails letting the intros play.

const api = vi.hoisted(() => ({ intros: vi.fn(), markIntro: vi.fn() }));
vi.mock('@/api/children', () => ({ children: api }));

import { forgetIntros, introState, loadIntros, markIntro, markIntroHere } from './intros';

beforeEach(() => {
  forgetIntros();
  sessionStorage.clear();
  api.intros.mockReset();
  api.markIntro.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('intros', () => {
  it("is unknown until the server answers, then the server's answer, read once", async () => {
    api.intros.mockResolvedValue(['grow']);
    expect(introState('c1', 'grow')).toBeUndefined();
    await Promise.all([loadIntros('c1'), loadIntros('c1')]);
    expect(api.intros).toHaveBeenCalledTimes(1);
    expect(introState('c1', 'grow')).toBe(true);
    expect(introState('c1', 'transform')).toBe(false);
    await loadIntros('c1');
    expect(api.intros).toHaveBeenCalledTimes(1);
    expect(introState('c2', 'grow')).toBeUndefined();
  });

  it('a done intro is known here at once, and saved on the server', async () => {
    api.intros.mockResolvedValue([]);
    api.markIntro.mockResolvedValue(['circles']);
    await loadIntros('c1');
    markIntro('c1', 'circles');
    expect(introState('c1', 'circles')).toBe(true);
    expect(api.markIntro).toHaveBeenCalledWith('c1', 'circles');
    // Known before any answer from the server too: this tab remembers it.
    forgetIntros();
    expect(introState('c1', 'circles')).toBe(true);
  });

  it('one that would not load is remembered in this tab only', () => {
    markIntroHere('c1', 'grow');
    expect(introState('c1', 'grow')).toBe(true);
    expect(api.markIntro).not.toHaveBeenCalled();
  });

  it('a save that fails is sent again the next time the intros are read', async () => {
    api.markIntro.mockRejectedValueOnce(new Error('offline'));
    markIntro('c1', 'kids_grow');
    await vi.waitFor(() => expect(api.markIntro).toHaveBeenCalledTimes(1));
    // A new page load: the server doesn't have it yet, so it's sent again.
    forgetIntros();
    api.intros.mockResolvedValue([]);
    api.markIntro.mockResolvedValue(['kids_grow']);
    await loadIntros('c1');
    await vi.waitFor(() => expect(api.markIntro).toHaveBeenCalledTimes(2));
    expect(api.markIntro).toHaveBeenLastCalledWith('c1', 'kids_grow');
    // Once the server has it, it isn't sent again.
    forgetIntros();
    api.intros.mockResolvedValue(['kids_grow']);
    await loadIntros('c1');
    expect(api.markIntro).toHaveBeenCalledTimes(2);
  });

  it('a read that fails counts as nothing seen, so the intros play', async () => {
    api.intros.mockRejectedValue(new Error('down'));
    expect([...(await loadIntros('c1'))]).toEqual([]);
    // Not remembered as an answer: the next read asks again.
    api.intros.mockResolvedValue(['grow']);
    await loadIntros('c1');
    expect(introState('c1', 'grow')).toBe(true);
  });
});
