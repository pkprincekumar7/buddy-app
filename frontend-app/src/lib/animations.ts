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
import { Easing, Keyframe, useReducedMotion } from 'react-native-reanimated';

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
