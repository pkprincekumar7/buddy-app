import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import Animated, { useReducedMotion } from 'react-native-reanimated';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { createVideoPlayer, type VideoPlayer } from 'expo-video';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/AuthContext';
import { useTts } from '@/lib/TtsContext';
import PageLoader from '@/components/shared/PageLoader';
import { useHideAppBar } from '@/lib/appBar';
import { discover } from '@/api/discover';
import { useJourney } from '@/hooks/useJourney';
import { useStartOver } from '@/hooks/useStartOver';
import { useNavigate, useParams } from '@/lib/router';
import StageSplash from '@/components/shared/StageSplash';
import { ConfirmModal as StartOverConfirmModal } from '@/components/shared/StartOverButton';
import { startOverCopy } from '@/lib/startOverCopy';
import { useAmbientAudio } from '@/lib/AmbientAudioContext';
import PageBackRow from '@/components/layout/PageBackRow';
import BuddyOrbScreen from '@/components/personalityJourney/BuddyOrbScreen';
import DimensionCirclesScreen from '@/components/personalityJourney/DimensionCirclesScreen';
import WarpOverlay from '@/components/personalityJourney/WarpOverlay';
import {
  LAND_IN,
  SCOPE_DOLLY,
  preEnter,
} from '@/components/personalityJourney/animations';
import type { ActiveDimension } from '@/components/personalityJourney/geometry';
import { useJourneyViewport } from '@/components/personalityJourney/viewport';
import { css, recipe, rgb } from '@/theme';
import { useViewMode } from '@/lib/ViewModeContext';
import { useKidActivity } from '@/hooks/useKidActivity';
import { kidsPath, type KidsArea } from '@/lib/childView';
import { introState, loadIntros, markIntro, markIntroHere } from '@/lib/intros';
import type { IntroKey } from '@/api/children';
import type { SplashEnd } from '@/hooks/useStageSplash';

type Phase = 1 | 2;

const ORB_VOICE = require('../../assets/audio/orb-voice.mp3');
/** Height of the Layout's Back row (pt-4 + h-8 sm button) above the page content; none in
 * child view (the journey is the child's home). */
const BACK_ROW_H = 48;
const NAVY_DEEP = rgb('constellation-navy-deep');
const AMBIENT_BLOB = css(
  'radial-gradient(circle, rgb(var(--constellation-teal-deep-rgb) / 0.35) 0%, transparent 60%)',
);

function pausePlayer(p: VideoPlayer | null) {
  try {
    p?.pause();
  } catch {
    /* player already released */
  }
}

// ── Main page ─────────────────────────────────────────────────────────────────

export default function PersonalityJourney() {
  const navigate = useNavigate();
  const { childId, sub } = useParams<{ childId?: string; sub?: string }>();
  // Which of the child's intros are done, asked for as the journey opens, so a circle's
  // screen doesn't wait for the answer before its entry video (lib/intros.ts).
  useEffect(() => {
    if (childId) void loadIntros(childId);
  }, [childId]);
  const { isAuthenticated, isLoadingAuth } = useAuth();
  const viewport = useJourneyViewport();
  const reduceMotion = useReducedMotion();
  // Set a frame after the orb screen is laid out: its landing starts then.
  const [landReady, setLandReady] = useState(false);
  const isFocused = useIsFocused();
  const phase: Phase = sub === 'DimensionCircles' ? 2 : 1;
  const [showDiscoverSplash, setShowDiscoverSplash] = useState(false);
  // Set once the Discover splash has ended and the profile is being opened (see
  // handleDiscoverSplashReady).
  const leavingForProfileRef = useRef(false);
  const [discoverViewed, setDiscoverViewed] = useState(false);
  const [confirmingStartOver, setConfirmingStartOver] = useState(false);
  const { doStartOver, isStartingOver } = useStartOver(childId);
  // Child view (docs/child-view-build-plan.md, 1.3): each circle opens the kids page.
  const { view, exitChildView } = useViewMode();
  const childView = view.mode === 'child';

  // The child and its personality (build plan 7.5): discover generates the personality on
  // its own once the chat is saved, so the hub only waits for it (or retries a failure).
  const { journey, retry, refreshChild } = useJourney(
    childId,
    !isLoadingAuth && isAuthenticated,
  );

  // Coming back from a circle: the stack kept this screen mounted with the progress it
  // loaded when it opened, so a circle just completed (e.g. Release, which unlocks
  // Connect) wouldn't show. Re-read it on every return, and once more a moment later:
  // a circle's completion reaches the child's progress through an event, which can land
  // just after the parent is back.
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!focusedBefore.current) {
        focusedBefore.current = true; // the first load is useJourney's own
        return;
      }
      void refreshChild();
      const again = setTimeout(() => void refreshChild(), 2500);
      return () => clearTimeout(again);
    }, [refreshChild]),
  );
  // The Discover splash is a Portal, above every screen, and the stack keeps this one
  // mounted: it's taken down as the profile opens (this screen loses focus), or it
  // would stay over the profile.
  useFocusEffect(
    useCallback(
      () => () => {
        setShowDiscoverSplash(false);
        leavingForProfileRef.current = false;
      },
      [],
    ),
  );
  const child = 'child' in journey ? journey.child : null;
  const childName = child?.name ?? '';
  const isAnalyzing = journey.status === 'analyzing';

  // Each circle's state, set by the services when it's completed (build plan 7.4).
  // In child view they follow what the child has done there instead (child view's own
  // order, decided 2026-11-11): each circle opens once the one before is done in child view.
  const kidDone = useKidActivity(childView ? childId : undefined).activity
    ?.circles_done;
  const done = (kid: boolean | undefined, parent: boolean) =>
    childView ? Boolean(kid) : parent;
  const discoverCompleted = done(
    kidDone?.discover,
    discoverViewed || Boolean(child?.progress.discover),
  );
  const growCompleted = done(kidDone?.grow, Boolean(child?.progress.grow));
  const transformCompleted = done(
    kidDone?.transform,
    Boolean(child?.progress.transform),
  );
  const releaseCompleted = done(
    kidDone?.release,
    Boolean(child?.progress.release),
  );
  const connectVisited = done(
    kidDone?.connect,
    Boolean(child?.progress.connect),
  );

  // The Discover portal plays once per child in each view, like Grow's and Transform's entry
  // videos (lib/intros.ts): `discover` for the parent's, `kids_discover` for child view's.
  const discoverIntro: IntroKey = childView ? 'kids_discover' : 'discover';

  // The splash stays up (on its last frame) until the profile opens: hiding it first would
  // show the hub's circles while `viewed` is recorded. That's awaited before navigating, so
  // the profile's Grow button finds Discover done. Once only, however often onReady fires.
  // The splash comes down when this screen loses focus to the profile (above).
  // Called with how the portal ended, or with nothing when it was skipped as already played.
  const handleDiscoverSplashReady = useCallback(
    (how?: SplashEnd) => {
      if (leavingForProfileRef.current) return;
      leavingForProfileRef.current = true;
      // Done when it played to the end or was skipped; one that wouldn't load is done on
      // this device only; a blocked autoplay isn't done (useStageSplash's rules).
      if (childId && (how === 'ended' || how === 'skipped'))
        markIntro(childId, discoverIntro);
      else if (childId && how === 'failed')
        markIntroHere(childId, discoverIntro);
      void (async () => {
        if (childView) {
          // The child's Discover: no `viewed`, so the parent still sees the reveal first.
          if (childId) void navigate(kidsPath(childId, 'discover'));
          return;
        }
        if (childId && !discoverCompleted) {
          setDiscoverViewed(true);
          // Passing the reveal makes Discover done; children then unlocks Grow.
          await discover
            .viewed(childId)
            .catch((err: unknown) =>
              console.warn('[PersonalityJourney] viewed failed:', err),
            );
        }
        void navigate(`/PersonalityProfile/${childId ?? ''}`);
      })();
    },
    [navigate, childId, discoverCompleted, childView, discoverIntro],
  );

  // Discover on the circles: the portal the first time, then straight on. Still unknown
  // (the server hasn't answered), it plays, as useStageSplash does when the answer is slow.
  const openDiscover = () => {
    if (childId && introState(childId, discoverIntro) === true)
      handleDiscoverSplashReady();
    else setShowDiscoverSplash(true);
  };

  // A circle's page: the parent's, or in child view the kids page at that circle.
  const circlePath = (area: KidsArea, parentPath: string) =>
    childView && childId ? kidsPath(childId, area) : parentPath;

  // Grow unlocks Transform once one of the six growth areas is completed: grow publishes
  // `grow.completed` then, and children sets `progress.grow`, so the client can't forge it.
  const growUnlocksTransform = growCompleted;

  // The frontier circle the hub's glow/dots should point to: the next step the
  // user hasn't reached yet in Discover → Grow → Transform → Release → Connect.
  // null once Connect has been visited too — nothing left to point at.
  const currentDimension: ActiveDimension = !discoverCompleted
    ? 'discover'
    : !growUnlocksTransform
      ? 'grow'
      : !transformCompleted
        ? 'transform'
        : !releaseCompleted
          ? 'release'
          : !connectVisited
            ? 'connect'
            : null;

  // ── Sound + warp-enter ────────────────────────────────────────────────────────
  const { ttsEnabled: soundOn } = useTts();
  const [isEntering, setIsEntering] = useState(false);
  // No app bar during the warp: it comes back with the circles.
  useHideAppBar(isEntering);
  const enterTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  // Play intro voice when orb screen (phase 1) is active — mirrors HTML's playVoice().
  // `isFocused` stands in for the web page unmounting/remounting as the user
  // navigates away and back (the RN stack keeps this screen mounted underneath).
  const orbVoiceRef = useRef<VideoPlayer | null>(null);
  useEffect(() => {
    if (phase !== 1 || !soundOn || !isFocused) {
      pausePlayer(orbVoiceRef.current);
      return;
    }
    const audio = createVideoPlayer(ORB_VOICE);
    audio.volume = 0.9;
    audio.audioMixingMode = 'mixWithOthers';
    orbVoiceRef.current = audio;
    const timer = setTimeout(() => {
      try {
        audio.play();
      } catch {
        /* noop */
      }
    }, 800);
    return () => {
      clearTimeout(timer);
      pausePlayer(audio);
      audio.release();
      if (orbVoiceRef.current === audio) orbVoiceRef.current = null;
    };
  }, [phase, soundOn, isFocused]);

  // Looping ambient bed — shared across the whole journey (see
  // AmbientAudioContext) so it keeps playing uninterrupted as the user moves
  // between this page and the pages it leads to, rather than restarting per page.
  const { duck: duckAmbient, setSuppressed: setAmbientSuppressed } =
    useAmbientAudio();

  // The Discover splash (stage 2) plays its own unmuted video — keep the
  // ambient bed silent for that beat so the two don't overlap.
  useEffect(() => {
    setAmbientSuppressed(showDiscoverSplash);
    return () => setAmbientSuppressed(false);
  }, [showDiscoverSplash, setAmbientSuppressed]);

  // Cleanup warp on unmount (the streak canvas stops itself when WarpOverlay unmounts)
  useEffect(
    () => () => {
      enterTimersRef.current.forEach(clearTimeout);
    },
    [],
  );

  const handleEnterNav = () => {
    if (isEntering) return;
    setIsEntering(true);
    // web: whoosh() — a Web Audio-synthesized noise sweep + sub drop. RN has no
    // audio-synthesis API in this app's dependencies, so the warp runs silent.
    duckAmbient(0.12, 1600);
    pausePlayer(orbVoiceRef.current);
    enterTimersRef.current.forEach(clearTimeout);
    // Match HTML timing: phase:'nav' at 3350ms, warp:false at 5100ms, scope:false at 5700ms
    const t1 = setTimeout(
      () =>
        void navigate(`/PersonalityJourney/${childId ?? ''}/DimensionCircles`),
      3350,
    );
    const t2 = setTimeout(() => setIsEntering(false), 5700);
    const t3 = setTimeout(() => duckAmbient(0.5, 1800), 5700);
    enterTimersRef.current = [t1, t2, t3];
  };
  // ─────────────────────────────────────────────────────────────────────────────

  useEffect(() => {
    if (isLoadingAuth) return;
    if (!isAuthenticated) {
      void navigate('/Onboarding', { replace: true });
    } else if (!childId || journey.status === 'missing') {
      // In child view Home would bounce straight back here: leave child view first.
      if (childView) exitChildView();
      void navigate('/Home', { replace: true });
    } else if (journey.status === 'locked') {
      // The chat isn't done yet: back to it. Child view can't open the chat (its guard would
      // send it straight back here), so it ends first: the chat is the parent's to finish.
      if (childView) exitChildView();
      void navigate(`/ConversationalOnboarding/${childId}`, { replace: true });
    }
  }, [
    isLoadingAuth,
    isAuthenticated,
    childId,
    journey.status,
    navigate,
    childView,
    exitChildView,
  ]);

  const status =
    journey.status === 'failed'
      ? 'error'
      : isLoadingAuth || !child
        ? 'loading'
        : 'ready';

  if (status === 'loading') {
    return (
      <View className="flex-1 bg-background">
        {!childView && <PageBackRow />}
        <PageLoader
          style={{ backgroundColor: NAVY_DEEP }}
          spinnerStyle={{
            borderColor: rgb('constellation-cyan-bright', 0.6),
            borderTopColor: 'transparent',
          }}
        />
      </View>
    );
  }

  if (status === 'error') {
    return (
      <View className="flex-1 bg-background">
        {!childView && <PageBackRow />}
        <View className="flex-1 items-center justify-center gap-4 px-4">
          <Text className="text-center text-muted-foreground">
            {journey.status === 'failed'
              ? journey.message
              : 'Something went wrong. Please try again.'}
          </Text>
          <View className="flex-row gap-3">
            <Button
              onPress={retry}
              className="rounded-2xl px-8 font-semibold text-primary-foreground"
              style={recipe.btnPrimary}
            >
              Try again
            </Button>
            <Button
              variant="outline"
              onPress={() => void navigate('/Home')}
              className="rounded-2xl px-8"
            >
              Go Back
            </Button>
          </View>
        </View>
      </View>
    );
  }

  const { width, vh } = viewport;
  // The window's centre (where the warp's stars start) below the screens' top, under the Back
  // row: the orb and the hub are centred there.
  const centerY = viewport.centerY - (childView ? 0 : BACK_ROW_H);

  return (
    <View className="flex-1 bg-background">
      <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
        {!childView && <PageBackRow />}
        <View
          style={{
            minHeight: vh,
            backgroundColor: NAVY_DEEP,
            overflow: 'hidden',
          }}
        >
          {/* Ambient background blob — web: fixed, centered on the viewport */}
          <View
            pointerEvents="none"
            style={{
              position: 'absolute',
              left: width / 2 - 350,
              top: centerY - 350,
              width: 700,
              height: 700,
              borderRadius: 350,
              experimental_backgroundImage: AMBIENT_BLOB,
            }}
          />

          <View style={{ zIndex: 10 }}>
            {phase === 1 && (
              <Animated.View
                style={[
                  // The zoom goes into the orb, at its centre.
                  {
                    minHeight: vh,
                    transformOrigin: [width / 2, centerY, 0],
                  },
                  // Transparent until the landing takes hold (animations.preEnter). It starts a
                  // frame after the screen is laid out: building the screen can hold the UI for
                  // longer than the landing (iOS), which would otherwise be over before it's seen.
                  preEnter(reduceMotion),
                  isEntering ? SCOPE_DOLLY : landReady ? LAND_IN : null,
                ]}
                onLayout={() => {
                  if (!landReady)
                    requestAnimationFrame(() => setLandReady(true));
                }}
              >
                <BuddyOrbScreen
                  childName={childName}
                  isAnalyzing={isAnalyzing}
                  onTap={handleEnterNav}
                  viewport={viewport}
                  centerY={centerY}
                />
              </Animated.View>
            )}

            {phase === 2 && (
              <DimensionCirclesScreen
                childName={childName}
                onConnect={() =>
                  void navigate(
                    circlePath('connect', `/Connect/${childId ?? ''}`),
                  )
                }
                onDiscover={openDiscover}
                onGoHome={() =>
                  void navigate(`/PersonalityJourney/${childId ?? ''}`)
                }
                onGrow={() =>
                  void navigate(
                    circlePath('grow', `/GrowthAreas/${childId ?? ''}`),
                  )
                }
                onTransform={() =>
                  void navigate(
                    circlePath('transform', `/LifePathway/${childId ?? ''}`),
                  )
                }
                onRelease={() =>
                  void navigate(
                    circlePath('release', `/Observations/${childId ?? ''}`),
                  )
                }
                {...(!childView && {
                  onStartAgain: () => setConfirmingStartOver(true),
                })}
                childView={childView}
                enabled={{
                  grow: discoverCompleted,
                  transform: growUnlocksTransform,
                  release: transformCompleted,
                  connect: releaseCompleted,
                }}
                current={currentDimension}
                viewport={viewport}
                centerY={centerY}
              />
            )}
          </View>
        </View>
      </ScrollView>

      {/* Warp enter overlays */}
      {isEntering && <WarpOverlay />}

      {showDiscoverSplash && (
        <StageSplash stage={2} portal onReady={handleDiscoverSplashReady} />
      )}

      <StartOverConfirmModal
        open={confirmingStartOver}
        onCancel={() => setConfirmingStartOver(false)}
        onConfirm={() => {
          setConfirmingStartOver(false);
          void doStartOver();
        }}
        isStartingOver={isStartingOver}
        {...startOverCopy(child?.name)}
      />
    </View>
  );
}
