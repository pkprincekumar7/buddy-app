import { children, type IntroKey } from '@/api/children';

/**
 * Which of a child's intros are done (an entry video): each plays once per child, on any
 * device, as the children service remembers it (`GET/POST /children/{id}/intros`). The
 * web app's lib/intros.ts, with the app's own memory in place of the tab's sessionStorage.
 *
 * - **Read before playing.** `introState` answers at once from what the app already knows
 *   (the server's answer, or what it did itself this run); `loadIntros` asks the server,
 *   once per child per run of the app, and the journey asks ahead so a circle's screen
 *   doesn't wait.
 * - **Done means played to the end, or skipped** (`markIntro`): kept on the server, and here
 *   at once, so coming back works before the server answers. A save that fails is sent again
 *   the next time the child's intros are read in this run.
 * - **Ended badly** (`markIntroHere`, a video that wouldn't load): kept here only, so it
 *   isn't retried over and over, while a network blip doesn't hide it everywhere.
 */

const fromServer = new Map<string, Set<IntroKey>>();
const loading = new Map<string, Promise<Set<IntroKey>>>();
const doneHere = new Set<string>();
const unsaved = new Set<string>();

const INTRO_KEYS: readonly IntroKey[] = [
  'circles',
  'grow',
  'transform',
  'kids_grow',
  'kids_transform',
  'discover',
  'kids_discover',
];
const idOf = (childId: string, key: IntroKey) => `${childId}:${key}`;

/** Whether `key` is done for `childId`: true, false, or undefined while the server's answer
 *  is still coming. */
export function introState(
  childId: string,
  key: IntroKey,
): boolean | undefined {
  if (doneHere.has(idOf(childId, key))) return true;
  const known = fromServer.get(childId);
  return known ? known.has(key) : undefined;
}

/** The server's answer for `childId`, read once per run. A failed read resolves to nothing
 *  seen, so the intros play rather than wait, and the next read asks again. */
export function loadIntros(childId: string): Promise<Set<IntroKey>> {
  const known = fromServer.get(childId);
  if (known) {
    // The app stays open for days: a save that failed goes again on the next screen.
    void resendUnsaved(childId, known);
    return Promise.resolve(known);
  }
  let pending = loading.get(childId);
  if (!pending) {
    pending = children
      .intros(childId)
      .then(seen => {
        const set = new Set(seen);
        fromServer.set(childId, set);
        void resendUnsaved(childId, set);
        return set;
      })
      .catch((err: unknown) => {
        console.warn('[intros] Could not read which intros are done:', err);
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

/** Done here only (a video that wouldn't load): not sent to the server. */
export function markIntroHere(childId: string, key: IntroKey): void {
  doneHere.add(idOf(childId, key));
}

async function save(childId: string, key: IntroKey): Promise<void> {
  try {
    const seen = await children.markIntro(childId, key);
    fromServer.set(childId, new Set(seen));
    unsaved.delete(idOf(childId, key));
  } catch (err) {
    console.warn(
      '[intros] Could not save an intro as done; it is sent again later:',
      err,
    );
    unsaved.add(idOf(childId, key));
  }
}

/** The intros marked here but not saved, sent again now the server answers. */
async function resendUnsaved(
  childId: string,
  seen: Set<IntroKey>,
): Promise<void> {
  for (const key of INTRO_KEYS)
    if (!seen.has(key) && unsaved.has(idOf(childId, key)))
      await save(childId, key);
}

/** For the tests: forget everything, as a fresh run of the app would. */
export function forgetIntros(): void {
  fromServer.clear();
  loading.clear();
  doneHere.clear();
  unsaved.clear();
}
