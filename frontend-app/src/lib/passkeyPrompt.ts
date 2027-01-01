// The prompt to add a passkey after the first sign-in, as the web's (frontend/src/lib/
// passkeyPrompt.ts; docs/cognito-auth-plan.md 13.1 item 1, phase 3): Home shows it once on this
// device, until "Not now" or "Add a passkey". Account settings' "Sign-in and security" offers
// the same link for good. AsyncStorage here, where the web has localStorage.

import AsyncStorage from '@react-native-async-storage/async-storage';

const DONE_KEY = 'superpower.passkeyPrompt';

// The last answer read, kept for the app's run: Home draws with it at once, where waiting for
// AsyncStorage would draw Home first and then push the hero down under the card. Read once
// when the app starts (below), long before Home, which needs a sign-in first.
let known: boolean | undefined;
// How many times the prompt was done in this run: a read that was under way when the user
// answered gives "done", not what it read before the answer was stored.
let answers = 0;

/** Whether this device should still show the prompt. Storage unreadable: no, since a
 *  dismissal couldn't be kept and it would come back every time. */
export async function passkeyPromptWanted(): Promise<boolean> {
  try {
    const before = answers;
    const stored = await AsyncStorage.getItem(DONE_KEY);
    known = answers === before && stored !== 'done';
  } catch {
    known = false;
  }
  return known;
}

/** The last answer `passkeyPromptWanted` gave, without waiting: `undefined` before the first
 *  read has finished. */
export function passkeyPromptKnown(): boolean | undefined {
  return known;
}

void passkeyPromptWanted();

/** The prompt is done on this device: dismissed, or followed. */
export async function passkeyPromptDone(): Promise<void> {
  answers += 1;
  known = false;
  try {
    await AsyncStorage.setItem(DONE_KEY, 'done');
  } catch (err: unknown) {
    console.warn('[passkeyPrompt] Could not remember the prompt is done:', err);
  }
}
