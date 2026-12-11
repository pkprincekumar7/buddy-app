import { Alert } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';

// An event bus standing in for the native recognizer's global events.
const mockListeners = new Map<string, Set<(e: unknown) => void>>();
const mockModule = {
  requestPermissionsAsync: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
  abort: jest.fn(),
};
jest.mock('expo-speech-recognition', () => {
  const { useEffect, useRef } =
    jest.requireActual<typeof import('react')>('react');
  return {
    get ExpoSpeechRecognitionModule() {
      return mockModule;
    },
    useSpeechRecognitionEvent: (
      name: string,
      handler: (e: unknown) => void,
    ) => {
      const ref = useRef(handler);
      ref.current = handler;
      useEffect(() => {
        const listener = (e: unknown) => ref.current(e);
        const set = mockListeners.get(name) ?? new Set();
        set.add(listener);
        mockListeners.set(name, set);
        return () => {
          set.delete(listener);
        };
      }, [name]);
    },
  };
});
const mockToastError = jest.fn();
jest.mock('@/lib/toast', () => ({
  toast: { error: (...a: unknown[]) => mockToastError(...a) },
}));

import { useVoiceRecognition } from '@/hooks/useVoiceRecognition';

const emit = (name: string, event: unknown = {}) =>
  act(() => mockListeners.get(name)?.forEach(l => l(event)));

function setup(
  options: Partial<Parameters<typeof useVoiceRecognition>[0]> = {},
) {
  const onTranscript = jest.fn();
  const rendered = renderHook(() =>
    useVoiceRecognition({ onTranscript, ...options }),
  );
  return { onTranscript, ...rendered };
}

/** Starts a session and has the recognizer report it started. */
async function startSession(result: {
  current: ReturnType<typeof useVoiceRecognition>;
}) {
  await act(async () => result.current.start());
  emit('start');
}

let alert: jest.SpyInstance;
beforeEach(() => {
  mockListeners.clear();
  Object.values(mockModule).forEach(f => f.mockReset());
  mockModule.requestPermissionsAsync.mockResolvedValue({ granted: true });
  mockToastError.mockReset();
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});
afterEach(() => alert.mockRestore());

describe('useVoiceRecognition', () => {
  it('records, hands over the final transcript, and stops', async () => {
    const onPartialTranscript = jest.fn();
    const { result, onTranscript } = setup({ onPartialTranscript });
    await startSession(result);
    expect(mockModule.start).toHaveBeenCalledWith({
      lang: 'en-US',
      interimResults: true,
    });
    expect(result.current.isRecording).toBe(true);
    expect(result.current.isPending).toBe(false);

    emit('result', { isFinal: false, results: [{ transcript: 'hel' }] });
    emit('result', { isFinal: false, results: [] });
    expect(onPartialTranscript).toHaveBeenCalledTimes(1);
    emit('result', { isFinal: true, results: [{ transcript: 'hello' }] });
    expect(onTranscript).toHaveBeenCalledWith('hello');

    act(() => result.current.toggle());
    expect(mockModule.stop).toHaveBeenCalled();
    expect(result.current.isRecording).toBe(false);
    emit('end');
    expect(result.current.isRecording).toBe(false);
  });

  it('asks for no interim results without a partial handler, and says when nothing was heard', async () => {
    const { result } = setup();
    await startSession(result);
    expect(mockModule.start).toHaveBeenCalledWith({
      lang: 'en-US',
      interimResults: false,
    });
    emit('result', { isFinal: true, results: [{ transcript: '' }] });
    expect(mockToastError).toHaveBeenCalledWith(
      'No speech detected. Please try again.',
    );
  });

  it('toggle starts when idle', async () => {
    const { result } = setup();
    await act(async () => result.current.toggle());
    expect(mockModule.start).toHaveBeenCalled();
  });

  it('reports a controlled recording state', async () => {
    const setIsRecording = jest.fn();
    const { result } = setup({ isRecording: false, setIsRecording });
    await startSession(result);
    expect(setIsRecording).toHaveBeenLastCalledWith(true);
    expect(result.current.isRecording).toBe(false); // the caller's value
  });

  it('explains a refused microphone', async () => {
    mockModule.requestPermissionsAsync.mockResolvedValue({ granted: false });
    const { result } = setup();
    await act(async () => result.current.start());
    expect(alert).toHaveBeenCalledWith('Microphone access', expect.any(String));
    expect(mockModule.start).not.toHaveBeenCalled();
  });

  it('says so when the recognizer cannot start', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockModule.start.mockImplementation(() => {
      throw new Error('busy');
    });
    const { result } = setup();
    await act(async () => result.current.start());
    expect(mockToastError).toHaveBeenCalledWith(
      'Could not start voice input. Please try again.',
    );
    warn.mockRestore();
  });

  it.each([
    [
      'not-allowed',
      'Microphone access was denied. Please allow mic access and try again.',
    ],
    [
      'network',
      'Speech recognition needs a network connection. Please try again.',
    ],
    ['no-speech', 'No speech detected. Please try again.'],
    ['audio-capture', 'Speech recognition failed. Please try again.'],
  ])('a %s error stops and says why', async (error, message) => {
    const { result } = setup();
    await startSession(result);
    emit('error', { error });
    expect(result.current.isRecording).toBe(false);
    expect(mockToastError).toHaveBeenCalledWith(message);
  });

  it('an aborted session says nothing', async () => {
    const { result } = setup();
    await startSession(result);
    emit('error', { error: 'aborted' });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('a second tap while opening aborts instead of starting twice', async () => {
    let grant: (v: { granted: boolean }) => void = () => {};
    mockModule.requestPermissionsAsync.mockReturnValue(
      new Promise(r => (grant = r)),
    );
    const { result } = setup();
    let starting: Promise<void> = Promise.resolve();
    act(() => {
      starting = result.current.start();
    });
    await act(async () => result.current.start()); // ignored while opening
    act(() => result.current.toggle()); // stops it
    await act(async () => {
      grant({ granted: true });
      await starting;
    });
    expect(mockModule.start).not.toHaveBeenCalled();
    expect(mockModule.requestPermissionsAsync).toHaveBeenCalledTimes(1);
  });

  it('stopping before the recognizer reports it started aborts the half-open session', async () => {
    const { result } = setup();
    await act(async () => result.current.start());
    act(() => result.current.stop());
    expect(mockModule.abort).toHaveBeenCalled();
    expect(mockModule.stop).not.toHaveBeenCalled();
  });

  it('only the input that started the session hears it, and starting another takes over', async () => {
    const a = setup();
    const b = setup();
    await startSession(a.result);
    expect(b.result.current.isRecording).toBe(false);
    emit('result', { isFinal: true, results: [{ transcript: 'mine' }] });
    expect(a.onTranscript).toHaveBeenCalledWith('mine');
    expect(b.onTranscript).not.toHaveBeenCalled();

    await act(async () => b.result.current.start());
    expect(mockModule.abort).toHaveBeenCalledTimes(1);
  });

  it('aborts its own session when it goes away', async () => {
    const { result, unmount } = setup();
    await startSession(result);
    unmount();
    expect(mockModule.abort).toHaveBeenCalled();
  });

  it("doesn't open a session if it went away during the permission prompt", async () => {
    let grant: (v: { granted: boolean }) => void = () => {};
    mockModule.requestPermissionsAsync.mockReturnValue(
      new Promise(r => (grant = r)),
    );
    const { result, unmount } = setup();
    let starting: Promise<void> = Promise.resolve();
    act(() => {
      starting = result.current.start();
    });
    unmount();
    await act(async () => {
      grant({ granted: true });
      await starting;
    });
    expect(mockModule.start).not.toHaveBeenCalled();
  });
});
