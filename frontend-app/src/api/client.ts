import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { DeviceEventEmitter } from 'react-native';
import { ApiError } from './errors';

// ---------------------------------------------------------------------------
// Where the session's tokens live: the iOS Keychain / Android Keystore (expo-secure-store),
// never AsyncStorage, which is plain files readable from a rooted device or an unencrypted
// backup (docs/cognito-auth-plan.md 4.3). Amplify keeps its Cognito tokens here through
// `secureStorage` (api/session.ts); the dev-only password session keeps its pair here too.
// Requests carry the access token as `Authorization: Bearer` (api/services.ts): React Native
// has no cookie jar.
// ---------------------------------------------------------------------------

// Only while the device is unlocked, and never restored onto another device from a backup.
const SECURE: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

// The keys this app has written, so `clear()` can remove them all (SecureStore can't list).
const INDEX_KEY = 'superpower.secure.keys';

// SecureStore keys allow only letters, digits, ".", "-" and "_": anything else (Amplify's
// keys hold the username) is written as `_` and its char code.
export function secureKey(key: string): string {
  return key.replace(
    /[^A-Za-z0-9.-]/g,
    ch => `_${ch.charCodeAt(0).toString(16)}_`,
  );
}

// Once per app start, before the store is used: a fresh install forgets any tokens. The iOS
// Keychain outlives an uninstall, while AsyncStorage (the app's own files) doesn't, so a
// missing INSTALLED_KEY means this install never signed in, and whatever the Keychain holds
// belongs to whoever used the app last. Builds before Cognito kept the auth service's pair
// under the old keys, which go too.
const INSTALLED_KEY = 'superpower:installed';
const OLD_KEYS = ['superpower.access_token', 'superpower.refresh_token'];
const PLAINTEXT_KEYS = ['superpower:access_token', 'superpower:refresh_token'];
let prepared: Promise<void> | null = null;
function prepare(): Promise<void> {
  prepared ??= (async () => {
    await AsyncStorage.removeMany(PLAINTEXT_KEYS);
    await Promise.all(
      OLD_KEYS.map(k => SecureStore.deleteItemAsync(k, SECURE)),
    );
    if ((await AsyncStorage.getItem(INSTALLED_KEY)) === null) {
      await clearAll();
      await AsyncStorage.setItem(INSTALLED_KEY, '1');
    }
  })().catch((err: unknown) => {
    prepared = null; // tried again on the next use
    throw err; // never hand out tokens this install may not own
  });
  return prepared;
}

async function readIndex(): Promise<string[]> {
  const raw = await SecureStore.getItemAsync(INDEX_KEY, SECURE);
  if (!raw) return [];
  try {
    const keys: unknown = JSON.parse(raw);
    return Array.isArray(keys)
      ? keys.filter((k): k is string => typeof k === 'string')
      : [];
  } catch {
    return [];
  }
}

async function clearAll(): Promise<void> {
  const keys = await readIndex();
  await Promise.all(keys.map(k => SecureStore.deleteItemAsync(k, SECURE)));
  await SecureStore.deleteItemAsync(INDEX_KEY, SECURE);
}

/** A key-value store in the Keychain / Keystore: Amplify's token storage
 *  (`KeyValueStorageInterface`), and the password session's. */
export const secureStorage = {
  async getItem(key: string): Promise<string | null> {
    await prepare();
    return SecureStore.getItemAsync(secureKey(key), SECURE);
  },
  async setItem(key: string, value: string): Promise<void> {
    await prepare(); // after a fresh install's clean-up, never wiped by it
    const stored = secureKey(key);
    const keys = await readIndex();
    if (!keys.includes(stored)) {
      await SecureStore.setItemAsync(
        INDEX_KEY,
        JSON.stringify([...keys, stored]),
        SECURE,
      );
    }
    await SecureStore.setItemAsync(stored, value, SECURE);
  },
  async removeItem(key: string): Promise<void> {
    await prepare();
    await SecureStore.deleteItemAsync(secureKey(key), SECURE);
  },
  async clear(): Promise<void> {
    await prepare();
    await clearAll();
  },
};

/** Only a refresh refused as signed out (401 `not_signed_in` or `session_ended`) ends the
 *  session: a network error, a 5xx or a 429 leaves the user signed in (AuthContext shows its
 *  retry screen), as on the web. */
export function isSessionEnded(err: unknown): boolean {
  return err instanceof ApiError && err.status === 401;
}

/** The session is over: AuthContext drops the user, which swaps in the sign-in screen. */
export const AUTH_EXPIRED_EVENT = 'superpower:auth-expired';
/** A fresh token was refused as not onboarded (api/services.ts): the first-run step shows. */
export const ONBOARDING_REQUIRED_EVENT = 'superpower:onboarding-required';

export function dispatchAuthExpired(): void {
  DeviceEventEmitter.emit(AUTH_EXPIRED_EVENT);
}

export function dispatchOnboardingRequired(): void {
  DeviceEventEmitter.emit(ONBOARDING_REQUIRED_EVENT);
}
