import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import type { IntroKey } from '@/api/children';
import { introState, loadIntros, markIntro, markIntroHere } from '@/lib/intros';

/** How a splash ended: played to the end, skipped, wouldn't load, or autoplay was blocked. */
export type SplashEnd = 'ended' | 'skipped' | 'failed' | 'blocked';

/** How long to wait for the server's answer before playing anyway. */
const ANSWER_WAIT_MS = 2000;

/**
 * Returns [showSplash, endSplash, waiting].
 *
 * showSplash — true while the splash overlay should be visible.
 * endSplash  — call when the splash is over, saying how (`SplashEnd`). After `delay` ms (at
 *              once when skipped) the splash is hidden. Pass delay=0 for video stages where
 *              the media duration already provides the hold time.
 * waiting    — true while it isn't known yet whether this intro has played: show the
 *              splash's backdrop, not the video, until it is.
 *
 * With `intro` (the child and which intro), it plays once per child on any device
 * (lib/intros.ts): already played or skipped, the page shows at once. Ended or skipped, it's
 * saved as done; a video that wouldn't load is done in this tab only; a blocked autoplay,
 * or a page left before the end, isn't done. Also skipped when the page was reached with
 * `location.state.fromBack`.
 */
export function useStageSplash(delay = 3000, intro?: { childId?: string; key: IntroKey }) {
  const location = useLocation();
  const fromBack = !!(location.state as { fromBack?: boolean } | null)?.fromBack;
  const childId = intro?.childId;
  const key = intro?.key;
  const id = childId && key ? `${childId}:${key}` : null;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [gaveUp, setGaveUp] = useState(false);
  // Decided once per intro, the first time its answer is known: marking it done as it ends
  // must not change this visit's answer.
  const [decided] = useState(() => new Map<string, boolean>());
  if (id && childId && key && !decided.has(id)) {
    const seen = fromBack || introState(childId, key);
    if (seen !== undefined || gaveUp) decided.set(id, !!seen);
  }
  const skip = fromBack || (id ? decided.get(id) : false);
  const waiting = skip === undefined;
  const [dismissed, setDismissed] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  // The server's answer, if this tab doesn't know yet; play anyway if it's slow.
  useEffect(() => {
    if (!waiting || !childId) return;
    let live = true;
    void loadIntros(childId).then(() => live && rerender());
    const timer = setTimeout(() => live && setGaveUp(true), ANSWER_WAIT_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [waiting, childId]);

  const endSplash = useCallback(
    (how: SplashEnd = 'ended') => {
      // Not after the page has gone: leaving cancels the video, whose error ends the
      // splash, and a video cut short hasn't played.
      if (skip !== false || !mountedRef.current) return;
      if (timerRef.current) clearTimeout(timerRef.current);
      const finish = () => {
        if (childId && key) {
          if (how === 'ended' || how === 'skipped') markIntro(childId, key);
          else if (how === 'failed') markIntroHere(childId, key);
        }
        setDismissed(id ?? 'splash');
      };
      if (how === 'skipped') finish();
      else timerRef.current = setTimeout(finish, delay);
    },
    [childId, delay, id, key, skip],
  );

  const shown = skip !== true && dismissed !== (id ?? 'splash');
  return [shown, endSplash, waiting] as [boolean, (how?: SplashEnd) => void, boolean];
}
