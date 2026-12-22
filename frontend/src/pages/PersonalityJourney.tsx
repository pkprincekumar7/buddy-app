import { useEffect, useLayoutEffect, useState, useCallback, useRef } from 'react';
import { usePageTop } from '@/hooks/usePageTop';
import { useHideAppBar } from '@/lib/appBar';
import PageLoader from '@/components/shared/PageLoader';
import { useLocation, useNavigate, useParams } from 'react-router';
import { motion, AnimatePresence } from 'framer-motion';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/AuthContext';
import { useTts } from '@/lib/TtsContext';
import { discover } from '@/api/discover';
import { useJourney } from '@/hooks/useJourney';
import { useMediaQuery } from '@/hooks/use-mobile';
import { useStartOver } from '@/hooks/useStartOver';
import { cn } from '@/lib/utils';
import StageSplash from '@/components/shared/StageSplash';
import { ConfirmModal as StartOverConfirmModal } from '@/components/shared/StartOverButton';
import { startOverCopy } from '@/lib/startOverCopy';
import { useViewMode } from '@/lib/ViewModeContext';
import { useKidActivity } from '@/hooks/useKidActivity';
import { kidsPath, type KidsArea } from '@/lib/childView';
import { useAmbientAudio } from '@/lib/AmbientAudioContext';
import { introState, loadIntros, markIntro, markIntroHere } from '@/lib/intros';
import type { IntroKey } from '@/api/children';
import type { SplashEnd } from '@/hooks/useStageSplash';

type Phase = 1 | 2;

// The circle the hub's glowing spoke + traveling dots point to — the next
// step in the Discover → Grow → Transform → Release → Connect flow the user
// hasn't reached yet, so the animation always leads toward the frontier
// circle instead of staying pinned on Discover. null once every step —
// including Connect — has been visited, so nothing is pointed at.
type ActiveDimension = 'discover' | 'grow' | 'transform' | 'release' | 'connect' | null;

// ── Phase 1: Buddy Orb ────────────────────────────────────────────────────

/** The orb screen's heading: the prototype's clamp(28px, 4vw, 42px), and no more than 5.5vh,
 *  so on a short window it stays two lines that fit above the orb. */
const HEADING_SIZE = 'clamp(28px, min(4vw, 5.5vh), 42px)';
/** The heading's gap above the orb, and its least room below the page top: kept small so the
 *  orb has the most room to grow. */
const HEADING_GAP = 20;
const HEADING_MARGIN = 4;
/** The orb's largest radius, 440px across (past the prototype's 300px): on a laptop it fills
 *  the room the heading leaves, never more than that room or 36vmin. */
const ORB_MAX_RADIUS = 220;

function BuddyOrbScreen({
  childName,
  isAnalyzing,
  onTap,
}: {
  childName: string;
  isAnalyzing: boolean;
  /** Gets the orb's centre on screen, which the warp's zoom goes into. */
  onTap: (center: { x: number; y: number }) => void;
}) {
  // The orb's centre is the window's (50vh), where the warp's stars start.
  const screenRef = useRef<HTMLDivElement>(null);
  const top = usePageTop(screenRef, 112);
  // Its radius (36vmin, 72px to ORB_MAX_RADIUS) also leaves the heading room on a short window:
  // HEADING_GAP above the orb and HEADING_MARGIN inside the page (which starts under the Back
  // row and clips anything above it). The heading (HEADING_SIZE) shrinks on a short window too.
  const headingRef = useRef<HTMLDivElement>(null);
  const [headingH, setHeadingH] = useState(0);
  useLayoutEffect(() => {
    const measure = () => setHeadingH(headingRef.current?.offsetHeight ?? 0);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isAnalyzing]);
  const r = `clamp(72px, min(36vmin, 50vh - ${top + headingH + HEADING_GAP + HEADING_MARGIN}px), ${ORB_MAX_RADIUS}px)`;
  return (
    <div ref={screenRef} className="relative" style={{ minHeight: '100vh', width: '100%' }}>
      {/* Text above — heading bottom pinned 32px above orb top */}
      <div
        ref={headingRef}
        // The window's width, not the page column's (max-w-lg, which wrapped it onto three
        // lines): the prototype's heading has the screen, up to its own 640px.
        className="absolute left-1/2 w-screen px-6 text-center"
        style={{
          top: `calc(50vh - ${top}px - ${r} - ${HEADING_GAP}px)`,
          transform: 'translate(-50%, -100%)',
        }}
      >
        {/* CSS entrances, not framer's: framer ran these as Web Animations and, as each
            ended, dropped them a frame before writing the end value, so they blinked out
            (index.css .journey-*-in). */}
        <motion.div initial={false} className="journey-heading-in">
          {/* The prototype's eyebrow over the heading. */}
          <p
            className="mb-4 font-rajdhani font-bold uppercase"
            style={{
              fontSize: 12,
              letterSpacing: '0.4em',
              // The spacing trails the last letter too; as much on the left keeps it centred.
              paddingLeft: '0.4em',
              color: 'rgb(var(--constellation-cyan-bright-rgb))',
            }}
          >
            Your child&apos;s next chapter
          </p>
          {isAnalyzing ? (
            <div className="flex flex-col items-center gap-4">
              <h1
                className="mx-auto font-orbitron text-white"
                style={{
                  fontWeight: 700,
                  fontSize: HEADING_SIZE,
                  lineHeight: 1.25,
                  maxWidth: 640,
                  textWrap: 'pretty',
                }}
              >
                Preparing{' '}
                <span style={{ color: 'rgb(var(--constellation-cyan-rgb))' }}>
                  {childName}&apos;s
                </span>{' '}
                profile
              </h1>
              <div className="flex gap-2">
                {[0, 0.15, 0.3].map((delay, i) => (
                  <motion.span
                    key={i}
                    animate={{ y: [0, -7, 0] }}
                    transition={{ duration: 0.7, repeat: Infinity, delay, ease: 'easeInOut' }}
                    className="block h-2 w-2 rounded-full"
                    style={{ background: 'rgb(var(--constellation-cyan-bright-rgb))' }}
                  />
                ))}
              </div>
            </div>
          ) : (
            <h1
              className="mx-auto font-orbitron text-white"
              style={{
                fontWeight: 700,
                fontSize: HEADING_SIZE,
                lineHeight: 1.25,
                maxWidth: 640,
                textWrap: 'pretty',
              }}
            >
              Click here to begin your child&apos;s{' '}
              <span style={{ color: 'rgb(var(--constellation-cyan-rgb))' }}>transformation</span>
            </h1>
          )}
        </motion.div>
      </div>

      {/* Orb centred on the window's centre (50vh) */}
      <div
        className="absolute"
        style={{
          left: '50%',
          top: `calc(50vh - ${top}px - ${r})`,
          transform: 'translateX(-50%)',
        }}
      >
        <motion.button
          // The orb is the page's one control; without a name a screen reader says "button".
          aria-label={isAnalyzing ? 'Analysing your answers' : 'Enter the circles'}
          aria-disabled={isAnalyzing || undefined}
          onClick={
            isAnalyzing
              ? undefined
              : (e) => {
                  const b = e.currentTarget.getBoundingClientRect();
                  onTap({ x: b.left + b.width / 2, y: b.top + b.height / 2 });
                }
          }
          whileTap={isAnalyzing ? undefined : { scale: 0.94 }}
          className={cn(
            'journey-orb-in relative focus:outline-hidden',
            isAnalyzing ? 'cursor-default' : 'cursor-pointer',
          )}
          initial={false}
          // No button transition (index.css): framer's press scale writes its end value at
          // the end, which a transition would animate again.
          style={{ transition: 'none' }}
        >
          <svg
            viewBox="0 0 350 350"
            xmlns="http://www.w3.org/2000/svg"
            style={{
              display: 'block',
              overflow: 'visible',
              width: `calc(2 * ${r})`,
              height: `calc(2 * ${r})`,
            }}
          >
            <style>{`
            @keyframes buddySpin {
              from { transform: rotate(0deg); }
              to   { transform: rotate(360deg); }
            }
            @keyframes buddySpinRev {
              from { transform: rotate(0deg); }
              to   { transform: rotate(-360deg); }
            }
            @keyframes buddyGoldBreathe {
              0%, 100% { transform: scale(1); }
              50%       { transform: scale(1.04); }
            }
            @keyframes buddyGoldPulse {
              0%, 100% { transform: scale(1); }
              50%       { transform: scale(1.10); }
            }
          `}</style>

            <defs>
              {/* Warm gold → cyan → deep teal gradient for inner sphere */}
              <radialGradient id="buddyCoreGrad" cx="50%" cy="42%" r="60%">
                <stop offset="0%" stopColor="rgb(var(--constellation-gold-cream-rgb))" />
                <stop offset="22%" stopColor="rgb(var(--constellation-gold-bright-rgb))" />
                <stop offset="52%" stopColor="rgb(var(--constellation-cyan-rgb))" />
                <stop offset="100%" stopColor="rgb(var(--constellation-cyan-deep-rgb))" />
              </radialGradient>
              {/* Soft gold halo between rings */}
              <radialGradient id="buddyGoldHalo" cx="50%" cy="50%" r="50%">
                <stop offset="55%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0)" />
                <stop offset="82%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0.30)" />
                <stop offset="100%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0)" />
              </radialGradient>
            </defs>

            {/* ① Outer dotted ring — rotates clockwise 18s */}
            <g
              style={{ animation: 'buddySpin 18s linear infinite', transformOrigin: '175px 175px' }}
            >
              <circle
                cx="175"
                cy="175"
                r="150"
                fill="none"
                stroke="rgb(var(--constellation-cyan-bright-rgb))"
                strokeWidth="3"
                strokeDasharray="4 8"
                opacity="0.65"
              />
            </g>

            {/* ② Inner segmented ring — counter-rotates 26s */}
            <g
              style={{
                animation: 'buddySpinRev 26s linear infinite',
                transformOrigin: '175px 175px',
              }}
            >
              {/* Dark base ring */}
              <circle
                cx="175"
                cy="175"
                r="124"
                fill="none"
                stroke="rgb(var(--constellation-teal-deep-rgb))"
                strokeWidth="11"
                opacity="0.55"
              />
              {/* Cyan segments on top */}
              <circle
                cx="175"
                cy="175"
                r="124"
                fill="none"
                stroke="rgb(var(--constellation-cyan-bright-rgb))"
                strokeWidth="11"
                strokeDasharray="20 12 46 12 20 70"
                opacity="0.9"
              />
            </g>

            {/* ③ Thin separator ring */}
            <circle
              cx="175"
              cy="175"
              r="98"
              fill="none"
              stroke="rgb(var(--constellation-slate-navy-rgb))"
              strokeWidth="1"
              opacity="0.5"
            />

            {/* ④ Gold halo atmosphere */}
            <circle
              cx="175"
              cy="175"
              r="101"
              fill="url(#buddyGoldHalo)"
              style={{
                animation: 'buddyGoldPulse 3.6s ease-in-out infinite',
                transformOrigin: '175px 175px',
              }}
            />

            {/* ⑤ Inner sphere — breathing */}
            <circle
              cx="175"
              cy="175"
              r="63"
              fill="url(#buddyCoreGrad)"
              style={{
                animation: 'buddyGoldBreathe 3.2s ease-in-out infinite',
                transformOrigin: '175px 175px',
              }}
            />

            {/* ⑥ Gold accent dashes — fast spin 6s */}
            <g
              style={{ animation: 'buddySpin 6s linear infinite', transformOrigin: '175px 175px' }}
            >
              <circle
                cx="175"
                cy="175"
                r="76"
                fill="none"
                stroke="rgb(var(--constellation-gold-bright-rgb))"
                strokeWidth="1.6"
                strokeDasharray="14 206"
                opacity="0.85"
                style={{
                  filter: 'drop-shadow(0 0 6px rgb(var(--constellation-gold-glow2-rgb) / 0.9))',
                }}
              />
            </g>

            {/* ⑦ Lightning bolt (polygon from clip-path in HTML, converted to SVG path) */}
            <path
              d="M175 152.5 L155 185 L170 185 L160 210 L195 172.5 L177.5 172.5 Z"
              fill="rgb(var(--constellation-navy-rgb))"
              opacity="0.9"
            />
          </svg>
        </motion.button>
      </div>

      {/* Text below orb — 32px gap below orb bottom */}
      {!isAnalyzing && (
        <motion.p
          initial={false}
          className="journey-hint-in"
          style={{
            position: 'absolute',
            left: '50%',
            top: `calc(50vh - ${top}px + ${r} + 32px)`,
            transform: 'translateX(-50%)',
            whiteSpace: 'nowrap',
            fontFamily: 'sans-serif',
            fontWeight: 700,
            fontSize: '12.5px',
            letterSpacing: '0.22em',
            textTransform: 'uppercase',
            color: 'rgb(var(--constellation-slate-dark-rgb))',
          }}
        >
          Tap the core to enter the zone
        </motion.p>
      )}
    </div>
  );
}

// ── Phase 2: Buddy Nav (matches HTML exactly) ────────────────────────────

const NODE_STYLE = {
  position: 'absolute' as const,
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  width: 92,
  height: 92,
  transform: 'translate(-50%, -50%)',
  zIndex: 2,
};

const ACTIVE_INNER: React.CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: '50%',
  background:
    'radial-gradient(circle at 38% 32%,rgb(var(--constellation-cyan-pale-rgb)),rgb(var(--constellation-cyan-rgb)) 42%,rgb(var(--constellation-cyan-deep-rgb)) 100%)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'pointer',
  position: 'relative',
  zIndex: 2,
};

/** A tapped circle's ring before it opens (the prototype's `sel` shadow). */
const SELECTED_GLOW =
  '0 0 0 3px rgb(var(--constellation-cyan-rgb) / .9), 0 0 26px rgb(var(--constellation-cyan-rgb)), 0 0 46px rgb(var(--constellation-cyan-bright-rgb) / .6)';
/** How long a tapped circle shows its ring before its page opens. */
const SELECT_MS = 200;

/** A locked circle's icon stroke (the prototype's #1b232b). */
const LOCKED_ICON = '#1b232b';

const INACTIVE_INNER: React.CSSProperties = {
  width: 54,
  height: 54,
  borderRadius: '50%',
  background:
    'radial-gradient(circle at 38% 32%,#cbd6dd,rgb(var(--constellation-slate-deep-rgb)) 55%,#2a333c 100%)',
  boxShadow: '0 0 10px rgb(var(--constellation-slate-deep-rgb) / .4)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  cursor: 'not-allowed',
  position: 'relative',
  zIndex: 2,
};

const NODE_LABEL: React.CSSProperties = {
  position: 'absolute',
  top: '100%',
  left: '50%',
  transform: 'translateX(-50%)',
  marginTop: 10,
  fontWeight: 700,
  fontSize: 14,
  color: 'rgb(var(--constellation-text-frost-rgb))',
  whiteSpace: 'nowrap',
};

// A dimension circle that is either fully active (cyan, pulsing ring, clickable) or
// locked (dim slate, static ring, non-interactive) depending on journey progress.
function DimensionNode({
  position,
  animationDelay,
  onClick,
  locked,
  highlighted,
  selected = false,
  iconPaths,
  label,
}: {
  position: React.CSSProperties;
  animationDelay: string;
  onClick: () => void;
  locked: boolean;
  // True when this is the frontier circle the hub's spoke/dots point to —
  // gets the faster double-ring pulse + animated glow instead of the
  // standard single-ring look every other unlocked circle uses.
  highlighted: boolean;
  /** Tapped: ringed for a moment before its page opens. */
  selected?: boolean;
  iconPaths: React.ReactNode;
  label: string;
}) {
  return (
    <div
      role="button"
      tabIndex={locked ? -1 : 0}
      aria-disabled={locked}
      onClick={locked ? undefined : onClick}
      onKeyDown={
        locked
          ? undefined
          : (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onClick();
              }
            }
      }
      style={{
        ...NODE_STYLE,
        ...position,
        animation: `nodeIn .75s cubic-bezier(.16,1,.3,1) ${animationDelay} both`,
        cursor: locked ? 'not-allowed' : 'pointer',
      }}
    >
      <div
        style={{
          position: 'absolute',
          inset: 0,
          borderRadius: '50%',
          border: locked
            ? '1.5px solid rgb(var(--constellation-slate-deep-rgb))'
            : '1.5px solid rgb(var(--constellation-cyan-bright-rgb))',
          opacity: locked ? 0.4 : 0.5,
        }}
      />
      {!locked && highlighted && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            border: '2px solid rgb(var(--constellation-cyan-paler-rgb))',
            animation: 'nodePulse 1.7s ease-out infinite',
          }}
        />
      )}
      {!locked && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            borderRadius: '50%',
            border: '1.5px solid rgb(var(--constellation-cyan-rgb))',
            animation: highlighted
              ? 'nodePulse 1.7s ease-out .85s infinite'
              : 'nodePulse 2.6s ease-out infinite',
          }}
        />
      )}
      <div
        className={locked ? undefined : 'hub-disc'}
        style={
          locked
            ? INACTIVE_INNER
            : selected
              ? { ...ACTIVE_INNER, boxShadow: SELECTED_GLOW }
              : highlighted
                ? { ...ACTIVE_INNER, animation: 'ctaGlow 1.7s ease-in-out infinite' }
                : { ...ACTIVE_INNER, boxShadow: '0 0 20px rgb(var(--constellation-cyan-rgb) / .5)' }
        }
      >
        <svg
          viewBox="0 0 24 24"
          style={{
            width: 23,
            height: 23,
            stroke: locked ? LOCKED_ICON : 'rgb(var(--constellation-navy-rgb))',
            fill: 'none',
            strokeWidth: 2.2,
          }}
        >
          {iconPaths}
        </svg>
      </div>
      <div
        className="font-rajdhani"
        style={{
          ...NODE_LABEL,
          ...(locked ? { color: 'rgb(var(--constellation-slate-dark-rgb))' } : {}),
        }}
      >
        {label}
      </div>
    </div>
  );
}

function DimensionCirclesScreen({
  childName,
  onConnect,
  onDiscover,
  onGoHome,
  onGrow,
  onTransform,
  onRelease,
  onStartAgain,
  childView = false,
  enabled,
  current,
}: {
  childName: string;
  onConnect: () => void;
  onDiscover: () => void;
  onGoHome: () => void;
  onGrow: () => void;
  onTransform: () => void;
  onRelease: () => void;
  /** Hidden when absent (child view: a child can't delete their own journey). */
  onStartAgain?: () => void;
  /** Child view: the "Superpower" eyebrow on top, and Start Again greyed out, "Completed". */
  childView?: boolean;
  enabled: {
    grow: boolean;
    transform: boolean;
    release: boolean;
    connect: boolean;
  };
  current: ActiveDimension;
}) {
  const ringAreaRef = useRef<HTMLDivElement>(null);
  const [ringScale, setRingScale] = useState(1);
  // The hub is centred on the window's centre (50vh), where the warp's stars start: the ring
  // area's page top is taken off, and the focus-in scales about the same point (the ring area
  // sits below the eyebrow in child view).
  const ringPageTop = usePageTop(ringAreaRef, 112);
  const [ringTop, setRingTop] = useState(0);
  useLayoutEffect(() => {
    setRingTop(ringAreaRef.current?.offsetTop ?? 0);
  }, [childView]);
  const isMobile = useMediaQuery('(max-width: 639px)');
  // Discover's tooltip, on devices that hover (a phone's tap would only flash it).
  const canHover = useMediaQuery('(hover: hover)');
  const [tip, setTip] = useState(false);
  const firstName = childName.trim().split(/\s+/)[0] ?? childName;

  // A tapped circle shows its ring for a moment, then opens (the prototype's `sel`).
  const [selected, setSelected] = useState<string | null>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(openTimer.current), []);
  const pick = (key: string, open: () => void) => () => {
    if (selected) return;
    setSelected(key);
    setTip(false);
    openTimer.current = setTimeout(() => {
      open();
      // Cleared once it's opening, so the hub is usable again if it's still there (a dialog,
      // a failed open, or coming back to it).
      setSelected(null);
    }, SELECT_MS);
  };

  // Exact match to HTML's watchRing: scale ring to fit available space.
  // Depends on isMobile (from the shared media-query hook) rather than
  // re-deriving it from window.innerWidth here, so this effect and the
  // breakpoint state can't disagree with each other or with any other
  // consumer of the same breakpoint elsewhere in the app.
  useEffect(() => {
    const measure = () => {
      const el = ringAreaRef.current;
      if (!el) return;
      // Layout size (not the rect, which the entrance animation scales). The ring is centred on
      // the window's centre, not the area's, so it fits the room above and below that point.
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (!w || !h) return;
      const c = window.innerHeight / 2 - ringPageTop;
      const room = 2 * Math.max(0, Math.min(c, h - c));
      const s = isMobile ? Math.min(w / 488, room / 560, 1) : Math.min(w / 730, room / 730, 1);
      setRingScale((prev) => (Math.abs(s - prev) > 0.005 ? s : prev));
    };
    measure();
    const id = setInterval(measure, 250);
    window.addEventListener('resize', measure);
    return () => {
      clearInterval(id);
      window.removeEventListener('resize', measure);
    };
  }, [isMobile, ringPageTop]);

  const SK = isMobile ? 'spokeDrawSm' : 'spokeDraw';
  const SD = isMobile ? '200' : '260';
  const SP = isMobile
    ? {
        connect: 'M350 350 L177 250',
        transform: 'M350 350 L523 250',
        release: 'M350 350 L523 450',
        grow: 'M350 350 L177 450',
        startAgain: 'M350 350 L350 550',
        discover: 'M350 350 L350 150',
      }
    : {
        connect: 'M350 350 L125 220',
        transform: 'M350 350 L575 220',
        release: 'M350 350 L575 480',
        grow: 'M350 350 L125 480',
        startAgain: 'M350 350 L350 610',
        discover: 'M350 350 L350 90',
      };
  const NP = isMobile
    ? {
        connect: { left: '25.27%', top: '35.71%' },
        discover: { left: '50%', top: '21.43%' },
        transform: { left: '74.73%', top: '35.71%' },
        release: { left: '74.73%', top: '64.29%' },
        grow: { left: '25.27%', top: '64.29%' },
        startAgain: { left: '50%', top: '78.57%' },
      }
    : {
        connect: { left: '17.86%', top: '31.43%' },
        discover: { left: '50%', top: '12.86%' },
        transform: { left: '82.14%', top: '31.43%' },
        release: { left: '82.14%', top: '68.57%' },
        grow: { left: '17.86%', top: '68.57%' },
        startAgain: { left: '50%', top: '87.14%' },
      };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'space-between',
        minHeight: '100vh',
        padding: '0 0 18px',
        transformOrigin: `50% calc(${ringTop}px + 50vh - ${ringPageTop}px)`,
        animation: 'scopeFocus 2.4s cubic-bezier(.22,.9,.25,1) both',
        width: '100vw',
        marginLeft: 'calc(50% - 50vw)',
      }}
    >
      <style>{`
        @keyframes tagBob {
          0%,100% { transform: translate(-50%,-118%); }
          50%      { transform: translate(-50%,-118%) translateY(-4px); }
        }
        @keyframes nodePulse {
          0%   { transform: scale(.85); opacity: .7; }
          100% { transform: scale(1.35); opacity: 0; }
        }
        @keyframes spokeDraw {
          from { stroke-dashoffset: 260; }
          to   { stroke-dashoffset: 0; }
        }
        @keyframes spokeDrawSm {
          from { stroke-dashoffset: 200; }
          to   { stroke-dashoffset: 0; }
        }
        @keyframes lineGlow {
          0%,100% { opacity:.45; filter: drop-shadow(0 0 3px rgb(var(--constellation-cyan-rgb) / .75)); }
          50%     { opacity:.85; filter: drop-shadow(0 0 8px rgb(var(--constellation-cyan-rgb) / 1)); }
        }
        @keyframes hubIn {
          0%   { opacity: 0; transform: translate(-50%,-50%) scale(.1) rotate(-90deg); }
          100% { opacity: 1; transform: translate(-50%,-50%) scale(1)   rotate(0deg); }
        }
        @keyframes nodeIn {
          0%   { opacity: 0; transform: translate(-50%,-50%) scale(.2); }
          100% { opacity: 1; transform: translate(-50%,-50%) scale(1); }
        }
        @keyframes scopeFocus {
          0%   { opacity:0; transform:scale(1.14); filter:blur(9px); }
          45%  { opacity:1; }
          100% { opacity:1; transform:scale(1);    filter:blur(0px); }
        }
        @keyframes fadeUp { from { opacity:0; transform:translateY(12px); } to { opacity:1; transform:translateY(0); } }
        @keyframes fadeIn  { from { opacity:0; } to { opacity:1; } }
        @keyframes buddySpin    { to { transform: rotate(360deg); } }
        @keyframes buddySpinRev { to { transform: rotate(-360deg); } }
        @keyframes buddyGoldBreathe {
          0%,100% { filter: drop-shadow(0 0 14px rgb(var(--constellation-gold-glow-rgb) / .65)) drop-shadow(0 0 30px rgb(var(--constellation-cyan-rgb) / .45)); }
          50%     { filter: drop-shadow(0 0 26px rgb(var(--constellation-gold-glow2-rgb) / .95)) drop-shadow(0 0 54px rgb(var(--constellation-cyan-rgb) / .55)); }
        }
        @keyframes buddyGoldPulse {
          0%,100% { opacity: .55; }
          50%     { opacity: 1; }
        }
        @keyframes ctaGlow {
          0%,100% { box-shadow: 0 0 22px rgb(var(--constellation-cyan-rgb) / .9),0 0 46px rgb(var(--constellation-cyan-bright-rgb) / .55); }
          50%     { box-shadow: 0 0 36px rgb(var(--constellation-cyan-rgb) / 1),0 0 74px rgb(var(--constellation-cyan-bright-rgb) / .9); }
        }
      `}</style>

      {childView && (
        <div
          className="font-rajdhani"
          style={{
            paddingTop: 18,
            fontWeight: 700,
            fontSize: 12,
            letterSpacing: '.4em',
            textTransform: 'uppercase',
            color: 'rgb(var(--constellation-cyan-bright-rgb))',
            animation: 'fadeUp .7s ease .5s both',
          }}
        >
          Superpower
        </div>
      )}

      {/* Ring area */}
      <div ref={ringAreaRef} style={{ flex: 1, minHeight: 0, width: '100%', position: 'relative' }}>
        <div
          style={{
            position: 'absolute',
            left: '50%',
            top: `calc(50vh - ${ringPageTop}px)`,
            width: 700,
            height: 700,
            transform: `translate(-50%, -50%) scale(${ringScale})`,
            zIndex: 1,
          }}
        >
          {/* SVG spokes */}
          <svg
            viewBox="0 0 700 700"
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              overflow: 'visible',
            }}
          >
            {current && (
              <defs>
                <path id="p-hub-disc" d={SP[current]} />
              </defs>
            )}
            <path
              d={SP.connect}
              fill="none"
              stroke="rgb(var(--constellation-cyan-bright-rgb))"
              strokeWidth={current === 'connect' ? 3.4 : 1.6}
              strokeDasharray={SD}
              style={
                current === 'connect'
                  ? {
                      animation: `${SK} .8s ease .35s both, lineGlow 3.4s ease-in-out 1.1s infinite`,
                    }
                  : { opacity: 0.4, animation: `${SK} .8s ease .35s both` }
              }
            />
            <path
              d={SP.transform}
              fill="none"
              stroke="rgb(var(--constellation-cyan-bright-rgb))"
              strokeWidth={current === 'transform' ? 3.4 : 1.6}
              strokeDasharray={SD}
              style={
                current === 'transform'
                  ? {
                      animation: `${SK} .8s ease .45s both, lineGlow 3.4s ease-in-out 1.1s infinite`,
                    }
                  : { opacity: 0.4, animation: `${SK} .8s ease .45s both` }
              }
            />
            <path
              d={SP.release}
              fill="none"
              stroke="rgb(var(--constellation-cyan-bright-rgb))"
              strokeWidth={current === 'release' ? 3.4 : 1.6}
              strokeDasharray={SD}
              style={
                current === 'release'
                  ? {
                      animation: `${SK} .8s ease .55s both, lineGlow 3.4s ease-in-out 1.1s infinite`,
                    }
                  : { opacity: 0.4, animation: `${SK} .8s ease .55s both` }
              }
            />
            <path
              d={SP.grow}
              fill="none"
              stroke="rgb(var(--constellation-cyan-bright-rgb))"
              strokeWidth={current === 'grow' ? 3.4 : 1.6}
              strokeDasharray={SD}
              style={
                current === 'grow'
                  ? {
                      animation: `${SK} .8s ease .5s both, lineGlow 3.4s ease-in-out 1.1s infinite`,
                    }
                  : { opacity: 0.4, animation: `${SK} .8s ease .5s both` }
              }
            />
            <path
              d={SP.startAgain}
              fill="none"
              stroke="rgb(var(--constellation-slate-deep-rgb))"
              strokeWidth="1.1"
              strokeDasharray={SD}
              style={{ opacity: 0.22, animation: `${SK} .8s ease .6s both` }}
            />
            <path
              d={SP.discover}
              fill="none"
              stroke="rgb(var(--constellation-cyan-bright-rgb))"
              strokeWidth={current === 'discover' ? 3.4 : 1.6}
              strokeDasharray={SD}
              style={
                current === 'discover'
                  ? {
                      animation: `${SK} .8s ease .3s both, lineGlow 3.4s ease-in-out 1.1s infinite`,
                    }
                  : { opacity: 0.4, animation: `${SK} .8s ease .3s both` }
              }
            />
            {current && (
              <>
                <circle
                  r="3.2"
                  fill="rgb(var(--constellation-cyan-pale-rgb))"
                  style={{ filter: 'drop-shadow(0 0 4px rgb(var(--constellation-cyan-rgb) / 1))' }}
                >
                  <animateMotion dur="1.7s" repeatCount="indefinite" begin="1.2s">
                    <mpath href="#p-hub-disc" />
                  </animateMotion>
                </circle>
                <circle
                  r="2.8"
                  fill="rgb(var(--constellation-cyan-pale-rgb))"
                  style={{ filter: 'drop-shadow(0 0 4px rgb(var(--constellation-cyan-rgb) / 1))' }}
                >
                  <animateMotion dur="1.7s" repeatCount="indefinite" begin="2.05s">
                    <mpath href="#p-hub-disc" />
                  </animateMotion>
                </circle>
              </>
            )}
          </svg>

          {/* Center Hub */}
          <div
            onClick={onGoHome}
            style={{
              position: 'absolute',
              left: '50%',
              top: '50%',
              width: 190,
              height: 190,
              transform: 'translate(-50%,-50%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              zIndex: 3,
              cursor: 'pointer',
              animation: 'hubIn .95s cubic-bezier(.16,1,.3,1) both',
            }}
          >
            <svg
              viewBox="0 0 190 190"
              width="190"
              height="190"
              style={{ position: 'absolute', inset: 0, overflow: 'visible' }}
            >
              <defs>
                <path id="hubTextPath" d="M95,49 A46,46 0 1,1 94.9,49" />
                <radialGradient id="coreGradHub" cx="50%" cy="42%" r="60%">
                  <stop offset="0%" stopColor="rgb(var(--constellation-gold-cream-rgb))" />
                  <stop offset="22%" stopColor="rgb(var(--constellation-gold-bright-rgb))" />
                  <stop offset="52%" stopColor="rgb(var(--constellation-cyan-rgb))" />
                  <stop offset="100%" stopColor="rgb(var(--constellation-cyan-deep-rgb))" />
                </radialGradient>
                <radialGradient id="goldHaloHub" cx="50%" cy="50%" r="50%">
                  <stop offset="55%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0)" />
                  <stop offset="82%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0.30)" />
                  <stop offset="100%" stopColor="rgb(var(--constellation-gold-glow-rgb) / 0)" />
                </radialGradient>
              </defs>
              <g
                style={{ animation: 'buddySpin 18s linear infinite', transformOrigin: '95px 95px' }}
              >
                <circle
                  cx="95"
                  cy="95"
                  r="86"
                  fill="none"
                  stroke="rgb(var(--constellation-cyan-bright-rgb))"
                  strokeWidth="2.4"
                  strokeDasharray="3.5 6.5"
                  opacity="0.65"
                />
              </g>
              <g
                style={{
                  animation: 'buddySpinRev 26s linear infinite',
                  transformOrigin: '95px 95px',
                }}
              >
                <circle
                  cx="95"
                  cy="95"
                  r="71"
                  fill="none"
                  stroke="rgb(var(--constellation-teal-deep-rgb))"
                  strokeWidth="8"
                  opacity="0.55"
                />
                <circle
                  cx="95"
                  cy="95"
                  r="71"
                  fill="none"
                  stroke="rgb(var(--constellation-cyan-bright-rgb))"
                  strokeWidth="8"
                  strokeDasharray="13 8 30 8 13 46"
                  opacity="0.9"
                />
              </g>
              <circle
                cx="95"
                cy="95"
                r="56"
                fill="none"
                stroke="rgb(var(--constellation-slate-navy-rgb))"
                strokeWidth="1"
                opacity="0.5"
              />
              <circle
                cx="95"
                cy="95"
                r="58"
                fill="url(#goldHaloHub)"
                style={{
                  animation: 'buddyGoldPulse 3.6s ease-in-out infinite',
                  transformOrigin: '95px 95px',
                }}
              />
              <circle
                cx="95"
                cy="95"
                r="36"
                fill="url(#coreGradHub)"
                style={{
                  animation: 'buddyGoldBreathe 3.2s ease-in-out infinite',
                  transformOrigin: '95px 95px',
                }}
              />
              <circle
                cx="95"
                cy="95"
                r="43"
                fill="none"
                stroke="rgb(var(--constellation-gold-bright-rgb))"
                strokeWidth="1.2"
                strokeDasharray="8 118"
                opacity=".85"
                style={{
                  animation: 'buddySpin 6s linear infinite',
                  transformOrigin: '95px 95px',
                  filter: 'drop-shadow(0 0 5px rgb(var(--constellation-gold-glow2-rgb) / .9))',
                }}
              />
              <path
                d="M95 80 L83 100 L92 100 L86 116 L108 92 L97 92 Z"
                fill="rgb(var(--constellation-navy-rgb))"
                opacity="0.9"
              />
              <g
                style={{ animation: 'buddySpin 32s linear infinite', transformOrigin: '95px 95px' }}
              >
                <text
                  className="font-rajdhani"
                  style={{
                    fontWeight: 700,
                    fontSize: '8.5px',
                    letterSpacing: '.13em',
                    fill: 'rgb(var(--constellation-cyan-rgb))',
                  }}
                >
                  <textPath href="#hubTextPath" startOffset="0%">
                    HOME&nbsp;&nbsp;•&nbsp;&nbsp;HOME&nbsp;&nbsp;•&nbsp;&nbsp;HOME&nbsp;&nbsp;•&nbsp;&nbsp;HOME&nbsp;&nbsp;•&nbsp;&nbsp;HOME&nbsp;&nbsp;•&nbsp;&nbsp;HOME&nbsp;&nbsp;•&nbsp;&nbsp;
                  </textPath>
                </text>
              </g>
            </svg>
          </div>

          {/* Connect — top-left */}
          <DimensionNode
            position={NP.connect}
            animationDelay=".55s"
            onClick={pick('connect', onConnect)}
            selected={selected === 'connect'}
            locked={!enabled.connect}
            highlighted={current === 'connect'}
            label="Connect"
            iconPaths={<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01" />}
          />

          {/* Discover — top-center (CTA) */}
          <div
            role="button"
            tabIndex={0}
            // Named by its label ("Discover"); the "Start here" tag is hidden from the name.
            aria-describedby={tip && canHover ? 'hub-discover-tip' : undefined}
            onClick={pick('discover', onDiscover)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                pick('discover', onDiscover)();
              }
            }}
            onMouseEnter={() => setTip(true)}
            onMouseLeave={() => setTip(false)}
            onFocus={() => setTip(true)}
            onBlur={() => setTip(false)}
            style={{
              ...NODE_STYLE,
              ...NP.discover,
              animation: 'nodeIn .75s cubic-bezier(.16,1,.3,1) .45s both',
              cursor: 'pointer',
            }}
          >
            <div
              style={{
                position: 'absolute',
                left: '50%',
                top: -14,
                transform: 'translate(-50%, -100%)',
                background:
                  'linear-gradient(135deg,rgb(var(--constellation-cyan-rgb)),rgb(var(--constellation-cyan-bright-rgb)))',
                color: 'rgb(var(--constellation-navy-deep-rgb))',
                fontWeight: 700,
                fontSize: 10.5,
                letterSpacing: '.1em',
                textTransform: 'uppercase',
                padding: '5px 11px',
                borderRadius: 999,
                whiteSpace: 'nowrap',
                boxShadow: '0 0 14px rgb(var(--constellation-cyan-rgb) / .6)',
                animation: 'tagBob 1.7s ease-in-out infinite',
              }}
              // A visual cue: the circle's name stays "Discover" (and its tooltip says why).
              aria-hidden="true"
            >
              Start here
            </div>
            <div
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: '50%',
                border: '1.5px solid rgb(var(--constellation-cyan-bright-rgb))',
                opacity: 0.5,
              }}
            />
            {current === 'discover' && (
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '2px solid rgb(var(--constellation-cyan-paler-rgb))',
                  animation: 'nodePulse 1.7s ease-out infinite',
                }}
              />
            )}
            <div
              style={{
                position: 'absolute',
                inset: 0,
                borderRadius: '50%',
                border: '1.5px solid rgb(var(--constellation-cyan-rgb))',
                animation:
                  current === 'discover'
                    ? 'nodePulse 1.7s ease-out .85s infinite'
                    : 'nodePulse 2.6s ease-out infinite',
              }}
            />
            <div
              className="hub-disc"
              style={
                selected === 'discover'
                  ? { ...ACTIVE_INNER, boxShadow: SELECTED_GLOW }
                  : current === 'discover'
                    ? { ...ACTIVE_INNER, animation: 'ctaGlow 1.7s ease-in-out infinite' }
                    : {
                        ...ACTIVE_INNER,
                        boxShadow: '0 0 20px rgb(var(--constellation-cyan-rgb) / .5)',
                      }
              }
            >
              <svg
                viewBox="0 0 24 24"
                style={{
                  width: 23,
                  height: 23,
                  stroke: 'rgb(var(--constellation-navy-rgb))',
                  fill: 'none',
                  strokeWidth: 2.2,
                }}
              >
                <circle cx="12" cy="8.5" r="3.2" />
                <path d="M5 20c1.5-4 4-6 7-6s5.5 2 7 6" />
              </svg>
            </div>
            <div
              className="font-rajdhani"
              style={{ ...NODE_LABEL, color: 'rgb(var(--constellation-cyan-paler-rgb))' }}
            >
              Discover
            </div>
            {/* The prototype's hover tip, naming the child (web, hover-capable devices). */}
            {tip && canHover && (
              <div id="hub-discover-tip" role="tooltip" className="hub-tip">
                Explore {firstName}&apos;s personality analysis results
              </div>
            )}
          </div>

          {/* Transform — top-right */}
          <DimensionNode
            position={NP.transform}
            animationDelay=".65s"
            onClick={pick('transform', onTransform)}
            selected={selected === 'transform'}
            locked={!enabled.transform}
            highlighted={current === 'transform'}
            label="Transform"
            iconPaths={
              <>
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-4-4" />
              </>
            }
          />

          {/* Release — bottom-right */}
          <DimensionNode
            position={NP.release}
            animationDelay=".75s"
            onClick={pick('release', onRelease)}
            selected={selected === 'release'}
            locked={!enabled.release}
            highlighted={current === 'release'}
            label="Release"
            iconPaths={
              <>
                <circle cx="12" cy="8" r="3.4" />
                <path d="M5 20c0-4 3-6.5 7-6.5s7 2.5 7 6.5" />
              </>
            }
          />

          {/* Grow — bottom-left */}
          <DimensionNode
            position={NP.grow}
            animationDelay=".8s"
            onClick={pick('grow', onGrow)}
            selected={selected === 'grow'}
            locked={!enabled.grow}
            highlighted={current === 'grow'}
            label="Grow"
            iconPaths={<path d="M4 20V10M11 20V4M18 20v-7" />}
          />

          {/* Start Again in child view: greyed out and "Completed" (only the parent starts over) */}
          {childView && (
            <div
              role="button"
              tabIndex={-1}
              aria-disabled="true"
              style={{
                ...NODE_STYLE,
                ...NP.startAgain,
                animation: 'nodeIn .75s cubic-bezier(.16,1,.3,1) .85s both',
                cursor: 'not-allowed',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '1.5px solid rgb(var(--constellation-slate-deep-rgb))',
                  opacity: 0.4,
                }}
              />
              <div style={INACTIVE_INNER}>
                <svg
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                  style={{
                    width: 23,
                    height: 23,
                    stroke: LOCKED_ICON,
                    fill: 'none',
                    strokeWidth: 2.2,
                  }}
                >
                  <path d="M4 4v6h6M20 20v-6h-6" />
                  <path d="M5 15a8 8 0 0013.5 3.5M19 9A8 8 0 005.5 5.5" />
                </svg>
              </div>
              {/* The tick badge */}
              <div
                aria-hidden="true"
                style={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  width: 22,
                  height: 22,
                  borderRadius: '50%',
                  background: 'rgb(var(--constellation-navy-deep-rgb))',
                  border: '1.5px solid rgb(var(--constellation-slate-deep-rgb))',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 3,
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  style={{
                    width: 12,
                    height: 12,
                    stroke: 'rgb(var(--constellation-text-frost-rgb))',
                    fill: 'none',
                    strokeWidth: 3,
                    strokeLinecap: 'round',
                    strokeLinejoin: 'round',
                  }}
                >
                  <path d="M5 13l4 4L19 7" />
                </svg>
              </div>
              <div
                className="font-rajdhani"
                style={{
                  ...NODE_LABEL,
                  color: 'rgb(var(--constellation-slate-dark-rgb))',
                  textAlign: 'center',
                }}
              >
                Start Again
                <span
                  style={{
                    display: 'block',
                    fontWeight: 600,
                    fontSize: 10.5,
                    letterSpacing: '.15em',
                    textTransform: 'uppercase',
                  }}
                >
                  Completed
                </span>
              </div>
            </div>
          )}

          {/* Start Again — bottom-center (always enabled; not in child view) */}
          {onStartAgain && (
            <div
              role="button"
              tabIndex={0}
              onClick={onStartAgain}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onStartAgain();
                }
              }}
              style={{
                ...NODE_STYLE,
                ...NP.startAgain,
                animation: 'nodeIn .75s cubic-bezier(.16,1,.3,1) .85s both',
                cursor: 'pointer',
              }}
            >
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '1.5px solid rgb(var(--constellation-cyan-bright-rgb))',
                  opacity: 0.5,
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '1.5px solid rgb(var(--constellation-cyan-rgb))',
                  animation: 'nodePulse 2.6s ease-out infinite',
                }}
              />
              <div
                className="hub-disc"
                style={{
                  ...ACTIVE_INNER,
                  boxShadow: '0 0 20px rgb(var(--constellation-cyan-rgb) / .5)',
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  style={{
                    width: 23,
                    height: 23,
                    stroke: 'rgb(var(--constellation-navy-rgb))',
                    fill: 'none',
                    strokeWidth: 2.2,
                  }}
                >
                  <path d="M4 4v6h6M20 20v-6h-6" />
                  <path d="M5 15a8 8 0 0013.5 3.5M19 9A8 8 0 005.5 5.5" />
                </svg>
              </div>
              <div className="font-rajdhani" style={NODE_LABEL}>
                Start Again
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      <div
        className="font-rajdhani"
        style={{
          flexShrink: 0,
          textAlign: 'center',
          fontWeight: 600,
          fontSize: 12,
          letterSpacing: '.18em',
          textTransform: 'uppercase',
          color: 'rgb(var(--constellation-slate-dark-rgb))',
          animation: 'fadeIn .8s ease 1.2s both',
        }}
      >
        Tap the center HUD to return home
      </div>
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

/** The journey's spinner ring, cyan on its navy. */
const JOURNEY_SPINNER = {
  borderColor: 'rgb(var(--constellation-cyan-bright-rgb) / 0.6)',
  borderTopColor: 'transparent',
} as const;

export default function PersonalityJourney() {
  const navigate = useNavigate();
  const { childId } = useParams();
  const location = useLocation();
  const { isAuthenticated, isLoadingAuth } = useAuth();
  const phase: Phase = location.pathname.endsWith('/DimensionCircles') ? 2 : 1;
  // The circles' entrance plays once per child, on any device (lib/intros.ts): not on every
  // return (Back from a circle's page, or Home and in again). Asked for as the journey opens,
  // so the answer is in by the time the warp ends, and the circles' pages don't wait for
  // theirs either. Decided when the circles first show; still unknown then, they show
  // without it (and it stays unplayed).
  useEffect(() => {
    if (childId) void loadIntros(childId);
  }, [childId]);
  const [hubEntrance] = useState(() => new Map<string, boolean>());
  if (phase === 2 && childId && !hubEntrance.has(childId))
    hubEntrance.set(childId, introState(childId, 'circles') === false);
  const playHubEntrance = (childId && hubEntrance.get(childId)) ?? false;
  useEffect(() => {
    if (playHubEntrance && childId) markIntro(childId, 'circles');
  }, [playHubEntrance, childId]);
  const [showDiscoverSplash, setShowDiscoverSplash] = useState(false);
  const [discoverViewed, setDiscoverViewed] = useState(false);
  const [confirmingStartOver, setConfirmingStartOver] = useState(false);
  const { doStartOver, isStartingOver } = useStartOver(childId);
  // Child view (docs/child-view-build-plan.md, 1.3): each circle opens the kids page.
  const { view, exitChildView } = useViewMode();
  const childView = view.mode === 'child';

  // The child and its personality (build plan 7.5): discover generates the personality on
  // its own once the chat is saved, so the hub only waits for it (or retries a failure).
  const { journey, retry, refreshChild } = useJourney(childId, !isLoadingAuth && isAuthenticated);
  // A circle's completion reaches the child's progress through an event, which can land
  // just after the parent is back on the hub (e.g. Release, which unlocks Connect): read
  // the progress once more a moment after the hub opens.
  useEffect(() => {
    const again = setTimeout(() => void refreshChild(), 2500);
    return () => clearTimeout(again);
  }, [refreshChild]);
  const child = 'child' in journey ? journey.child : null;
  const childName = child?.name ?? '';
  const isAnalyzing = journey.status === 'analyzing';

  // Each circle's state, set by the services when it's completed (build plan 7.4).
  // In child view they follow what the child has done there instead (child view's own
  // order, decided 2026-11-11): each circle opens once the one before is done in child view.
  const kidDone = useKidActivity(childView ? childId : undefined).activity?.circles_done;
  const done = (kid: boolean | undefined, parent: boolean) => (childView ? Boolean(kid) : parent);
  const discoverCompleted = done(
    kidDone?.discover,
    discoverViewed || Boolean(child?.progress.discover),
  );
  const growCompleted = done(kidDone?.grow, Boolean(child?.progress.grow));
  const transformCompleted = done(kidDone?.transform, Boolean(child?.progress.transform));
  const releaseCompleted = done(kidDone?.release, Boolean(child?.progress.release));
  const connectVisited = done(kidDone?.connect, Boolean(child?.progress.connect));

  // The Discover portal plays once per child in each view, like Grow's and Transform's entry
  // videos (lib/intros.ts): `discover` for the parent's, `kids_discover` for child view's.
  const discoverIntro: IntroKey = childView ? 'kids_discover' : 'discover';

  // The splash stays up (on its last frame) until the profile opens: hiding it first would
  // show the hub's circles while `viewed` is recorded. That's awaited before navigating, so
  // the profile's Grow button finds Discover done. Once only, however often onReady fires.
  // Called with how the portal ended, or with nothing when it was skipped as already played.
  const leavingForProfileRef = useRef(false);
  const handleDiscoverSplashReady = useCallback(
    (how?: SplashEnd) => {
      if (leavingForProfileRef.current) return;
      leavingForProfileRef.current = true;
      // Done when it played to the end or was skipped; one that wouldn't load is done in this
      // tab only; a blocked autoplay isn't done (useStageSplash's rules).
      if (childId && (how === 'ended' || how === 'skipped')) markIntro(childId, discoverIntro);
      else if (childId && how === 'failed') markIntroHere(childId, discoverIntro);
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
            .catch((err: unknown) => console.warn('[PersonalityJourney] viewed failed:', err));
        }
        void navigate(`/PersonalityProfile/${childId ?? ''}`);
      })();
    },
    [navigate, childId, discoverCompleted, childView, discoverIntro],
  );

  // Discover on the circles: the portal the first time, then straight on. Still unknown
  // (the server hasn't answered), it plays, as useStageSplash does when the answer is slow.
  const openDiscover = () => {
    if (childId && introState(childId, discoverIntro) === true) handleDiscoverSplashReady();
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
  const audioCtxRef = useRef<AudioContext | null>(null);
  const warpCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const warpRafRef = useRef<number | null>(null);
  // The zoom goes into the orb, at its centre (measured on tap).
  const phase1Ref = useRef<HTMLDivElement | null>(null);
  const phase2Ref = useRef<HTMLDivElement | null>(null);
  const phase1Top = usePageTop(phase1Ref, 112);
  const phase2Top = usePageTop(phase2Ref, 112);
  const [dollyOrigin, setDollyOrigin] = useState('50% 50%');
  const enterTimersRef = useRef<ReturnType<typeof setTimeout>[]>([]);

  // Play intro voice when orb screen (phase 1) is active — mirrors HTML's playVoice()
  const orbVoiceRef = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    if (phase !== 1 || !soundOn) {
      orbVoiceRef.current?.pause();
      return;
    }
    const audio = new Audio('/orb-voice.mp3');
    audio.volume = 0.9;
    orbVoiceRef.current = audio;
    const timer = setTimeout(() => {
      audio.play().catch(() => {});
    }, 800);
    return () => {
      clearTimeout(timer);
      audio.pause();
    };
  }, [phase, soundOn]);

  // Looping ambient bed — shared across the whole journey (see
  // AmbientAudioContext) so it keeps playing uninterrupted as the user moves
  // between this page and the pages it leads to, rather than restarting per page.
  const { duck: duckAmbient, setSuppressed: setAmbientSuppressed } = useAmbientAudio();

  // The Discover splash (stage 2) plays its own unmuted video — keep the
  // ambient bed silent for that beat so the two don't overlap.
  useEffect(() => {
    setAmbientSuppressed(showDiscoverSplash);
    return () => setAmbientSuppressed(false);
  }, [showDiscoverSplash, setAmbientSuppressed]);

  // Cleanup warp on unmount
  useEffect(
    () => () => {
      enterTimersRef.current.forEach(clearTimeout);
      if (warpRafRef.current) cancelAnimationFrame(warpRafRef.current);
    },
    [],
  );

  const getAudioCtx = () => {
    audioCtxRef.current ??= new AudioContext();
    if (audioCtxRef.current.state === 'suspended') void audioCtxRef.current.resume();
    return audioCtxRef.current;
  };

  const whoosh = () => {
    if (!soundOn) return;
    try {
      const ac = getAudioCtx(),
        t = ac.currentTime;
      const len = Math.floor(ac.sampleRate * 2.4);
      const buf = ac.createBuffer(1, len, ac.sampleRate);
      const d = buf.getChannelData(0);
      for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * 0.6;
      const src = ac.createBufferSource();
      src.buffer = buf;
      const bp = ac.createBiquadFilter();
      bp.type = 'bandpass';
      bp.Q.value = 1.1;
      bp.frequency.setValueAtTime(180, t);
      bp.frequency.exponentialRampToValueAtTime(4200, t + 1.6);
      bp.frequency.exponentialRampToValueAtTime(400, t + 2.3);
      const g = ac.createGain();
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.5, t + 1.5);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 2.35);
      src.connect(bp).connect(g).connect(ac.destination);
      src.start(t);
      src.stop(t + 2.4);
      const o = ac.createOscillator(),
        og = ac.createGain();
      o.type = 'sine';
      o.frequency.setValueAtTime(70, t + 1.55);
      o.frequency.exponentialRampToValueAtTime(36, t + 2.4);
      og.gain.setValueAtTime(0.0001, t + 1.55);
      og.gain.exponentialRampToValueAtTime(0.55, t + 1.68);
      og.gain.exponentialRampToValueAtTime(0.0001, t + 2.6);
      o.connect(og).connect(ac.destination);
      o.start(t + 1.55);
      o.stop(t + 2.6);
    } catch {
      /* noop */
    }
  };

  // Start hyperspace-streak canvas (exact match to HTML)
  useEffect(() => {
    if (!isEntering) return;
    const c = warpCanvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const w = (c.width = window.innerWidth),
      h = (c.height = window.innerHeight);
    const cx = w / 2,
      cy = h / 2;
    const far = Math.hypot(Math.max(cx, w - cx), Math.max(cy, h - cy));
    const palette = ['#ffffff', '#dff6ff', '#8ef2ff', '#b9c6ff', '#ffe6c9'];
    type Star = { a: number; d: number; z: number; tw: number; col: string };
    const stars: Star[] = Array.from({ length: 340 }, () => ({
      a: Math.random() * Math.PI * 2,
      d: Math.random() * far + 4,
      z: Math.random() * 0.85 + 0.15,
      tw: Math.random() * Math.PI * 2,
      col: palette[Math.floor(Math.random() * palette.length)] ?? '#ffffff',
    }));
    const duration = 4600;
    const t0 = performance.now();
    const draw = (now: number) => {
      const t = Math.min(1.15, (now - t0) / duration);
      if (t >= 1.15) {
        ctx.clearRect(0, 0, w, h);
        return;
      }
      const glide = 0.9 + Math.sin(Math.min(1, t) * Math.PI) * 3.4;
      const alpha = t < 0.18 ? t / 0.18 : t > 0.82 ? Math.max(0, (1.02 - t) / 0.2) : 1;
      ctx.clearRect(0, 0, w, h);
      ctx.lineCap = 'round';
      for (const s of stars) {
        const prev = s.d;
        s.d += s.z * glide * 1.5;
        if (s.d > far * 1.12) {
          s.d = 6 + Math.random() * 30;
          s.a = Math.random() * Math.PI * 2;
          continue;
        }
        s.tw += 0.05;
        const ca = Math.cos(s.a),
          sa = Math.sin(s.a);
        const len = Math.min((s.d - prev) * 5.5, 70);
        const depth = Math.min(1, 0.2 + s.d / (far * 0.75));
        ctx.strokeStyle = s.col;
        ctx.globalAlpha = alpha * depth * (0.55 + 0.45 * Math.sin(s.tw));
        ctx.lineWidth = Math.min(2.2, 0.4 + s.z * 1.6 * depth);
        ctx.beginPath();
        ctx.moveTo(cx + ca * (s.d - len), cy + sa * (s.d - len));
        ctx.lineTo(cx + ca * s.d, cy + sa * s.d);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
      warpRafRef.current = requestAnimationFrame(draw);
    };
    warpRafRef.current = requestAnimationFrame(draw);
    return () => {
      if (warpRafRef.current) cancelAnimationFrame(warpRafRef.current);
    };
  }, [isEntering]);

  const handleEnterNav = (center: { x: number; y: number }) => {
    if (isEntering) return;
    const box = phase1Ref.current?.getBoundingClientRect();
    if (box) setDollyOrigin(`${center.x - box.left}px ${center.y - box.top}px`);
    setIsEntering(true);
    whoosh();
    duckAmbient(0.12, 1600);
    orbVoiceRef.current?.pause();
    enterTimersRef.current.forEach(clearTimeout);
    // Match HTML timing: phase:'nav' at 3350ms, warp:false at 5100ms, scope:false at 5700ms
    const t1 = setTimeout(
      () => void navigate(`/PersonalityJourney/${childId ?? ''}/DimensionCircles`),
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
  }, [isLoadingAuth, isAuthenticated, childId, journey.status, navigate, childView, exitChildView]);

  const status =
    journey.status === 'failed' ? 'error' : isLoadingAuth || !child ? 'loading' : 'ready';

  if (status === 'loading') {
    return (
      <PageLoader
        style={{ background: 'rgb(var(--constellation-navy-deep-rgb))' }}
        spinnerStyle={JOURNEY_SPINNER}
      />
    );
  }

  if (status === 'error') {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background px-4">
        <p className="text-muted-foreground">
          {journey.status === 'failed'
            ? journey.message
            : 'Something went wrong. Please try again.'}
        </p>
        <div className="flex gap-3">
          <Button onClick={retry} className="btn-primary rounded-2xl px-8">
            Try again
          </Button>
          <Button
            variant="outline"
            onClick={() => void navigate('/Home')}
            className="rounded-2xl px-8"
          >
            Go Back
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="min-h-screen overflow-hidden"
      style={{ background: 'rgb(var(--constellation-navy-deep-rgb))' }}
    >
      {/* Global warp keyframes */}
      <style>{`
        @keyframes scopeDolly {
          0%   { transform:scale(1);    filter:blur(0px)  saturate(1);    opacity:1; }
          60%  { transform:scale(1.28); filter:blur(1.2px) saturate(1.15); opacity:1; }
          100% { transform:scale(1.55); filter:blur(7px)  saturate(1.3);  opacity:0; }
        }
        @keyframes voidVeil {
          0%  { opacity:0; }
          30% { opacity:1; }
          72% { opacity:.9; }
          100%{ opacity:0; }
        }
        @keyframes nebulaDrift {
          0%   { opacity:0;   transform:translate(-50%,-50%) scale(.6)  rotate(0deg); }
          22%  { opacity:.85; }
          70%  { opacity:.7;  }
          100% { opacity:0;   transform:translate(-50%,-50%) scale(2.6) rotate(26deg); }
        }
        @keyframes uiDissolve {
          0%   { opacity:1; filter:blur(0); }
          100% { opacity:0; filter:blur(7px); }
        }
      `}</style>

      {/* Warp enter overlays */}
      {isEntering && (
        <>
          <canvas
            ref={warpCanvasRef}
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 52,
              pointerEvents: 'none',
              width: '100%',
              height: '100%',
            }}
          />
          <div
            aria-hidden="true"
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 51,
              pointerEvents: 'none',
              background: 'rgb(var(--constellation-navy-deep-rgb))',
              animation: 'voidVeil 5.6s ease forwards',
            }}
          />
          <div
            aria-hidden="true"
            style={{
              position: 'fixed',
              left: '50%',
              top: '50%',
              zIndex: 50,
              width: 520,
              height: 520,
              borderRadius: '50%',
              background:
                'radial-gradient(circle, rgb(var(--constellation-teal-deep-rgb) / 0.9) 0%, rgb(var(--constellation-cyan-bright-rgb) / 0.35) 38%, transparent 70%)',
              pointerEvents: 'none',
              animation: 'nebulaDrift 5.6s cubic-bezier(.4,0,.35,1) forwards',
            }}
          />
        </>
      )}

      {/* Ambient background blob */}
      <div aria-hidden="true" className="pointer-events-none fixed inset-0 overflow-hidden">
        <div
          className="absolute top-1/2 left-1/2 h-[700px] w-[700px] -translate-x-1/2 -translate-y-1/2 rounded-full"
          style={{
            background:
              'radial-gradient(circle, rgb(var(--constellation-teal-deep-rgb) / 0.35) 0%, transparent 60%)',
          }}
        />
      </div>

      <div className="relative z-10 mx-auto max-w-lg">
        <AnimatePresence mode="wait">
          {phase === 1 && (
            <motion.div
              key="phase-1"
              // The landing is CSS (.journey-screen-in, the prototype's landIn); framer only runs
              // the exit.
              initial={false}
              exit={{ opacity: 0, transition: { duration: 0.05 } }}
              ref={phase1Ref}
              style={
                isEntering
                  ? {
                      animation: 'scopeDolly 3.4s cubic-bezier(.35,0,.3,1) forwards',
                      transformOrigin: dollyOrigin,
                    }
                  : // The landing settles onto the orb, on the window's centre.
                    { transformOrigin: `50% calc(50vh - ${phase1Top}px)` }
              }
              className="journey-screen-in min-h-screen"
            >
              <BuddyOrbScreen
                childName={childName}
                isAnalyzing={isAnalyzing}
                onTap={handleEnterNav}
              />
            </motion.div>
          )}

          {phase === 2 && (
            <motion.div
              key="phase-2"
              // The entrance is CSS (.journey-hub-in, once a session); framer only runs the exit.
              initial={false}
              exit={{ opacity: 0, scale: 0.94 }}
              transition={{ duration: 0.5 }}
              // Scales about the hub's centre (the window's), not the page's.
              ref={phase2Ref}
              style={{ transformOrigin: `50% calc(50vh - ${phase2Top}px)` }}
              className={cn(playHubEntrance && 'journey-hub-in', 'min-h-screen')}
            >
              <DimensionCirclesScreen
                childName={childName}
                onConnect={() => void navigate(circlePath('connect', `/Connect/${childId ?? ''}`))}
                onDiscover={openDiscover}
                onGoHome={() => void navigate(`/PersonalityJourney/${childId ?? ''}`)}
                onGrow={() => void navigate(circlePath('grow', `/GrowthAreas/${childId ?? ''}`))}
                onTransform={() =>
                  void navigate(circlePath('transform', `/LifePathway/${childId ?? ''}`))
                }
                onRelease={() =>
                  void navigate(circlePath('release', `/Observations/${childId ?? ''}`))
                }
                {...(!childView && { onStartAgain: () => setConfirmingStartOver(true) })}
                childView={childView}
                enabled={{
                  grow: discoverCompleted,
                  transform: growUnlocksTransform,
                  release: transformCompleted,
                  connect: releaseCompleted,
                }}
                current={currentDimension}
              />
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      <AnimatePresence>
        {showDiscoverSplash && <StageSplash stage={2} portal onReady={handleDiscoverSplashReady} />}
      </AnimatePresence>

      <AnimatePresence>
        {confirmingStartOver && (
          <StartOverConfirmModal
            onCancel={() => setConfirmingStartOver(false)}
            onConfirm={() => {
              setConfirmingStartOver(false);
              void doStartOver();
            }}
            isStartingOver={isStartingOver}
            {...startOverCopy(child?.name)}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
