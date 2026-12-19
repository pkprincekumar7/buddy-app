/**
 * Shared animation presets — the Reanimated counterparts of the web's
 * Framer Motion presets (frontend/src/lib/animations.ts), with the same
 * durations, offsets and easings. Spread onto an `Animated.View`, with the
 * `entering` gated (useEntering, below):
 *
 *   <Animated.View
 *     {...MODAL_SCALE}                        // entering + exiting
 *     entering={enter(MODAL_SCALE.entering)}  // none under reduced motion
 *   />
 *
 * Framer's `initial → animate` maps to Reanimated `entering`; `exit` maps to
 * `exiting` (Reanimated plays it when the view unmounts — no AnimatePresence
 * needed). For looping/continuous animations use Reanimated 4's CSS
 * animations (`animationName` / `animationDuration` / `animationIterationCount`),
 * e.g. the SPINNER style below.
 */
import { useCallback } from 'react';
import {
  Easing,
  Keyframe,
  useReducedMotion,
  // Not a hook: Reanimated reads the setting once, as the app starts, and the hook only
  // returns that value. Renamed so it can be read where the presets are defined.
  useReducedMotion as reducedMotionAtStart,
} from 'react-native-reanimated';

/**
 * Reduced motion as the app started: the value useReducedMotion gives every component.
 * Reanimated reads it once, so changing the setting takes effect at the next app start.
 */
export const REDUCED_MOTION = reducedMotionAtStart();

/**
 * The iteration settings for a decorative looping CSS animation: `{...LOOP}` in place of
 * `animationIterationCount: 'infinite'`, after the animation's duration and delay. Under reduced
 * motion it jumps straight to the last frame and holds it, its resting look, so a loop must end
 * where it starts or faded out. Only playing it once wasn't enough: the orb's rings spin for
 * 18 and 26 s, so they still moved through Maestro's next steps. Reanimated 4.7's
 * CSS animations don't follow the setting themselves, and on Android CI's emulator (which runs
 * with animations off) a screen that never stops moving made each Maestro step wait up to
 * 2.5 minutes for it to settle (run 50459148888; docs/mobile-ui-test-plan.md, section 11).
 * Loading spinners and placeholders keep `'infinite'`: they show that something is busy.
 */
export const LOOP = REDUCED_MOTION
  ? ({
      animationDuration: '1ms',
      animationDelay: '0s',
      animationIterationCount: 1,
      animationFillMode: 'forwards',
    } as const)
  : ({ animationIterationCount: 'infinite' } as const);

const easeOut = Easing.out(Easing.ease);

/**
 * Gate for every `entering` animation: `entering={enter(FADE_IN)}`. With reduced motion on
 * (Android's "Remove animations", iOS's Reduce Motion) it gives `undefined`, so the view
 * just appears. Under reduced motion, Reanimated 4.7 leaves an `entering` animation that
 * starts as its screen opens at its first frame, opacity 0: a blank page (seen on Android;
 * docs/mobile-ui-test-plan.md, section 11). `exiting` needs no gate: nothing waits on it.
 * A spread preset carries its own `entering`, so follow it with the gated one:
 * `{...MODAL_BACKDROP} entering={enter(MODAL_BACKDROP.entering)}`.
 */
export function useEntering() {
  const reduced = useReducedMotion();
  return useCallback(
    <T>(animation: T): T | undefined => (reduced ? undefined : animation),
    [reduced],
  );
}

/** Continuous 2s linear rotation — style for an Animated.View. */
export const SPINNER = {
  animationName: {
    from: { transform: [{ rotate: '0deg' }] },
    to: { transform: [{ rotate: '360deg' }] },
  },
  animationDuration: '2s',
  animationIterationCount: 'infinite',
  animationTimingFunction: 'linear',
} as const;

export const MODAL_BACKDROP = {
  entering: new Keyframe({ 0: { opacity: 0 }, 100: { opacity: 1 } }).duration(
    300,
  ),
  exiting: new Keyframe({ 0: { opacity: 1 }, 100: { opacity: 0 } }).duration(
    300,
  ),
};

export const MODAL_SCALE = {
  entering: new Keyframe({
    0: { opacity: 0, transform: [{ scale: 0.95 }, { translateY: 16 }] },
    100: {
      opacity: 1,
      transform: [{ scale: 1 }, { translateY: 0 }],
      easing: easeOut,
    },
  }).duration(375),
  exiting: new Keyframe({
    0: { opacity: 1, transform: [{ scale: 1 }, { translateY: 0 }] },
    100: {
      opacity: 0,
      transform: [{ scale: 0.95 }, { translateY: 16 }],
      easing: easeOut,
    },
  }).duration(375),
};
