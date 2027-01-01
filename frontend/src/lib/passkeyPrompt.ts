// The prompt to add a passkey after the first sign-in (docs/cognito-auth-plan.md 13.1 item 1,
// phase 3): Home shows it once on this device, until "Not now" or "Add a passkey". Account
// settings' "Sign-in and security" offers the same link for good.

const DONE_KEY = 'superpower.passkeyPrompt';

/** Whether this device should still show the prompt. Storage blocked: no, since a dismissal
 *  couldn't be kept and it would come back on every visit. */
export function passkeyPromptWanted(): boolean {
  try {
    return window.localStorage.getItem(DONE_KEY) !== 'done';
  } catch {
    return false;
  }
}

/** The prompt is done on this device: dismissed, or followed. */
export function passkeyPromptDone(): void {
  try {
    window.localStorage.setItem(DONE_KEY, 'done');
  } catch {
    /* storage blocked: passkeyPromptWanted already says no */
  }
}
