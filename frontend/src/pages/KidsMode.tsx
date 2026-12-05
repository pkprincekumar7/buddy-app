import { useEffect } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { Lock } from 'lucide-react';
import PageLoader from '@/components/shared/PageLoader';
import StageSplash from '@/components/shared/StageSplash';
import { useStageSplash } from '@/hooks/useStageSplash';
import { useAmbientAudio } from '@/lib/AmbientAudioContext';
import { useChildren } from '@/hooks/useChildren';
import { useKidActivity } from '@/hooks/useKidActivity';
import { useKidPowers } from '@/hooks/useKidPowers';
import { useKidQuests } from '@/hooks/useKidQuests';
import { useKidWorlds } from '@/hooks/useKidWorlds';
import { useTts } from '@/lib/TtsContext';
import { speakText, stopSpeech } from '@/lib/tts';
import { childViewHome, isKidsArea, type KidsArea } from '@/lib/childView';
import { AREA_NAMES, AREA_SPLASH, READ_ALOUD, areaOpen, discoverReadAloud } from '@/lib/kidsAreas';
import KidsHeader from '@/components/kids/KidsHeader';
import ReleaseCheckIn from '@/components/kids/ReleaseCheckIn';
import DiscoverPowers from '@/components/kids/DiscoverPowers';
import TransformQuests from '@/components/kids/TransformQuests';
import GrowWorlds from '@/components/kids/GrowWorlds';
import ConnectWins from '@/components/kids/ConnectWins';
import { winsFrom } from '@/lib/kidsWins';
import { areaVars } from '@/components/kids/palette';

/** A circle's "We couldn't load…" card with Try again. */
function LoadAgain({
  message,
  busy,
  onRetry,
}: {
  message: string;
  busy: boolean;
  onRetry: () => void;
}) {
  return (
    <div className="kids-card mx-auto max-w-xl text-center">
      <p className="text-[15px] font-semibold text-kids-body md:text-lg">{message}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={busy}
        className="kids-btn mt-4 h-11 px-6 text-sm md:h-12 md:text-base"
      >
        {busy ? 'Trying…' : 'Try again'}
      </button>
    </div>
  );
}

/**
 * The kids page (docs/child-view-build-plan.md, Phase 2): child view's version of each
 * circle, at `/Kids/:childId/:area`. The stars come from the server (useKidActivity); the
 * read-aloud uses the voice preference the header's voice button sets.
 */
export default function KidsMode() {
  const navigate = useNavigate();
  const location = useLocation();
  const { childId, area: areaParam } = useParams<{ childId: string; area: string }>();
  const area: KidsArea | null = isKidsArea(areaParam) ? areaParam : null;
  const children = useChildren();
  const child = children.list.find((c) => c.id === childId);
  const kid = useKidActivity(childId);
  const powers = useKidPowers(area === 'discover' ? childId : undefined);
  // Grow's worlds and Transform's quests, for their tabs and for Connect's wins.
  const open = (a: KidsArea) =>
    Boolean(child && areaOpen(a, child.progress, kid.activity?.circles_done));
  const growWorlds = useKidWorlds(
    (area === 'grow' || area === 'connect') && open('grow') ? childId : undefined,
  );
  const quests = useKidQuests(
    (area === 'transform' || area === 'connect') && open('transform') ? childId : undefined,
  );
  const { ttsEnabled, toggleTts } = useTts();

  // The circle's avatar video on entry (Grow, Transform), as its parent page plays it; not
  // when coming back. The ambient track and the read-aloud wait for it.
  const splashStage = area ? AREA_SPLASH[area] : undefined;
  // Child view's own intro per circle: once per child, on any device (lib/intros.ts).
  const splashIntro =
    area === 'grow' ? 'kids_grow' : area === 'transform' ? 'kids_transform' : undefined;
  const [splashOn, startSplashTimer, splashWaiting] = useStageSplash(
    0,
    splashIntro ? { childId, key: splashIntro } : undefined,
  );
  const playSplash = splashStage !== undefined && splashOn && area !== null && open(area);
  const { setSuppressed: setAmbientSuppressed } = useAmbientAudio();
  useEffect(() => {
    setAmbientSuppressed(playSplash);
    return () => setAmbientSuppressed(false);
  }, [playSplash, setAmbientSuppressed]);

  useEffect(() => {
    if (!ttsEnabled || !area || playSplash) return;
    // Discover reads the child's own result, so it waits for it.
    if (area === 'discover' && powers.isLoading) return;
    speakText(
      area === 'discover'
        ? discoverReadAloud(powers.powers?.style, powers.powers?.style_line)
        : READ_ALOUD[area],
    );
    return () => stopSpeech();
  }, [
    ttsEnabled,
    area,
    playSplash,
    powers.isLoading,
    powers.powers?.style,
    powers.powers?.style_line,
  ]);

  if (!childId) return <Navigate to="/Home" replace />;
  if (!area) return <Navigate to={childViewHome(childId)} replace />;
  if (children.isLoading || kid.isLoading) return <PageLoader />;
  if (!child) return <Navigate to={childViewHome(childId)} replace />;

  const isOpen = (a: KidsArea) => areaOpen(a, child.progress, kid.activity?.circles_done);
  // Home: back to the circles (the hub it was opened from, or the hub itself when the page
  // was opened directly). As in the prototype there are no tabs: the hub is the way between.
  const home = () =>
    void (location.key !== 'default'
      ? navigate(-1)
      : navigate(childViewHome(childId), { replace: true }));

  return (
    <>
      {/* Hidden while the circle's video plays, then faded in, as the parent pages do. */}
      <motion.div
        className="kids-page"
        style={areaVars(area)}
        // Fades in on every entry, as the parent pages do; hidden while a video plays.
        initial={{ opacity: 0 }}
        animate={{ opacity: playSplash ? 0 : 1 }}
        transition={{ duration: 0.8, ease: 'easeOut' }}
      >
        <KidsHeader
          areaName={AREA_NAMES[area]}
          readAloud={ttsEnabled}
          onHome={home}
          onToggleReadAloud={toggleTts}
        />
        <main key={area} className="kids-enter-up px-4 pb-12 pt-6 sm:px-7">
          {/* A failed read first: without the activity every circle would look locked. */}
          {kid.isLoadingError || !kid.activity ? (
            <div className="kids-card mx-auto max-w-xl text-center">
              <p className="text-[15px] font-semibold text-kids-body md:text-lg">
                We couldn&apos;t load this.
              </p>
              <button
                type="button"
                onClick={() => void kid.refetch()}
                disabled={kid.isFetching}
                className="kids-btn mt-4 h-11 px-6 text-sm md:h-12 md:text-base"
              >
                {kid.isFetching ? 'Trying…' : 'Try again'}
              </button>
            </div>
          ) : !isOpen(area) ? (
            <div className="kids-card mx-auto max-w-xl text-center">
              <Lock className="mx-auto h-8 w-8 text-kids-area" aria-hidden="true" />
              <h1 className="mt-3 font-orbitron text-xl font-black text-kids-text md:text-2xl">
                {AREA_NAMES[area]} opens later
              </h1>
              <p className="mt-3 text-[15px] font-semibold text-kids-body md:text-lg">
                Keep going!
              </p>
            </div>
          ) : area === 'discover' ? (
            powers.isLoading ? (
              <PageLoader />
            ) : powers.powers ? (
              <DiscoverPowers
                childName={child.name}
                avatarUrl={child.avatar_url}
                powers={powers.powers}
                activity={kid.activity}
                send={kid.send}
              />
            ) : (
              <div className="kids-card mx-auto max-w-xl text-center">
                <p className="text-[15px] font-semibold text-kids-body md:text-lg">
                  {powers.notReady
                    ? 'Your powers are still on their way.'
                    : "We couldn't load your powers."}
                </p>
                <button
                  type="button"
                  onClick={() => void powers.refetch()}
                  disabled={powers.isFetching}
                  className="kids-btn mt-4 h-11 px-6 text-sm md:h-12 md:text-base"
                >
                  {powers.isFetching ? 'Looking…' : 'Look again'}
                </button>
              </div>
            )
          ) : area === 'grow' ? (
            growWorlds.isLoading ? (
              <PageLoader />
            ) : growWorlds.worlds ? (
              <GrowWorlds
                worlds={growWorlds.worlds}
                saving={growWorlds.saving}
                addRun={growWorlds.addRun}
                awaitProgress={kid.awaitProgress}
              />
            ) : (
              <LoadAgain
                message="We couldn't load the worlds."
                busy={growWorlds.isFetching}
                onRetry={() => void growWorlds.refetch()}
              />
            )
          ) : area === 'transform' ? (
            quests.isLoading ? (
              <PageLoader />
            ) : quests.quests ? (
              <TransformQuests
                quests={quests.quests}
                sending={quests.sending || kid.sending}
                pick={quests.pick}
                log={quests.log}
                awaitProgress={kid.awaitProgress}
              />
            ) : (
              <LoadAgain
                message="We couldn't load your quests."
                busy={quests.isFetching}
                onRetry={() => void quests.refetch()}
              />
            )
          ) : area === 'release' ? (
            <ReleaseCheckIn
              key={kid.day}
              activity={kid.activity}
              day={kid.day}
              sending={kid.sending}
              send={kid.send}
            />
          ) : growWorlds.isLoading || quests.isLoading ? (
            <PageLoader />
          ) : !growWorlds.worlds || !quests.quests ? (
            // The wins come from the worlds and quests too (Connect opens after Grow and
            // Transform, so both are fetched): without one, the list would quietly be short.
            <LoadAgain
              message="We couldn't load all your wins."
              busy={growWorlds.isFetching || quests.isFetching}
              onRetry={() => {
                if (!growWorlds.worlds) void growWorlds.refetch();
                if (!quests.quests) void quests.refetch();
              }}
            />
          ) : (
            <ConnectWins
              wins={winsFrom({
                activity: kid.activity,
                quests: quests.quests,
                worlds: growWorlds.worlds,
                day: kid.day,
              })}
              childName={child.name}
              childAge={child.age}
              avatarUrl={child.avatar_url}
              activity={kid.activity}
              sending={kid.sending}
              send={kid.send}
            />
          )}
        </main>
      </motion.div>
      <AnimatePresence>
        {playSplash && (
          <StageSplash stage={splashStage} waiting={splashWaiting} onReady={startSplashTimer} />
        )}
      </AnimatePresence>
    </>
  );
}
