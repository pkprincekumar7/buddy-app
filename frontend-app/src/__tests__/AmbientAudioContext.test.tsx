import React from 'react';
import { AppState } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';
import { createVideoPlayer } from 'expo-video';

let mockPath = '/PersonalityJourney/c1';
let mockTts = true;
let mockAuthed = true;
jest.mock('@/lib/router', () => ({
  useLocation: () => ({ pathname: mockPath, search: '', state: null }),
}));
jest.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: mockAuthed }),
}));
jest.mock('@/lib/TtsContext', () => ({
  useTts: () => ({ ttsEnabled: mockTts }),
}));

import {
  AmbientAudioProvider,
  useAmbientAudio,
} from '@/lib/AmbientAudioContext';

type Player = {
  play: jest.Mock;
  pause: jest.Mock;
  release: jest.Mock;
  volume: number;
  loop: boolean;
  audioMixingMode?: string;
};
const create = createVideoPlayer as jest.Mock;
const player = () => create.mock.results.at(-1)?.value as Player;

let appStateChange: (state: string) => void = () => {};
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <AmbientAudioProvider>{children}</AmbientAudioProvider>
);
const setup = () => renderHook(() => useAmbientAudio(), { wrapper });

beforeEach(() => {
  mockPath = '/PersonalityJourney/c1';
  mockTts = true;
  mockAuthed = true;
  create.mockClear();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _: string,
    handler: (state: string) => void,
  ) => {
    appStateChange = handler;
    return { remove: jest.fn() };
  }) as never);
});
afterEach(() => {
  jest.useRealTimers();
});

describe('AmbientAudioContext', () => {
  it('throws outside the provider', () => {
    expect(() => renderHook(() => useAmbientAudio())).toThrow(
      'useAmbientAudio must be used within an AmbientAudioProvider',
    );
  });

  it('loops quietly on the journey pages, mixed with other audio', () => {
    setup();
    expect(create).toHaveBeenCalledTimes(1);
    expect(player().play).toHaveBeenCalled();
    expect(player()).toEqual(
      expect.objectContaining({
        loop: true,
        volume: 0.5,
        audioMixingMode: 'mixWithOthers',
      }),
    );
  });

  it('keeps one player across journey pages, and pauses outside them', () => {
    const { rerender } = setup();
    mockPath = '/GrowthAreas/c1';
    rerender({});
    expect(create).toHaveBeenCalledTimes(1);
    mockPath = '/Home';
    rerender({});
    expect(player().pause).toHaveBeenCalled();
    mockPath = '/Connect/c1';
    rerender({});
    expect(create).toHaveBeenCalledTimes(1);
    expect(player().play).toHaveBeenCalledTimes(2);
  });

  it('never starts outside the journey, with voice off, or signed out', () => {
    mockPath = '/Home';
    setup();
    mockPath = '/LifePathway/c1';
    mockTts = false;
    setup();
    mockTts = true;
    mockAuthed = false;
    setup();
    expect(create).not.toHaveBeenCalled();
  });

  it('pauses in the background and while suppressed', () => {
    const { result } = setup();
    act(() => appStateChange('background'));
    expect(player().pause).toHaveBeenCalledTimes(1);
    act(() => appStateChange('active'));
    expect(player().play).toHaveBeenCalledTimes(2);
    act(() => result.current.setSuppressed(true));
    expect(player().pause).toHaveBeenCalledTimes(2);
  });

  it('ducks the volume in steps', () => {
    jest.useFakeTimers();
    const { result } = setup();
    act(() => result.current.duck(0.1, 1200));
    act(() => {
      jest.advanceTimersByTime(600);
    });
    expect(player().volume).toBeCloseTo(0.3);
    act(() => {
      jest.advanceTimersByTime(600);
    });
    expect(player().volume).toBeCloseTo(0.1);
  });

  it('ducking with no player yet does nothing', () => {
    mockPath = '/Home';
    const { result } = setup();
    expect(() => result.current.duck(0, 100)).not.toThrow();
  });

  it('releases the player when it goes away', () => {
    const { unmount } = setup();
    const p = player();
    unmount();
    expect(p.release).toHaveBeenCalled();
  });
});
