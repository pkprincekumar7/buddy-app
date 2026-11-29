import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { cn } from '@/lib/utils';
import { useHideAppBar } from '@/lib/appBar';
import type { SplashEnd } from '@/hooks/useStageSplash';

/**
 * Full-screen stage splash — image for most stages, video for stages 1, 2, 4, and 7.
 *
 * Image lifecycle:
 *   Fades in on load, then onReady() fires so the parent starts its hold timer.
 *   Fade-out is driven by AnimatePresence in the parent.
 *
 * Video lifecycle (stages 1, 2, 4, 7):
 *   Splash fades in (0.3s). Video element fades in when buffered (onCanPlay).
 *   Plays once unmuted. onReady() fires on end so parent can dismiss immediately
 *   (pass delay=0 to useStageSplash). Splash fades out over 0.5s.
 *   onReady says how it ended (`SplashEnd`): `ended`, `skipped` (the Skip button, shown a
 *   moment after the video starts), `failed` (it wouldn't load) or `blocked` (autoplay).
 *
 * While `waiting` (it isn't known yet whether this intro has played: useStageSplash), only
 * the backdrop shows: no video starts that might be cut off a moment later.
 */

const VIDEO_STAGES = new Set([1, 2, 4, 7]);

interface StageSplashProps {
  stage: number;
  /** Discover's portal (the prototype's): the video tinted, with a cyan glow over it, and
   *  onReady fires 3 s after it shows even if it runs longer. Fitted like every stage video
   *  (not the prototype's cover, which zooms it). */
  portal?: boolean;
  /** Only the backdrop, no video yet (useStageSplash's `waiting`). */
  waiting?: boolean;
  onReady?: (how: SplashEnd) => void;
}

/** How long the Discover portal plays before it moves on. */
const PORTAL_MS = 3000;
/** How long a video plays before its Skip button shows: a tap on the way in isn't a skip. */
const SKIP_AFTER_MS = 1000;

export default function StageSplash({
  stage,
  portal = false,
  waiting = false,
  onReady,
}: StageSplashProps) {
  const padded = String(stage).padStart(2, '0');
  const isVideo = VIDEO_STAGES.has(stage);
  const theme = 'dark';
  // No app bar behind the splash: the page it opens over shows none until it's revealed.
  useHideAppBar(true);

  return (
    <motion.div
      initial={{ opacity: isVideo ? 0 : 1 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.5, ease: 'easeInOut' }}
      className="fixed inset-0 z-[100] bg-background"
    >
      {waiting ? null : isVideo ? (
        <VideoSplash
          src={`/app-assets/avatars/stage-${padded}-${theme}.mp4`}
          portal={portal}
          onReady={onReady}
        />
      ) : (
        <ImageSplash
          src={`/app-assets/avatars/stage-${padded}-${theme}.png`}
          stage={stage}
          onReady={onReady}
        />
      )}
    </motion.div>
  );
}

// ─── Video variant ────────────────────────────────────────────────────────────

function VideoSplash({
  src,
  portal,
  onReady,
}: {
  src: string;
  portal: boolean;
  onReady?: (how: SplashEnd) => void;
}) {
  const firedRef = useRef(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoReady, setVideoReady] = useState(false);
  const [canSkip, setCanSkip] = useState(false);

  const finish = useCallback(
    (how: SplashEnd) => {
      if (firedRef.current) return;
      firedRef.current = true;
      onReady?.(how);
    },
    [onReady],
  );
  const handleEnded = useCallback(() => finish('ended'), [finish]);

  // The Skip button, a moment after the video shows.
  useEffect(() => {
    if (!videoReady) return;
    const id = setTimeout(() => setCanSkip(true), SKIP_AFTER_MS);
    return () => clearTimeout(id);
  }, [videoReady]);

  // Unmuted autoplay is frequently blocked by the browser (most reliably on a
  // plain page load/refresh, rather than after in-app navigation) — a blocked
  // `autoPlay` attribute never fires `ended` or `error`, so onReady would
  // never fire and the caller's content stays hidden forever. Calling .play()
  // explicitly surfaces that as a rejected promise, so a block can fall back
  // to skipping the splash immediately instead of hanging.
  useEffect(() => {
    videoRef.current?.play().catch((err: unknown) => {
      console.warn('[StageSplash] Autoplay blocked, skipping splash:', err);
      finish('blocked');
    });
  }, [finish]);

  // The portal moves on 3 s after the video shows, as the prototype's does, however long the
  // video is. Counted from then, not from mount: a slow load would otherwise use up the 3 s
  // before anything is seen.
  useEffect(() => {
    if (!portal || !videoReady) return;
    const id = setTimeout(handleEnded, PORTAL_MS);
    return () => clearTimeout(id);
  }, [portal, videoReady, handleEnded]);

  const video = (
    <video
      ref={videoRef}
      src={src}
      preload="auto"
      muted={false}
      playsInline
      onCanPlay={() => setVideoReady(true)}
      onEnded={handleEnded}
      onError={() => finish('failed')}
      style={{
        opacity: videoReady ? 1 : 0,
        transition: 'opacity 0.4s ease',
      }}
      className={cn('h-full w-full object-contain', portal && 'stage-portal-video')}
    />
  );
  const skip = canSkip && (
    <button
      type="button"
      onClick={() => {
        videoRef.current?.pause();
        finish('skipped');
      }}
      className="absolute bottom-[max(1.5rem,env(safe-area-inset-bottom))] right-6 rounded-full px-5 py-2.5 text-sm font-semibold tracking-wide"
      style={{
        background: 'rgb(0 0 0 / .45)',
        border: '1px solid rgb(255 255 255 / .35)',
        color: 'rgb(255 255 255 / .92)',
        backdropFilter: 'blur(6px)',
      }}
    >
      Skip
    </button>
  );
  return (
    <>
      {video}
      {portal && <div className="stage-portal-glow" aria-hidden="true" />}
      {skip}
    </>
  );
}

// ─── Image variant ────────────────────────────────────────────────────────────

function ImageSplash({
  src,
  stage,
  onReady,
}: {
  src: string;
  stage: number;
  onReady?: (how: SplashEnd) => void;
}) {
  const [imageReady, setImageReady] = useState(false);

  const handleLoad = useCallback(() => {
    setImageReady(true);
    onReady?.('ended');
  }, [onReady]);

  return (
    <motion.img
      src={src}
      alt={`Stage ${stage}`}
      initial={{ opacity: 0, scale: 1.04 }}
      animate={imageReady ? { opacity: 1, scale: 1 } : { opacity: 0, scale: 1.04 }}
      transition={{ duration: 1.0, ease: 'easeOut' }}
      className="h-full w-full object-contain"
      onLoad={handleLoad}
      onError={handleLoad}
    />
  );
}
