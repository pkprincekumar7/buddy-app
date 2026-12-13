import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Keyboard, Platform } from 'react-native';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const mockDraft = jest.fn();
jest.mock('@/api/onboarding', () => ({
  onboarding: { draft: (...a: unknown[]) => mockDraft(...a) },
}));
let mockTtsEnabled = false;
jest.mock('@/lib/TtsContext', () => ({
  useTts: () => ({ ttsEnabled: mockTtsEnabled }),
}));
const mockSpeak = jest.fn();
const mockStop = jest.fn();
jest.mock('@/lib/tts', () => ({
  speakText: (...a: unknown[]) => mockSpeak(...a),
  stopSpeech: (...a: unknown[]) => mockStop(...a),
}));
// Visual only: the orb's animation and the full-screen intro image.
jest.mock(
  '@/components/onboarding/conversational/AnimatedOrb',
  () => () => null,
);
jest.mock('@/components/onboarding/conversational/IntroOverlays', () => ({
  IvyIntroOverlay: () => null,
}));

import ConversationalOnboarding from '@/components/onboarding/ConversationalOnboarding';
import ChatInputBar from '@/components/shared/ChatInputBar';

const IVY_MSG =
  "Hi, I am Ivy. Let's transform your child to their superpower personality.";
const parent = { profile: { first_name: 'Priya' } } as never;

const CHILD = { name: 'Arjun', age: 10, gender: 'Male', school: 'Oak' };
const ANSWERS = {
  strengths: ['Kind', 'Brave'],
  hobbies: ['Chess'],
  thinking_pattern: 'Visual',
  communication_style: 'Talkative',
  energy_level: 'Calm and composed',
  social_behaviour: 'Friendly',
  emotional_behaviour: 'Calm',
};

type Props = Partial<React.ComponentProps<typeof ConversationalOnboarding>>;

async function setup(props: Props = {}) {
  const onComplete = jest.fn();
  const utils = render(
    <ConversationalOnboarding
      user={parent}
      activeChildId="c1"
      onComplete={onComplete}
      {...props}
    />,
  );
  // The saved answers load.
  await act(async () => {});
  return { onComplete, ...utils };
}

/** Past the 600 ms before the next question. */
async function nextQuestion() {
  await act(async () => {
    jest.advanceTimersByTime(700);
  });
}

async function type(text: string) {
  fireEvent.changeText(screen.getByLabelText(/^e\.g\./), text);
  fireEvent.press(screen.getByLabelText('Send'));
  await nextQuestion();
}

async function pick(option: string) {
  fireEvent.press(screen.getByLabelText(option));
  await nextQuestion();
}

const question = () => screen.getByRole('header').props.children as string;

beforeEach(() => {
  jest.useFakeTimers();
  mockTtsEnabled = false;
  mockDraft.mockReset().mockResolvedValue({});
  mockSpeak.mockReset();
  mockStop.mockReset();
});
afterEach(() => {
  jest.useRealTimers();
});

describe('ConversationalOnboarding', () => {
  it('greets the parent and asks the first question about the child', async () => {
    mockDraft.mockResolvedValue(CHILD);
    await setup();
    expect(mockDraft).toHaveBeenCalledWith('c1');
    expect(screen.getByText('Hello Priya!')).toBeTruthy();
    expect(question()).toContain("Let's now explore what makes Arjun unique.");
  });

  it('calls a parent with no name "there", and a child with none "your child"', async () => {
    await setup({ user: null, activeChildId: undefined });
    expect(mockDraft).not.toHaveBeenCalled();
    expect(screen.getByText('Hello there!')).toBeTruthy();
    expect(question()).toContain('what makes your child unique');
  });

  it('waits for the page before loading the answers', async () => {
    await setup({ resumeHydrationReady: false });
    expect(mockDraft).not.toHaveBeenCalled();
    expect(screen.queryByRole('header')?.props.children ?? null).toBeNull();
  });

  it('runs the whole chat and hands over the answers', async () => {
    mockDraft.mockResolvedValue(CHILD);
    const { onComplete } = await setup();

    // A blank answer offers no Send.
    fireEvent.changeText(screen.getByLabelText(/^e\.g\./), '   ');
    expect(screen.queryByLabelText('Send')).toBeNull();

    await type('Kind, Brave , ,Curious');
    expect(question()).toContain('top 3 hobbies where Arjun');
    await type('Chess');
    expect(question()).toContain('thinking pattern');
    await pick('Visual');
    await pick('Talkative');
    await pick('Calm and composed');
    await pick('Friendly');
    expect(question()).toContain('emotionally');
    await pick('Calm');

    expect(
      screen.getByText('Thank you for your responses, continuing ahead'),
    ).toBeTruthy();
    expect(onComplete).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(2000);
    });
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({
      ...CHILD,
      strengths: ['Kind', 'Brave', 'Curious'],
      hobbies: ['Chess'],
      thinking_pattern: 'Visual',
      communication_style: 'Talkative',
      energy_level: 'Calm and composed',
      social_behaviour: 'Friendly',
      emotional_behaviour: 'Calm',
    });
  });

  it('a voice transcript adds to what is typed', async () => {
    await setup();
    const bar = screen.UNSAFE_getByType(ChatInputBar);
    act(() => bar.props.onVoiceTranscript('Kind'));
    expect(screen.getByLabelText(/^e\.g\./).props.value).toBe('Kind');
    act(() => bar.props.onVoiceTranscript('Brave'));
    expect(screen.getByLabelText(/^e\.g\./).props.value).toBe('Kind Brave');
  });

  it('starts where a parent left off, with what they already answered', async () => {
    mockDraft.mockResolvedValue({
      ...CHILD,
      strengths: ['Kind'],
      hobbies: ['Chess'],
    });
    await setup();
    expect(question()).toContain('thinking pattern');
    expect(screen.getByText(/Your answers · 2 of 7/)).toBeTruthy();
    // The summary grows as the chat goes on.
    await pick('Visual');
    expect(screen.getByText(/Your answers · 3 of 7/)).toBeTruthy();
  });

  it('shows the chosen option of a step answered before', async () => {
    mockDraft.mockResolvedValue({ ...CHILD, ...ANSWERS, hobbies: [] });
    await setup();
    expect(question()).toContain('hobbies');
    await type('Chess');
    // Back on a choice step that already has an answer: it's shown picked.
    expect(screen.getAllByText('Visual').length).toBeGreaterThan(1);
  });

  it('with every answer saved, offers to continue to the personality', async () => {
    mockDraft.mockResolvedValue({ ...CHILD, ...ANSWERS });
    let finish: () => void = () => {};
    const onContinueToPersonality = jest.fn(
      () => new Promise<void>(r => (finish = r)),
    );
    const { onComplete } = await setup({ onContinueToPersonality });
    expect(screen.getByText(/Your answers · 7 of 7/)).toBeTruthy();
    const button = screen.getByLabelText('Continue to personality analysis');
    fireEvent.press(button);
    fireEvent.press(button);
    expect(onContinueToPersonality).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText('Thank you for your responses, continuing ahead'),
    ).toBeTruthy();
    // It failed: the page is still here, and the button works again.
    await act(async () => finish());
    fireEvent.press(screen.getByLabelText('Continue to personality analysis'));
    expect(onContinueToPersonality).toHaveBeenCalledTimes(2);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('a handler that returns nothing leaves the thank-you screen up', async () => {
    mockDraft.mockResolvedValue({ ...CHILD, ...ANSWERS });
    const onContinueToPersonality = jest.fn();
    await setup({ onContinueToPersonality });
    fireEvent.press(screen.getByLabelText('Continue to personality analysis'));
    await act(async () => {});
    expect(
      screen.getByText('Thank you for your responses, continuing ahead'),
    ).toBeTruthy();
  });

  it('chat answers saved without the child’s school go to the end of the chat', async () => {
    mockDraft.mockResolvedValue({ ...CHILD, school: '', ...ANSWERS });
    await setup({ onContinueToPersonality: jest.fn() });
    expect(
      screen.getByLabelText('Continue to personality analysis'),
    ).toBeTruthy();
  });

  it('shows the thank-you screen while the page saves', async () => {
    await setup({ saving: true });
    expect(
      screen.getByText('Thank you for your responses, continuing ahead'),
    ).toBeTruthy();
  });

  it('carries on when the saved answers cannot be loaded', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
    mockDraft.mockRejectedValue(new Error('offline'));
    await setup();
    expect(warn).toHaveBeenCalledWith(
      '[ConversationalOnboarding] Resume hydration failed:',
      expect.any(Error),
    );
  });

  describe('on Android, with the keyboard open', () => {
    const os = Platform.OS;
    let hide: (() => void) | undefined;
    const remove = jest.fn();
    beforeEach(() => {
      Platform.OS = 'android';
      hide = undefined;
      remove.mockReset();
      jest.spyOn(Keyboard, 'isVisible').mockReturnValue(true);
      jest.spyOn(Keyboard, 'dismiss').mockImplementation(() => {});
      jest.spyOn(Keyboard, 'addListener').mockImplementation(((
        _event: string,
        fn: () => void,
      ) => {
        hide = fn;
        return { remove };
      }) as never);
    });
    afterEach(() => {
      Platform.OS = os;
      jest.restoreAllMocks();
    });

    async function send(text: string) {
      fireEvent.changeText(screen.getByLabelText(/^e\.g\./), text);
      fireEvent.press(screen.getByLabelText('Send'));
      await act(async () => {});
    }

    it('closes the keyboard first, and the answer goes on once it has closed', async () => {
      mockDraft.mockResolvedValue(CHILD);
      await setup();
      await send('Kind');
      expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);
      expect(question()).toContain('what makes Arjun unique');
      act(() => hide?.());
      await nextQuestion();
      expect(question()).toContain('top 3 hobbies where Arjun');
      expect(remove).toHaveBeenCalled();
    });

    it('with no close event, the answer still goes on', async () => {
      mockDraft.mockResolvedValue(CHILD);
      await setup();
      await send('Kind');
      await act(async () => {
        jest.advanceTimersByTime(600);
      });
      await nextQuestion();
      expect(question()).toContain('top 3 hobbies where Arjun');
      expect(remove).toHaveBeenCalled();
    });

    it('leaving the chat while it waits stops listening, and nothing goes on', async () => {
      mockDraft.mockResolvedValue(CHILD);
      const { unmount } = await setup();
      await send('Kind');
      unmount();
      expect(remove).toHaveBeenCalled();
      act(() => {
        jest.advanceTimersByTime(2000);
      });
      expect(mockDraft).toHaveBeenCalledTimes(1);
    });
  });

  describe('voice', () => {
    it('Ivy speaks first, and the question waits until she is done', async () => {
      mockTtsEnabled = true;
      await setup();
      expect(mockSpeak).toHaveBeenCalledTimes(1);
      expect(mockSpeak.mock.calls[0]?.[0]).toBe(IVY_MSG);
      const { onDone } = mockSpeak.mock.calls[0]?.[1] as { onDone: () => void };
      act(() => onDone());
      expect(mockSpeak).toHaveBeenCalledTimes(2);
      expect(mockSpeak.mock.calls[1]?.[0]).toContain('top 3 strengths');
      // Later questions are spoken at once.
      await type('Kind');
      expect(mockSpeak.mock.calls.at(-1)?.[0]).toContain('top 3 hobbies');
    });

    it('stops speaking when the screen goes away', async () => {
      mockTtsEnabled = true;
      const { unmount } = await setup();
      unmount();
      expect(mockStop).toHaveBeenCalled();
    });

    it('stays quiet with voice off', async () => {
      await setup();
      await act(async () => {
        jest.advanceTimersByTime(2500);
      });
      await type('Kind');
      expect(mockSpeak).not.toHaveBeenCalled();
    });
  });
});
