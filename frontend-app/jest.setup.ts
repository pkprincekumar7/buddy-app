import '@testing-library/jest-native/extend-expect';

// Gesture handler must be set up before tests that use react-navigation
import 'react-native-gesture-handler/jestSetup';
// Gesture handler 3.3 installs its UI-runtime bindings on a microtask, which asks Worklets for
// the UI runtime — unavailable under Jest, so the test crashes. Its 3.5 jestSetup mocks this;
// until Expo's expected version reaches 3.5, mock it here.
// Both builds, like its own jestSetup: some imports resolve to src/, others to lib/module/.
jest.mock(
  'react-native-gesture-handler/src/handlers/gestures/installUIRuntimeBindings',
  () => ({ installUIRuntimeBindings: jest.fn() }),
);
jest.mock(
  'react-native-gesture-handler/lib/module/handlers/gestures/installUIRuntimeBindings',
  () => ({ installUIRuntimeBindings: jest.fn() }),
);

// Silence non-critical RN warnings in tests. Everything else goes to the real warn,
// kept before the spy replaces it (calling console.warn here would call the spy).
const realWarn = console.warn.bind(console);
jest
  .spyOn(console, 'warn')
  .mockImplementation((msg: string, ...rest: unknown[]) => {
    if (typeof msg === 'string' && msg.includes('VirtualizedLists')) return;
    if (typeof msg === 'string' && msg.includes('NativeWind')) return;
    // @react-navigation/stack loads InteractionManager when it can't read the RN version,
    // which the Jest preset doesn't set; on RN 0.82+ devices it never loads it.
    if (
      typeof msg === 'string' &&
      msg.includes('InteractionManager has been deprecated')
    )
      return;

    realWarn(msg, ...rest);
  });

// Mock react-native-config so env vars resolve to empty strings in tests
jest.mock('react-native-config', () => ({
  default: {},
  API_URL: '',
  // One location's pool, so the managed-login session can be set up (api/session.ts).
  USER_POOLS: 'in,ap-south-1_test,test-client,auth-in.example.test',
}));

// Amplify Auth (api/session.ts): no native browser or Cognito under Jest. Each test sets what
// the calls answer.
jest.mock('aws-amplify', () => ({ Amplify: { configure: jest.fn() } }));
jest.mock('aws-amplify/auth', () => ({
  fetchAuthSession: jest.fn().mockResolvedValue({}),
  signInWithRedirect: jest.fn().mockResolvedValue(undefined),
  signOut: jest.fn().mockResolvedValue(undefined),
}));
// The browser session sign-in and the passkey page open in (api/session.ts's openPasskeyPage).
const mockOpenAuthSessionAsync = jest.fn().mockResolvedValue(null);
jest.mock('@aws-amplify/react-native', () => ({
  loadAmplifyWebBrowser: () => ({
    openAuthSessionAsync: mockOpenAuthSessionAsync,
  }),
}));
jest.mock('aws-amplify/auth/cognito', () => ({
  cognitoUserPoolsTokenProvider: {
    setAuthConfig: jest.fn(),
    setKeyValueStorage: jest.fn(),
    tokenOrchestrator: { clearTokens: jest.fn().mockResolvedValue(undefined) },
  },
}));

// Mock AsyncStorage (no official jest mock shipped in this version)
jest.mock('@react-native-async-storage/async-storage', () => {
  const store: Record<string, string> = {};
  return {
    setItem: jest.fn((key: string, value: string) => {
      store[key] = value;
      return Promise.resolve();
    }),
    getItem: jest.fn((key: string) => Promise.resolve(store[key] ?? null)),
    removeItem: jest.fn((key: string) => {
      delete store[key];
      return Promise.resolve();
    }),
    multiGet: jest.fn((keys: string[]) =>
      Promise.resolve(keys.map(k => [k, store[k] ?? null])),
    ),
    multiSet: jest.fn((pairs: [string, string][]) => {
      pairs.forEach(([k, v]) => {
        store[k] = v;
      });
      return Promise.resolve();
    }),
    multiRemove: jest.fn((keys: string[]) => {
      keys.forEach(k => {
        delete store[k];
      });
      return Promise.resolve();
    }),
    clear: jest.fn(() => {
      Object.keys(store).forEach(k => {
        delete store[k];
      });
      return Promise.resolve();
    }),
    getAllKeys: jest.fn(() => Promise.resolve(Object.keys(store))),
    removeMany: jest.fn((keys: string[]) => {
      keys.forEach(k => {
        delete store[k];
      });
      return Promise.resolve();
    }),
  };
});

// An app that has started on this device before: the token store only forgets the
// Keychain on a fresh install (api/client.ts, prepare). Tests of that path remove it.
beforeEach(async () => {
  const AsyncStorage = jest.requireMock(
    '@react-native-async-storage/async-storage',
  ) as { setItem: (k: string, v: string) => Promise<void> };
  await AsyncStorage.setItem('superpower:installed', '1');
});

// The native date picker (lifepathway/fields.tsx, DateInput): no native module in Node.
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: () => null,
  DateTimePickerAndroid: { open: jest.fn() },
}));

// Mock expo-secure-store (the token store): an in-memory Keychain/Keystore.
jest.mock('expo-secure-store', () => {
  const store: Record<string, string> = {};
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
    setItemAsync: jest.fn((key: string, value: string) => {
      store[key] = value;
      return Promise.resolve();
    }),
    getItemAsync: jest.fn((key: string) => Promise.resolve(store[key] ?? null)),
    deleteItemAsync: jest.fn((key: string) => {
      delete store[key];
      return Promise.resolve();
    }),
  };
});

// Stub native modules that are unavailable in the Node test environment
jest.mock('@shopify/react-native-skia', () => ({
  matchFont: () => null,
  Skia: {},
}));

jest.mock('@notifee/react-native', () => ({
  __esModule: true,
  default: {
    requestPermission: jest.fn().mockResolvedValue({ authorizationStatus: 1 }),
    getNotificationSettings: jest
      .fn()
      .mockResolvedValue({ authorizationStatus: 1 }),
    createChannel: jest.fn().mockResolvedValue('superpower'),
    displayNotification: jest.fn().mockResolvedValue(undefined),
    createTriggerNotification: jest.fn().mockResolvedValue('notification-id'),
    cancelNotification: jest.fn().mockResolvedValue(undefined),
    cancelAllNotifications: jest.fn().mockResolvedValue(undefined),
    onForegroundEvent: jest.fn().mockReturnValue(() => undefined),
  },
  AuthorizationStatus: { AUTHORIZED: 1, PROVISIONAL: 2 },
  AndroidImportance: { HIGH: 4 },
  TriggerType: { TIMESTAMP: 0 },
}));

jest.mock('victory-native', () => ({
  CartesianChart: 'CartesianChart',
  Line: 'Line',
  Bar: 'Bar',
}));

jest.mock('react-native-toast-message', () => ({
  __esModule: true,
  default: Object.assign(() => null, { show: jest.fn(), hide: jest.fn() }),
  BaseToast: 'BaseToast',
  ErrorToast: 'ErrorToast',
}));

jest.mock('react-native-reanimated', () => ({
  ...require('react-native-reanimated/mock'),
  useReducedMotion: () => false,
  // CSS-animation timing helpers aren't in Reanimated's mock.
  cubicBezier: (...args: number[]) => `cubic-bezier(${args.join(',')})`,
  steps: (n: number) => `steps(${n})`,
}));

jest.mock('expo-video', () => ({
  createVideoPlayer: jest.fn(() => ({
    play: jest.fn(),
    pause: jest.fn(),
    release: jest.fn(),
    volume: 1,
    loop: false,
  })),
  useVideoPlayer: jest.fn(() => ({ play: jest.fn(), pause: jest.fn() })),
  VideoView: 'VideoView',
}));

jest.mock('expo', () => ({ useEventListener: jest.fn(), useEvent: jest.fn() }));

jest.mock('expo-font', () => ({ useFonts: () => [true, null] }));

// The data export's file and share sheet (components/account/DataSection.tsx): no native
// module under Jest. exportFile.test.ts replaces the file system with one that records files.
jest.mock('expo-file-system', () => ({
  Paths: { cache: { uri: 'file:///cache', list: () => [] } },
  File: jest.fn().mockImplementation((_dir: string, name: string) => ({
    uri: `file:///cache/${name}`,
    exists: false,
    create: jest.fn(),
    write: jest.fn(),
    delete: jest.fn(),
  })),
}));
jest.mock('expo-sharing', () => ({
  shareAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('expo-image-picker', () => ({
  UIImagePickerPreferredAssetRepresentationMode: { Compatible: 'compatible' },
  launchImageLibraryAsync: jest
    .fn()
    .mockResolvedValue({ canceled: true, assets: null }),
  launchCameraAsync: jest
    .fn()
    .mockResolvedValue({ canceled: true, assets: null }),
  requestMediaLibraryPermissionsAsync: jest
    .fn()
    .mockResolvedValue({ granted: true }),
  requestCameraPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
}));

jest.mock('expo-speech-recognition', () => ({
  ExpoSpeechRecognitionModule: {
    requestPermissionsAsync: jest.fn().mockResolvedValue({ granted: true }),
    start: jest.fn(),
    stop: jest.fn(),
    abort: jest.fn(),
  },
  useSpeechRecognitionEvent: jest.fn(),
}));

jest.mock('@mhpdev/react-native-speech', () => ({
  __esModule: true,
  default: {
    speak: jest.fn().mockResolvedValue('id'),
    stop: jest.fn().mockResolvedValue(undefined),
    configure: jest.fn(),
    onFinish: jest.fn(() => ({ remove: jest.fn() })),
    onStopped: jest.fn(() => ({ remove: jest.fn() })),
  },
}));
