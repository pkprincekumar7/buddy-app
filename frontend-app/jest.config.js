/** @type {import('jest').Config} */
module.exports = {
  preset: '@react-native/jest-preset',
  // Reanimated's + Worklets' resolvers (skip their *.native.* files under Jest) chained with the
  // preset's own (see jest.resolver.js).
  resolver: '<rootDir>/jest.resolver.js',

  // Path alias @/ → src/
  moduleNameMapper: {
    '^@/(.*)$': '<rootDir>/src/$1',
    '\\.css$': '<rootDir>/__mocks__/styleMock.js',
    '\\.(ttf|mp3|mp4|png|jpg)$': '<rootDir>/__mocks__/fileMock.js',
    // lucide-react-native's own CommonJS build. From 1.74 its exports send the "react-native"
    // condition (which Jest's React Native environment uses) to the ESM .mjs build, and the
    // preset only runs Babel on .js/.ts/.tsx, so `export` failed. Jest only: Metro still
    // bundles the ESM build.
    '^lucide-react-native$':
      '<rootDir>/node_modules/lucide-react-native/dist/cjs/lucide-react-native.js',
  },

  // Extend Jest with RNTL + jest-native matchers
  setupFilesAfterEnv: ['<rootDir>/jest.setup.ts'],

  // Transform RN packages that ship ESM / modern JS
  transformIgnorePatterns: [
    'node_modules/(?!(react-native|@react-native|@react-navigation|nativewind|react-native-css-interop|react-native-reanimated|react-native-worklets|react-native-toast-message|@shopify/react-native-skia|victory-native|@notifee|lucide-react-native|react-native-svg|react-native-safe-area-context|@react-native-async-storage|react-native-config|react-native-gesture-handler|expo|expo-.*|@expo|@mhpdev)/)',
  ],

  // The coverage ratchet (`yarn test:coverage`; CI and check.sh run it). Every source file
  // counts, loaded by a test or not (0% then), so the number isn't flattered. Left out: the
  // tests, the generated API types, and screens/: a screen is navigation and wiring, which
  // the device flows check (Maestro), not Jest. Raise a threshold when coverage rises (a
  // ratchet only goes up); never lower one to make a change pass: add the tests it needs.
  // Global only: Jest takes a file under a per-folder threshold out of the global number.
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/*.d.ts',
    '!src/**/*.test.{ts,tsx}',
    '!src/__tests__/**',
    '!src/api/generated/**',
    '!src/screens/**',
  ],
  coverageReporters: ['text-summary', 'html', 'json-summary'],
  // Measured 2026-12-11 at lines 87.1%, statements 86.0%, functions 79.7%, branches 72.8%
  // (2026-12-10: 56.3, 55.1, 48.2, 38.3; earlier on 2026-12-11: 76.9, 75.4, 67.7, 61.1; then
  // tests for AppHeader, the router, observations, TTS and ambient audio, voice recognition,
  // the connect modals, life-pathway fields and 90-day section, profile sections and splash).
  // 2026-12-29, after the move to Cognito (the session, the account sections): lines 87.5%,
  // statements 86.4%, functions 81.1%, branches 73.2%.
  coverageThreshold: {
    global: { lines: 87, statements: 86, functions: 81, branches: 73 },
  },
};
