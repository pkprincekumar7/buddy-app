import { children, type IntroKey } from '@/api/children';
import { markSeenThisSession, seenThisSession } from '@/lib/seenThisSession';

/**
 * Which of a child's intros have played (an entry video, or the circles' entrance): each
 * plays once per child, on any device, as the children service remembers it
 * (`GET/POST /children/{id}/intros`; FLOWS.md, NAV-02 and KID-10).
 *
 * - **Read before playing.** `introState` answers at once from what this tab already knows
 *   (the server's answer, or this tab's own memory); `loadIntros` asks the server, once per
 *   child per page load, and the circles ask ahead so a circle's page doesn't wait.
 * - **Done means played to the end, or skipped** (`markIntro`): kept on the server, and in
 *   this tab at once, so coming back works before the server answers. A save that fails is
 *   sent again the next time the child's intros are read.
 * - **Ended badly** (`markIntroHere`, a video that wouldn't load): kept in this tab only, so
 *   it isn't retried over and over here, while a network blip doesn't hide it everywhere.
 */

const fromServer = new Map<string, Set<IntroKey>>();
const loading = new Map<string, Promise<Set<IntroKey>>>();

const localKey = (childId: string, key: IntroKey) => `intro:${childId}:${key}`;
const pendingKey = (childId: string, key: IntroKey) => `intro-unsaved:${childId}:${key}`;

/** Whether `key` is done for `childId`: true, false, or undefined while the server's answer
 *  is still coming (this tab hasn't seen it, and hasn't heard from the server yet). */
export function introState(childId: string, key: IntroKey): boolean | undefined {
  if (seenThisSession(localKey(childId, key))) return true;
  const known = fromServer.get(childId);
  return known ? known.has(key) : undefined;
}

/** The server's answer for `childId`, read once per page load. A failed read resolves to
 *  nothing seen, so the intros play rather than wait. */
export function loadIntros(childId: string): Promise<Set<IntroKey>> {
  const known = fromServer.get(childId);
  if (known) {
    // A save that failed goes again on the next page that asks, not only after a reload.
    void resendUnsaved(childId, known);
    return Promise.resolve(known);
  }
  let pending = loading.get(childId);
  if (!pending) {
    pending = children
      .intros(childId)
      .then((seen) => {
        const set = new Set(seen);
        fromServer.set(childId, set);
        void resendUnsaved(childId, set);
        return set;
      })
      .catch((err: unknown) => {
        console.warn('[intros] Could not read which intros have played:', err);
        return new Set<IntroKey>();
      })
      .finally(() => loading.delete(childId));
    loading.set(childId, pending);
  }
  return pending;
}

/** Done: played to the end, or skipped. Remembered here at once, and on the server. */
export function markIntro(childId: string, key: IntroKey): void {
  // Here at once (introState reads it); the server's answer is only what it said, so a
  // save that fails is still seen as missing there and sent again.
  markIntroHere(childId, key);
  void save(childId, key);
}

/** Done in this tab only (a video that wouldn't load): not sent to the server. */
export function markIntroHere(childId: string, key: IntroKey): void {
  markSeenThisSession(localKey(childId, key));
}

async function save(childId: string, key: IntroKey): Promise<void> {
  try {
    const seen = await children.markIntro(childId, key);
    fromServer.set(childId, new Set(seen));
  } catch (err) {
    console.warn('[intros] Could not save an intro as played; it is sent again later:', err);
    markSeenThisSession(pendingKey(childId, key));
  }
}

/** The intros this tab marked but couldn't save, sent again now the server answers. */
async function resendUnsaved(childId: string, seen: Set<IntroKey>): Promise<void> {
  for (const key of INTRO_KEYS)
    if (!seen.has(key) && seenThisSession(pendingKey(childId, key))) await save(childId, key);
}

const INTRO_KEYS: readonly IntroKey[] = [
  'circles',
  'grow',
  'transform',
  'kids_grow',
  'kids_transform',
  'discover',
  'kids_discover',
];

/** For the tests: forget what the server said, as a new page load would. */
export function forgetIntros(): void {
  fromServer.clear();
  loading.clear();
}
