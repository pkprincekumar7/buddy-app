import React from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react-native';
import PasskeyPrompt from '@/components/home/PasskeyPrompt';
import {
  passkeyPromptDone,
  passkeyPromptKnown,
  passkeyPromptWanted,
} from '@/lib/passkeyPrompt';

// Home's prompt to add a passkey (docs/cognito-auth-plan.md 13.1 item 1): once on this device,
// only in builds with managed login.

let mockPasskeyUrl: string | null =
  'https://auth-in.example.test/passkeys/add?x=1';
const mockOpenPasskeyPage = jest.fn();
jest.mock('@/api/session', () => ({
  passkeyUrl: () => mockPasskeyUrl,
  openPasskeyPage: (location: string) => mockOpenPasskeyPage(location),
}));
const mockToast = { success: jest.fn(), error: jest.fn() };
jest.mock('@/lib/toast', () => ({
  get toast() {
    return mockToast;
  },
}));

const TITLE = 'Sign in faster with a passkey';

beforeEach(async () => {
  await AsyncStorage.clear();
  mockPasskeyUrl = 'https://auth-in.example.test/passkeys/add?x=1';
  mockToast.error.mockReset();
  mockOpenPasskeyPage.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('the stored answer', () => {
  it('is wanted until done', async () => {
    expect(await passkeyPromptWanted()).toBe(true);
    await passkeyPromptDone();
    expect(await passkeyPromptWanted()).toBe(false);
  });

  it('keeps the last answer for drawing at once', async () => {
    await passkeyPromptWanted();
    expect(passkeyPromptKnown()).toBe(true);
    await passkeyPromptDone();
    expect(passkeyPromptKnown()).toBe(false);
  });

  it('a read under way when the prompt is done answers done', async () => {
    let finish: (value: string | null) => void = () => undefined;
    jest
      .spyOn(AsyncStorage, 'getItem')
      .mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    const reading = passkeyPromptWanted();
    await passkeyPromptDone();
    finish(null); // read before the answer was stored
    expect(await reading).toBe(false);
    expect(passkeyPromptKnown()).toBe(false);
  });

  it("isn't wanted when storage can't be read, and a failed write only warns", async () => {
    jest.spyOn(AsyncStorage, 'getItem').mockRejectedValueOnce(new Error('no'));
    expect(await passkeyPromptWanted()).toBe(false);
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('no'));
    await expect(passkeyPromptDone()).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });
});

describe('the prompt', () => {
  it('shows once; Not now puts it away for good', async () => {
    const { unmount } = render(<PasskeyPrompt location="in" />);
    await waitFor(() => expect(screen.getByText(TITLE)).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByLabelText('Not now')));
    expect(screen.queryByText(TITLE)).toBeNull();
    unmount();
    render(<PasskeyPrompt location="in" />);
    await act(async () => {});
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it("Add a passkey opens managed login's page and is done", async () => {
    mockOpenPasskeyPage.mockResolvedValueOnce(true);
    render(<PasskeyPrompt location="in" />);
    await waitFor(() => expect(screen.getByText(TITLE)).toBeTruthy());
    await act(async () =>
      fireEvent.press(screen.getByLabelText('Add a passkey')),
    );
    expect(mockOpenPasskeyPage).toHaveBeenCalledWith('in');
    expect(screen.queryByText(TITLE)).toBeNull();
    expect(await passkeyPromptWanted()).toBe(false);
  });

  it("a page that can't open says so and keeps the prompt", async () => {
    mockOpenPasskeyPage.mockRejectedValueOnce(new Error('no browser'));
    render(<PasskeyPrompt location="in" />);
    await waitFor(() => expect(screen.getByText(TITLE)).toBeTruthy());
    await act(async () =>
      fireEvent.press(screen.getByLabelText('Add a passkey')),
    );
    expect(mockToast.error).toHaveBeenCalledWith(
      "Couldn't open the sign-in page. Please try again.",
    );
    expect(screen.getByText(TITLE)).toBeTruthy();
    expect(await passkeyPromptWanted()).toBe(true);
  });

  it('draws with the card from its first frame once the answer is known', async () => {
    await passkeyPromptWanted();
    render(<PasskeyPrompt location="in" />);
    // No waiting: the hero below mustn't be drawn first and then pushed down.
    expect(screen.getByText(TITLE)).toBeTruthy();
    await act(async () => {});
    expect(screen.getByText(TITLE)).toBeTruthy();
  });

  it('never shows in a build without managed login', async () => {
    mockPasskeyUrl = null;
    render(<PasskeyPrompt location="in" />);
    await act(async () => {});
    expect(screen.queryByText(TITLE)).toBeNull();
  });

  it('a prompt left before its answer is read sets nothing', async () => {
    const { unmount } = render(<PasskeyPrompt location="in" />);
    unmount();
    await act(async () => {});
    expect(await passkeyPromptWanted()).toBe(true);
  });
});
