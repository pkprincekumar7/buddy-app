/**
 * iOS gradients with see-through stops, blended the way the web and Android blend them.
 *
 * CSS (and so the web and Android) blends a gradient's stops with premultiplied alpha.
 * iOS's CAGradientLayer blends the raw colour and the alpha separately. So between a faint
 * gold stop and a dense navy one, iOS keeps the gold's colour while the alpha rises, and the
 * card turns muddy brown where the web shows it fading to navy. React Native only corrects
 * the case of a stop that is `transparent` (RCTGradientUtils.mm).
 *
 * The fix: between two stops whose alphas differ, add stops worked out with premultiplied
 * alpha. The layer then blends short, nearly straight steps, and the result matches CSS.
 * It runs where React Native turns a style's `experimental_backgroundImage` into what it
 * sends to native, so every gradient in the app gets it without changing how it is written.
 * iOS only: the Android and web gradients already match.
 */
import { Platform } from 'react-native';

/** Added between each pair of stops whose alphas differ. */
const STEPS = 8;

type Stop = { color: unknown; position: unknown };
type Gradient = { colorStops?: ReadonlyArray<Stop> } & Record<string, unknown>;

type Rgba = { r: number; g: number; b: number; a: number };

/** React Native's processed colour (0xAARRGGBB) to channels, alpha 0..1. */
function unpack(color: number): Rgba {
  // Android hands over the same bits as a signed number; make it unsigned first.
  const c = color < 0 ? color + 2 ** 32 : color;
  const byte = (shift: number) => Math.floor(c / 2 ** shift) % 256;
  return { a: byte(24) / 255, r: byte(16), g: byte(8), b: byte(0) };
}

function pack({ r, g, b, a }: Rgba): number {
  const ch = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  return ch(a * 255) * 2 ** 24 + ch(r) * 2 ** 16 + ch(g) * 2 ** 8 + ch(b);
}

/**
 * Every stop's position as a percentage, filled in as CSS does: a missing first or last
 * position is 0% or 100%, missing ones in between are spread evenly, and one before an
 * earlier position moves up to it. Null when a stop can't be placed without the view's
 * size (a px position) or is a transition hint: those gradients are left as they are.
 */
function percentPositions(stops: ReadonlyArray<Stop>): number[] | null {
  const out: (number | null)[] = [];
  for (const stop of stops) {
    if (typeof stop.color !== 'number') {
      return null;
    }
    if (stop.position == null) {
      out.push(null);
    } else if (
      typeof stop.position === 'string' &&
      stop.position.trim().endsWith('%')
    ) {
      const value = parseFloat(stop.position);
      if (Number.isNaN(value)) {
        return null;
      }
      out.push(value);
    } else {
      return null;
    }
  }
  if (out[0] == null) {
    out[0] = 0;
  }
  if (out[out.length - 1] == null) {
    out[out.length - 1] = 100;
  }
  let max = -Infinity;
  for (let i = 0; i < out.length; i++) {
    const value = out[i];
    if (value != null) {
      max = Math.max(max, value);
      out[i] = max;
    }
  }
  for (let i = 1; i < out.length; i++) {
    if (out[i] != null) {
      continue;
    }
    let j = i;
    while (out[j] == null) {
      j++;
    }
    const from = out[i - 1] as number;
    const to = out[j] as number;
    for (let k = i; k < j; k++) {
      out[k] = from + ((to - from) * (k - i + 1)) / (j - i + 1);
    }
    i = j;
  }
  return out as number[];
}

/** The colour `t` of the way from `a` to `b`, blended with premultiplied alpha. */
function premultipliedMix(a: Rgba, b: Rgba, t: number): Rgba {
  const alpha = a.a + (b.a - a.a) * t;
  if (alpha <= 0) {
    // Fully transparent: take the other end's colour, so the next step doesn't blend in black.
    return { ...(t < 0.5 ? b : a), a: 0 };
  }
  const mix = (x: number, y: number) =>
    (x * a.a + (y * b.a - x * a.a) * t) / alpha;
  return { r: mix(a.r, b.r), g: mix(a.g, b.g), b: mix(a.b, b.b), a: alpha };
}

/** One gradient's stops with the premultiplied in-between stops added; the same stops if none are needed. */
export function premultiplyStops(
  stops: ReadonlyArray<Stop>,
): ReadonlyArray<Stop> {
  if (stops.length < 2) {
    return stops;
  }
  const positions = percentPositions(stops);
  if (positions == null) {
    return stops;
  }
  const colors = stops.map(s => unpack(s.color as number));
  const needed = colors.some((c, i) => i > 0 && c.a !== colors[i - 1]!.a);
  if (!needed) {
    return stops;
  }
  const out: Stop[] = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const from = colors[i]!;
    const to = colors[i + 1]!;
    const start = positions[i]!;
    const end = positions[i + 1]!;
    const steps = from.a !== to.a && end > start ? STEPS + 1 : 1;
    for (let k = 0; k < steps; k++) {
      const t = k / steps;
      out.push({
        color: pack(premultipliedMix(from, to, t)),
        position: `${start + (end - start) * t}%`,
      });
    }
  }
  const last = stops.length - 1;
  out.push({
    color: pack(premultipliedMix(colors[last - 1]!, colors[last]!, 1)),
    position: `${positions[last]!}%`,
  });
  return out;
}

/** React Native's processed background images, each gradient's stops premultiplied. */
export function premultiplyGradients<T>(processed: T): T {
  if (!Array.isArray(processed)) {
    return processed;
  }
  return processed.map((image: Gradient) =>
    Array.isArray(image?.colorStops)
      ? { ...image, colorStops: premultiplyStops(image.colorStops) }
      : image,
  ) as T;
}

type AttributeConfig = {
  process?: (value: unknown) => unknown;
  /** React Native's own `process`, kept so a reinstall wraps it and not an older wrapper. */
  __unwrappedProcess?: (value: unknown) => unknown;
};

/**
 * Wraps React Native's `experimental_backgroundImage` processing on iOS. Call it before the
 * first render; calling it again (Fast Refresh re-running index.js) swaps in this module's
 * current code. False when it can't install (not iOS, or React Native parses the CSS natively,
 * so no JavaScript step runs); on iOS that also warns in development, since the gradients
 * would quietly go back to brown.
 */
export function installIosGradientFix(
  // No top-level export: this is the object React Native's style diffing reads `process` from.
  // eslint-disable-next-line @react-native/no-deep-imports
  attribute: unknown = require('react-native/Libraries/Components/View/ReactNativeStyleAttributes')
    .backgroundImageAttribute,
): boolean {
  if (Platform.OS !== 'ios') {
    return false;
  }
  const config =
    attribute != null && typeof attribute === 'object'
      ? (attribute as AttributeConfig)
      : null;
  const original = config?.__unwrappedProcess ?? config?.process;
  if (config == null || typeof original !== 'function') {
    if (__DEV__) {
      console.warn(
        'iosGradientFix: React Native has no JavaScript step for backgroundImage (native CSS ' +
          'parsing?), so iOS gradients with see-through stops will not match the web.',
      );
    }
    return false;
  }
  config.__unwrappedProcess = original;
  config.process = value => premultiplyGradients(original(value));
  return true;
}
