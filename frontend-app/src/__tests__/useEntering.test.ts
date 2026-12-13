import { renderHook } from '@testing-library/react-native';
import * as Reanimated from 'react-native-reanimated';
import { MODAL_BACKDROP, useEntering } from '@/lib/animations';

// Node's fs and path, typed just enough here (as in removedPaths.test.ts): the app's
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

// Under reduced motion Reanimated 4.7 leaves an `entering` animation that starts as its
// screen opens at opacity 0 (a blank page on Android with "Remove animations" on), so
// every `entering` goes through useEntering, which drops it then.

describe('useEntering', () => {
  afterEach(() => jest.restoreAllMocks());

  it('keeps the animation when reduced motion is off', () => {
    const { result } = renderHook(() => useEntering());
    expect(result.current(MODAL_BACKDROP.entering)).toBe(
      MODAL_BACKDROP.entering,
    );
  });

  it('drops the animation when reduced motion is on', () => {
    jest.spyOn(Reanimated, 'useReducedMotion').mockReturnValue(true);
    const { result } = renderHook(() => useEntering());
    expect(result.current(MODAL_BACKDROP.entering)).toBeUndefined();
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

// The whole file, not line by line: prettier may break `entering={` from what follows. A
// spread preset (`{...MODAL_BACKDROP}`) brings its own `entering`, so the tag must give the
// gated one after it.
const UNGATED = /entering=\{\s*(?!enter\()/g;
const SPREAD = /\{\.\.\.(MODAL_BACKDROP|MODAL_SCALE)\}/g;

it('every entering animation in the app goes through useEntering', () => {
  const src = path.join(__dirname, '..');
  const ungated = sourceFiles(src).flatMap(file => {
    const text = fs.readFileSync(file, 'utf8');
    const at = (index: number) =>
      `${path.relative(src, file)}:${text.slice(0, index).split('\n').length}`;
    const bare = [...text.matchAll(UNGATED)].map(m => at(m.index ?? 0));
    const spread = [...text.matchAll(SPREAD)]
      .filter(m => {
        const tag = text.slice(m.index ?? 0, text.indexOf('>', m.index));
        return !tag.includes('entering={enter(');
      })
      .map(m => at(m.index ?? 0));
    return [...bare, ...spread];
  });
  expect(ungated).toEqual([]);
});
