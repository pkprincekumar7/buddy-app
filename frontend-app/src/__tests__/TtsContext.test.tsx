import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock('@/api/account', () => ({
  account: {
    preferences: {
      get: (...a: unknown[]) => mockGet(...a),
      patch: (...a: unknown[]) => mockPatch(...a),
    },
  },
}));
let mockAuthenticated = true;
let mockNeedsFirstRun = false;
jest.mock('@/lib/AuthContext', () => ({
  useAuth: () => ({
    isAuthenticated: mockAuthenticated,
    needsFirstRun: mockNeedsFirstRun,
  }),
}));

import { TtsProvider, useTts } from '@/lib/TtsContext';

const wrapper = ({ children }: { children: React.ReactNode }) => (
  <TtsProvider>{children}</TtsProvider>
);

let warn: jest.SpyInstance;
beforeEach(() => {
  mockAuthenticated = true;
  mockNeedsFirstRun = false;
  mockGet.mockReset().mockResolvedValue({ tts_enabled: false });
  mockPatch.mockReset().mockResolvedValue({});
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe('TtsContext', () => {
  it('throws outside the provider', () => {
    expect(() => renderHook(() => useTts())).toThrow(
      'useTts must be used within a TtsProvider',
    );
  });

  it('loads the saved preference once signed in', async () => {
    const { result } = renderHook(() => useTts(), { wrapper });
    expect(result.current.ttsEnabled).toBe(true);
    await waitFor(() => expect(result.current.ttsEnabled).toBe(false));
  });

  it('keeps voice on when the preference is missing or fails to load', async () => {
    mockGet.mockResolvedValueOnce({});
    const first = renderHook(() => useTts(), { wrapper });
    await act(async () => {});
    expect(first.result.current.ttsEnabled).toBe(true);

    mockGet.mockRejectedValueOnce(new Error('offline'));
    const second = renderHook(() => useTts(), { wrapper });
    await act(async () => {});
    expect(second.result.current.ttsEnabled).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      '[TtsContext] Could not load TTS preference:',
      expect.any(Error),
    );
  });

  it('is on, without asking, while signed out', async () => {
    mockAuthenticated = false;
    const { result } = renderHook(() => useTts(), { wrapper });
    await act(async () => {});
    expect(result.current.ttsEnabled).toBe(true);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('waits for the first-run step, then reads the preference', async () => {
    // The route refuses an account before the step (403 onboarding_required).
    mockNeedsFirstRun = true;
    const { result, rerender } = renderHook(() => useTts(), { wrapper });
    await act(async () => {});
    expect(mockGet).not.toHaveBeenCalled();
    expect(result.current.ttsEnabled).toBe(true);

    mockNeedsFirstRun = false;
    rerender({});
    await waitFor(() => expect(result.current.ttsEnabled).toBe(false));
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it('toggles and saves each change, keeping the toggle when the save fails', async () => {
    const { result } = renderHook(() => useTts(), { wrapper });
    await waitFor(() => expect(result.current.ttsEnabled).toBe(false));
    act(() => result.current.toggleTts());
    expect(result.current.ttsEnabled).toBe(true);
    expect(mockPatch).toHaveBeenLastCalledWith({ tts_enabled: true });

    mockPatch.mockRejectedValueOnce(new Error('offline'));
    await act(async () => result.current.toggleTts());
    expect(result.current.ttsEnabled).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      '[TtsContext] Could not persist TTS toggle:',
      expect.any(Error),
    );
  });

  it('signing out resets it to on', async () => {
    const { result, rerender } = renderHook(() => useTts(), { wrapper });
    await waitFor(() => expect(result.current.ttsEnabled).toBe(false));
    mockAuthenticated = false;
    rerender({});
    expect(result.current.ttsEnabled).toBe(true);
  });
});
