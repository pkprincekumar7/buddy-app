import React from 'react';
import {
  act,
  fireEvent,
  render,
  renderHook,
} from '@testing-library/react-native';
import { useEventListener } from 'expo';
import { useVideoPlayer } from 'expo-video';
import { children } from '@/api/children';
import StageSplash from '@/components/shared/StageSplash';
import { useStageSplash } from '@/hooks/useStageSplash';
import {
  forgetIntros,
  introState,
  loadIntros,
  markIntro,
  markIntroHere,
} from '@/lib/intros';

// Which intros are done (lib/intros.ts), the splash that asks before it plays
// (hooks/useStageSplash.ts), and the video's Skip button (StageSplash): each intro plays
// once per child, on any device, as the web app's do.

jest.mock('@/api/children', () => ({
  children: { intros: jest.fn(), markIntro: jest.fn() },
}));
let mockRouteState: unknown = null;
jest.mock('@/lib/router', () => ({
  useLocation: () => ({ state: mockRouteState }),
}));
jest.mock('@/lib/env', () => ({ env: { CDN_BASE_URL: 'https://cdn.test' } }));
jest.mock('@/lib/appBar', () => ({ useHideAppBar: () => {} }));
jest.mock('@/components/ui/portal', () => ({
  Portal: ({ children: kids }: { children: React.ReactNode }) => kids,
}));

const api = children as jest.Mocked<typeof children>;
const flush = () => act(async () => {});

beforeEach(() => {
  forgetIntros();
  mockRouteState = null;
  api.intros.mockReset();
  api.markIntro.mockReset();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('lib/intros', () => {
  it("is unknown until the server answers, then the server's answer, read once", async () => {
    api.intros.mockResolvedValue(['grow']);
    expect(introState('c1', 'grow')).toBeUndefined();
    await Promise.all([loadIntros('c1'), loadIntros('c1')]);
    expect(api.intros).toHaveBeenCalledTimes(1);
    expect(introState('c1', 'grow')).toBe(true);
    expect(introState('c1', 'transform')).toBe(false);
    expect(introState('c2', 'grow')).toBeUndefined();
  });

  it('a done intro is known at once, and saved on the server', async () => {
    api.intros.mockResolvedValue([]);
    api.markIntro.mockResolvedValue(['kids_grow']);
    await loadIntros('c1');
    markIntro('c1', 'kids_grow');
    expect(introState('c1', 'kids_grow')).toBe(true);
    expect(api.markIntro).toHaveBeenCalledWith('c1', 'kids_grow');
  });

  it('one that would not load is remembered here only', () => {
    markIntroHere('c1', 'grow');
    expect(introState('c1', 'grow')).toBe(true);
    expect(api.markIntro).not.toHaveBeenCalled();
  });

  it('a save that fails is sent again on the next read, until the server has it', async () => {
    api.intros.mockResolvedValue([]);
    await loadIntros('c1');
    api.markIntro.mockRejectedValueOnce(new Error('offline'));
    markIntro('c1', 'transform');
    await flush();
    api.markIntro.mockResolvedValue(['transform']);
    await loadIntros('c1');
    await flush();
    expect(api.markIntro).toHaveBeenCalledTimes(2);
    await loadIntros('c1');
    await flush();
    expect(api.markIntro).toHaveBeenCalledTimes(2);
  });

  it('a read that fails counts as nothing done, and the next read asks again', async () => {
    api.intros.mockRejectedValueOnce(new Error('down'));
    expect([...(await loadIntros('c1'))]).toEqual([]);
    api.intros.mockResolvedValue(['grow']);
    await loadIntros('c1');
    expect(introState('c1', 'grow')).toBe(true);
  });
});

describe('useStageSplash', () => {
  const grow = { childId: 'c1', key: 'grow' as const };

  it('waits for the answer, then plays one not done; ended, it is saved and hidden', async () => {
    let answer: (seen: never[]) => void = () => {};
    api.intros.mockReturnValue(new Promise(resolve => (answer = resolve)));
    api.markIntro.mockResolvedValue(['grow']);
    const { result } = renderHook(() => useStageSplash(0, grow));
    expect(result.current[0]).toBe(true);
    expect(result.current[2]).toBe(true); // waiting: backdrop only
    await act(async () => answer([]));
    expect(result.current[2]).toBe(false);
    expect(result.current[0]).toBe(true);
    jest.useFakeTimers();
    act(() => result.current[1]('ended'));
    act(() => jest.runAllTimers());
    expect(result.current[0]).toBe(false);
    expect(api.markIntro).toHaveBeenCalledWith('c1', 'grow');
  });

  it('one done on another device shows the screen at once', async () => {
    api.intros.mockResolvedValue(['grow']);
    const { result } = renderHook(() => useStageSplash(0, grow));
    await flush();
    expect(result.current[0]).toBe(false);
    expect(result.current[2]).toBe(false);
  });

  it('skipped, it is saved and hidden at once; failed, it is not saved', async () => {
    api.intros.mockResolvedValue([]);
    api.markIntro.mockResolvedValue(['grow']);
    const skipped = renderHook(() => useStageSplash(5000, grow));
    await flush();
    act(() => skipped.result.current[1]('skipped'));
    expect(skipped.result.current[0]).toBe(false);
    expect(api.markIntro).toHaveBeenCalledTimes(1);

    const failed = renderHook(() =>
      useStageSplash(0, { childId: 'c2', key: 'transform' }),
    );
    await flush();
    jest.useFakeTimers();
    act(() => failed.result.current[1]('failed'));
    act(() => jest.runAllTimers());
    expect(failed.result.current[0]).toBe(false);
    expect(api.markIntro).toHaveBeenCalledTimes(1);
    expect(introState('c2', 'transform')).toBe(true);
  });

  it("if the answer doesn't come, it plays anyway", () => {
    jest.useFakeTimers();
    api.intros.mockReturnValue(new Promise(() => {}));
    const { result } = renderHook(() => useStageSplash(0, grow));
    expect(result.current[2]).toBe(true);
    act(() => jest.advanceTimersByTime(2000));
    expect(result.current[2]).toBe(false);
    expect(result.current[0]).toBe(true);
  });

  it('reached by Back, or with no intro, it behaves as before', () => {
    mockRouteState = { fromBack: true };
    expect(renderHook(() => useStageSplash(0, grow)).result.current[0]).toBe(
      false,
    );
    mockRouteState = null;
    const plain = renderHook(() => useStageSplash(0)).result.current;
    expect(plain[0]).toBe(true);
    expect(plain[2]).toBe(false);
    expect(api.intros).not.toHaveBeenCalled();
  });
});

describe('StageSplash', () => {
  type Handler = (event: Record<string, unknown>) => void;
  const listeners = new Map<string, Handler>();
  const player = { play: jest.fn(), pause: jest.fn() };

  beforeEach(() => {
    listeners.clear();
    (useVideoPlayer as jest.Mock).mockReturnValue(player);
    (useEventListener as jest.Mock).mockImplementation(
      (_player: unknown, name: string, handler: Handler) =>
        listeners.set(name, handler),
    );
  });

  it('waiting, no video starts', () => {
    const screen = render(
      <StageSplash stage={7} waiting onReady={jest.fn()} />,
    );
    expect(screen.UNSAFE_queryAllByType('VideoView' as never)).toHaveLength(0);
  });

  it('Skip shows a moment after the video plays, and ends it as skipped', () => {
    jest.useFakeTimers();
    const onReady = jest.fn();
    const screen = render(<StageSplash stage={7} onReady={onReady} />);
    expect(screen.queryByLabelText('Skip video')).toBeNull();
    act(() => listeners.get('playingChange')?.({ isPlaying: true }));
    expect(screen.queryByLabelText('Skip video')).toBeNull();
    act(() => jest.advanceTimersByTime(1000));
    fireEvent.press(screen.getByLabelText('Skip video'));
    expect(player.pause).toHaveBeenCalled();
    expect(onReady).toHaveBeenCalledWith('skipped');
  });

  it('says how the video ended: to the end, or failing to load', () => {
    const ended = jest.fn();
    render(<StageSplash stage={7} onReady={ended} />);
    act(() => listeners.get('playToEnd')?.({}));
    expect(ended).toHaveBeenCalledWith('ended');
    const failed = jest.fn();
    render(<StageSplash stage={4} onReady={failed} />);
    act(() => listeners.get('statusChange')?.({ status: 'error' }));
    expect(failed).toHaveBeenCalledWith('failed');
  });

  it('sets the player to play once, unmuted', () => {
    const p = { loop: true, muted: true, play: jest.fn() };
    (useVideoPlayer as jest.Mock).mockImplementation(
      (_uri: string, setup: (p: unknown) => void) => {
        setup(p);
        return player;
      },
    );
    render(<StageSplash stage={1} />);
    expect(p).toMatchObject({ loop: false, muted: false });
    expect(p.play).toHaveBeenCalled();
  });

  it('the portal moves on 3 s after it shows, once', () => {
    jest.useFakeTimers();
    const onReady = jest.fn();
    render(<StageSplash stage={2} portal onReady={onReady} />);
    act(() => listeners.get('playingChange')?.({ isPlaying: false }));
    act(() => jest.advanceTimersByTime(3000));
    expect(onReady).not.toHaveBeenCalled();
    act(() => listeners.get('playingChange')?.({ isPlaying: true }));
    act(() => jest.advanceTimersByTime(3000));
    act(() => listeners.get('playToEnd')?.({}));
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith('ended');
  });

  it('an image stage is ready once it loads, or fails to', () => {
    const onReady = jest.fn();
    const screen = render(<StageSplash stage={3} onReady={onReady} />);
    const image = screen.getByLabelText('Stage 3');
    expect(image.props.source.uri).toBe(
      'https://cdn.test/app-assets/avatars/stage-03-dark.png',
    );
    fireEvent(image, 'load');
    fireEvent(image, 'error');
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith('ended');
  });
});
