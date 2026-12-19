// A module, not a script, so these names don't clash with another test file's.
export {};

// Node's fs and path, typed just enough here (as in useEntering.test.ts): the app's
// tsconfig keeps Node's types out of app code, and jest runs this in Node.
const fs = require('fs') as {
  readdirSync(
    dir: string,
    options: { withFileTypes: true },
  ): { name: string; isDirectory(): boolean }[];
  readFileSync(file: string, encoding: 'utf8'): string;
};
declare const __dirname: string;
const path = require('path') as {
  join(...parts: string[]): string;
  relative(from: string, to: string): string;
};

// A decorative loop uses LOOP (src/lib/animations.ts): endless normally, played once under
// reduced motion. Reanimated reads the setting once, as the app starts, so each case loads
// the module afresh with the setting it needs.
function loopWith(reduced: boolean) {
  let loop: unknown;
  jest.isolateModules(() => {
    jest.doMock('react-native-reanimated', () => ({
      ...require('react-native-reanimated/mock'),
      useReducedMotion: () => reduced,
    }));
    loop = require('@/lib/animations').LOOP;
  });
  return loop;
}

describe('LOOP', () => {
  afterEach(() => jest.dontMock('react-native-reanimated'));

  it('loops endlessly when reduced motion is off', () => {
    expect(loopWith(false)).toEqual({ animationIterationCount: 'infinite' });
  });

  it('jumps to its last frame and holds it when reduced motion is on', () => {
    expect(loopWith(true)).toEqual({
      animationDuration: '1ms',
      animationDelay: '0s',
      animationIterationCount: 1,
      animationFillMode: 'forwards',
    });
  });
});

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : sourceFiles(full);
    }
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

// Code lines only: a comment may quote a loop it describes.
function codeLines(file: string): string[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(line => !/^\s*(\/\/|\/?\*)/.test(line));
}

// How many times each file matches `pattern`, for the files that match at all.
function countsOf(pattern: RegExp): Record<string, number> {
  const src = path.join(__dirname, '..');
  const counts: Record<string, number> = {};
  for (const file of sourceFiles(src)) {
    const n = codeLines(file).filter(line => pattern.test(line)).length;
    if (n > 0) counts[path.relative(src, file)] = n;
  }
  return counts;
}

// The CSS loops still endless under reduced motion, each for a reason: loaders show that
// something is busy, and the others already stop under reduced motion themselves. Counted per
// file, so a new loop in a listed file fails too: a new decorative loop uses `...LOOP` instead.
const ENDLESS: Record<string, number> = {
  'components/kids/enter.ts': 1, // loop(): none under reduced motion
  'components/lifePathwayPage/styles.ts': 2, // SPIN and shimmer: loaders
  'components/observations/styles.ts': 1, // shimmer: a loader
  'components/onboarding/ConversationalOnboarding.tsx': 1, // the typing dots
  'components/personalityProfile/animations.ts': 1, // SPIN_1S: a loader
  'components/shared/ChatInputBar.tsx': 1, // the recording wave
  'components/shared/Starfield.tsx': 1, // still under reduced motion
  'lib/animations.ts': 2, // SPINNER, and LOOP itself
};

it('every other endless CSS animation goes through LOOP', () => {
  expect(countsOf(/animationIterationCount:\s*'infinite'/)).toEqual(ENDLESS);
});

// An endless withRepeat keeps repeating under reduced motion too, so each one checks
// REDUCED_MOTION itself, as Spokes' glow and travelling dot do. A new one joins this list
// only once it does.
const REPEATS: Record<string, number> = {
  'components/personalityJourney/Spokes.tsx': 2, // not started under reduced motion
};

it('every withRepeat stops under reduced motion', () => {
  expect(countsOf(/\bwithRepeat\(/)).toEqual(REPEATS);
});
