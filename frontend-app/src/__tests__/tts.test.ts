const mockSpeak = jest.fn();
jest.mock('@mhpdev/react-native-speech', () => ({
  __esModule: true,
  default: {
    stop: jest.fn(() => Promise.resolve()),
    configure: jest.fn(),
    speak: (...args: unknown[]) => mockSpeak(...args),
    onFinish: jest.fn(() => ({ remove: jest.fn() })),
    onStopped: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

import { speakText } from '@/lib/tts';

describe('speakText', () => {
  it('still calls onDone when speak() rejects', async () => {
    // The failure is logged; keep it out of the test output.
    // console.warn is jest.setup.ts's spy, shared by the file: clear its earlier calls.
    const warn = jest.spyOn(console, 'warn');
    warn.mockClear().mockImplementationOnce(() => {});
    mockSpeak.mockReturnValueOnce(Promise.reject(new Error('no voice')));
    const onDone = jest.fn();
    speakText('hello', { onDone });
    await new Promise<void>(resolve => setImmediate(() => resolve()));
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[tts] speak failed:', expect.any(Error));
  });
});
