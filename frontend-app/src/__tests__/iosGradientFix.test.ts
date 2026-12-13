/* eslint-disable @react-native/no-deep-imports -- tests React Native's own gradient parser and the hook the fix wraps */
import { Platform } from 'react-native';
import {
  installIosGradientFix,
  premultiplyGradients,
  premultiplyStops,
} from '@/theme/iosGradientFix';

/** 0xAARRGGBB, the way React Native hands colours to iOS. */
const argb = (r: number, g: number, b: number, a: number) =>
  Math.round(a * 255) * 2 ** 24 + r * 2 ** 16 + g * 2 ** 8 + b;
const byte = (c: number, shift: number) => Math.floor(c / 2 ** shift) % 256;
const channels = (c: number) => ({
  a: byte(c, 24) / 255,
  r: byte(c, 16),
  g: byte(c, 8),
  b: byte(c, 0),
});

// The Transform dashboard's achievement card: gold .12 to ink navy .6.
const GOLD = argb(240, 201, 138, 0.12);
const NAVY = argb(8, 13, 24, 0.6);

describe('premultiplyStops', () => {
  it('fades gold into navy the way CSS does, not through brown', () => {
    const out = premultiplyStops([
      { color: GOLD, position: null },
      { color: NAVY, position: null },
    ]);
    expect(out).toHaveLength(10);
    expect(out[0]).toEqual({ color: GOLD, position: '0%' });
    expect(out[9]).toEqual({ color: NAVY, position: '100%' });
    // Near halfway, over the dialog's navy (15,23,38), as you'd see it. CSS gives a darkening
    // navy (about 28,32,41); iOS's straight alpha gave a warm grey-brown (about 54,53,53).
    const mid = channels(out[4]!.color as number);
    const seen = [15, 23, 38].map(
      (bg, i) => mid.a * [mid.r, mid.g, mid.b][i]! + (1 - mid.a) * bg,
    );
    [28, 32, 41].forEach((want, i) =>
      expect(Math.abs(seen[i]! - want)).toBeLessThan(2),
    );
    expect(seen[2]!).toBeGreaterThan(seen[0]!);
  });

  it('places stops the way CSS does', () => {
    const red = argb(255, 0, 0, 1);
    const out = premultiplyStops([
      { color: red, position: null },
      { color: argb(255, 0, 0, 0.5), position: null },
      { color: argb(255, 0, 0, 0.5), position: '80%' },
      { color: red, position: '40%' },
    ]);
    const positions = out.map(s => s.position);
    expect(positions[0]).toBe('0%');
    expect(positions).toContain('40%');
    // A stop before an earlier one moves up to it: no subdivision across 80% → 80%.
    expect(positions.slice(-1)).toEqual(['80%']);
  });

  it('keeps a stop that fades out on its own colour', () => {
    const out = premultiplyStops([
      { color: argb(0, 0, 0, 0), position: '0%' },
      { color: argb(100, 150, 200, 1), position: '100%' },
    ]);
    expect(channels(out[0]!.color as number)).toEqual({
      r: 100,
      g: 150,
      b: 200,
      a: 0,
    });
    for (const stop of out.slice(1)) {
      const { r, g, b } = channels(stop.color as number);
      expect([r, g, b]).toEqual([100, 150, 200]);
    }
  });

  it('leaves gradients alone when nothing needs blending or the stops cannot be placed', () => {
    const same = [
      { color: argb(1, 2, 3, 0.5), position: null },
      { color: argb(9, 9, 9, 0.5), position: null },
    ];
    expect(premultiplyStops(same)).toBe(same);
    const px = [
      { color: GOLD, position: 10 },
      { color: NAVY, position: null },
    ];
    expect(premultiplyStops(px)).toBe(px);
    const hint = [
      { color: GOLD, position: null },
      { color: null, position: '20%' },
      { color: NAVY, position: null },
    ];
    expect(premultiplyStops(hint)).toBe(hint);
  });
});

type Parsed = { type: string; direction?: unknown; colorStops: unknown[] }[];
// The parser the fix wraps (no types: a deep import).
const processBackgroundImage: (css: string) => Parsed =
  require('react-native/Libraries/StyleSheet/processBackgroundImage').default;

describe('premultiplyGradients', () => {
  it('reworks what React Native parses from a CSS string, keeping the rest', () => {
    const parsed = processBackgroundImage(
      'linear-gradient(150deg, rgba(240,201,138,0.12), rgba(8,13,24,0.6)), radial-gradient(circle at 50% 50%, red, blue)',
    );
    const out = premultiplyGradients(parsed);
    expect(out[0]).toMatchObject({
      type: 'linear-gradient',
      direction: { type: 'angle', value: 150 },
    });
    expect(out[0]!.colorStops).toHaveLength(10);
    expect(out[1]).toEqual(parsed[1]);
  });
});

describe('installIosGradientFix', () => {
  const original = Platform.OS;
  afterEach(() => {
    Platform.OS = original;
  });

  it('wraps the processing step on iOS only, and a reinstall replaces the wrapper', () => {
    const process = jest.fn(() => [
      {
        type: 'linear-gradient',
        colorStops: [
          { color: GOLD, position: null },
          { color: NAVY, position: null },
        ],
      },
    ]);
    Platform.OS = 'android';
    const attr: { process: (v: unknown) => unknown } = { process };
    expect(installIosGradientFix(attr)).toBe(false);
    expect(attr.process).toBe(process);

    Platform.OS = 'ios';
    expect(installIosGradientFix(attr)).toBe(true);
    const first = attr.process;
    // Fast Refresh re-runs index.js: the new wrapper wraps React Native's step, not the old wrapper.
    expect(installIosGradientFix(attr)).toBe(true);
    expect(attr.process).not.toBe(first);
    const [image] = attr.process('x') as { colorStops: unknown[] }[];
    expect(image!.colorStops).toHaveLength(10);
    expect(process).toHaveBeenCalledTimes(1);
  });

  it("doesn't install, and warns, when React Native parses the CSS natively", () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    Platform.OS = 'ios';
    expect(installIosGradientFix(true)).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('iosGradientFix'),
    );
    warn.mockClear();
    Platform.OS = 'android';
    expect(installIosGradientFix(true)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('finds React Native’s background image attribute', () => {
    const {
      backgroundImageAttribute,
    } = require('react-native/Libraries/Components/View/ReactNativeStyleAttributes');
    expect(typeof backgroundImageAttribute.process).toBe('function');
  });
});
