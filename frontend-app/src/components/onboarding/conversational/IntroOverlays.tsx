import React, { useEffect, useState } from 'react';
import { Image, View, useWindowDimensions } from 'react-native';
import { Portal } from '@/components/ui/portal';
import Animated, {
  Easing,
  Keyframe,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from 'react-native-reanimated';
import { env } from '@/lib/env';
import { gradient, raw, recipe } from '@/theme';
import { useEntering } from '@/lib/animations';

const easeOut = Easing.out(Easing.ease);

/**
 * Web `fixed inset-0 z-50` overlay wrapped in <AnimatePresence>: an RN Modal
 * (so it covers the stack header like the web's fixed layer) that fades in
 * over `enterMs` (0 = appears at full opacity, like `initial={{ opacity: 1 }}`)
 * and stays mounted for `exitMs` while fading out after `visible` goes false.
 */
function FadeModal({
  visible,
  enterMs,
  exitMs,
  children,
}: {
  visible: boolean;
  enterMs: number;
  exitMs: number;
  children: React.ReactNode;
}) {
  const [mounted, setMounted] = useState(visible);
  const opacity = useSharedValue(visible && enterMs > 0 ? 0 : 1);

  useEffect(() => {
    if (visible) {
      setMounted(true);
      opacity.value = withTiming(1, { duration: enterMs });
      return undefined;
    }
    opacity.value = withTiming(0, { duration: exitMs });
    const t = setTimeout(() => setMounted(false), exitMs);
    return () => clearTimeout(t);
  }, [visible, enterMs, exitMs, opacity]);

  const style = useAnimatedStyle(() => ({ opacity: opacity.value }));

  if (!mounted) return null;
  return (
    <Portal>
      <Animated.View className="flex-1" style={style}>
        {children}
      </Animated.View>
    </Portal>
  );
}

// ── Ivy intro splash ─────────────────────────────────────────────────────────

const IVY_INTRO_URI = `${env.CDN_BASE_URL}/app-assets/avatars/ivy-intro.jpg`;

// web: initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}, delay 0.3, 0.6s.
const GREETING_ENTERING = new Keyframe({
  0: { opacity: 0, transform: [{ translateY: 10 }] },
  100: { opacity: 1, transform: [{ translateY: 0 }], easing: easeOut },
})
  .duration(600)
  .delay(300);

function IvyIntroScreen() {
  const enter = useEntering();
  const { width, height } = useWindowDimensions();
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);

  // object-cover + object-top: scale to cover, centre horizontally, pin to the top edge.
  const imageFrame = (() => {
    if (!natural || natural.w <= 0 || natural.h <= 0)
      return { width, height, left: 0, top: 0 };
    const scale = Math.max(width / natural.w, height / natural.h);
    const w = natural.w * scale;
    const h = natural.h * scale;
    return { width: w, height: h, left: (width - w) / 2, top: 0 };
  })();

  return (
    <View
      className="flex-1 overflow-hidden"
      style={{ backgroundColor: raw['bg-deep-3'] }}
    >
      <Image
        source={{ uri: IVY_INTRO_URI }}
        accessibilityLabel="Ivy"
        resizeMode="cover"
        onLoad={e => {
          const { width: w, height: h } = e.nativeEvent.source;
          setNatural({ w, h });
        }}
        style={{ position: 'absolute', ...imageFrame }}
      />
      {/* Dark gradient veil */}
      <View
        className="absolute inset-0"
        style={{ experimental_backgroundImage: gradient.onboardingIntroVeil }}
      />
      {/* Greeting text */}
      <Animated.Text
        entering={enter(GREETING_ENTERING)}
        className="absolute bottom-16 left-0 right-0 px-8 text-center text-xl font-bold text-white"
        style={[recipe.onboardingIntroTextShadow, { lineHeight: 20 * 1.375 }]}
      >
        Hi, I am Ivy. Let&apos;s transform your child to their superpower
        personality.
      </Animated.Text>
    </View>
  );
}

export function IvyIntroOverlay({ visible }: { visible: boolean }) {
  return (
    <FadeModal visible={visible} enterMs={0} exitMs={500}>
      <IvyIntroScreen />
    </FadeModal>
  );
}
