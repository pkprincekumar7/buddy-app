import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { secureKey, secureStorage } from '../api/client';

// The session's tokens live in the Keychain / Keystore (expo-secure-store), never in
// AsyncStorage's plain files (docs/cognito-auth-plan.md 4.3): Amplify's through this store, and
// the dev-only password session's.

const SECURE = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function freshStore(): typeof secureStorage {
  // A fresh module, as on the first start of the app: the clean-up runs once.
  let fresh: typeof secureStorage | undefined;
  jest.isolateModules(() => {
    fresh = (
      require('../api/client') as { secureStorage: typeof secureStorage }
    ).secureStorage;
  });
  if (!fresh) throw new Error('not loaded');
  return fresh;
}

test('values go to the secure store, for this device only while it is unlocked', async () => {
  await secureStorage.setItem('superpower.local.access', 'access-1');

  expect(SecureStore.setItemAsync).toHaveBeenCalledWith(
    'superpower.local.access',
    'access-1',
    SECURE,
  );
  expect(await secureStorage.getItem('superpower.local.access')).toBe(
    'access-1',
  );
  const written = (AsyncStorage.setItem as jest.Mock).mock.calls.map(
    ([, value]) => value as string,
  );
  expect(written).not.toContain('access-1');
});

test("Amplify's keys are written in the characters the Keychain allows", async () => {
  const key =
    'CognitoIdentityServiceProvider.client.sarah@example.test.accessToken';
  expect(secureKey(key)).toMatch(/^[A-Za-z0-9._-]+$/);
  expect(secureKey('a@b')).not.toBe(secureKey('a#b'));
  await secureStorage.setItem(key, 'token');
  expect(await secureStorage.getItem(key)).toBe('token');
  await secureStorage.removeItem(key);
  expect(await secureStorage.getItem(key)).toBeNull();
});

test('clear removes every value this app wrote', async () => {
  await secureStorage.setItem('one', '1');
  await secureStorage.setItem('two', '2');
  await secureStorage.setItem('one', '1 again'); // listed once
  await secureStorage.clear();
  expect(await secureStorage.getItem('one')).toBeNull();
  expect(await secureStorage.getItem('two')).toBeNull();
});

test('a fresh install forgets what the Keychain kept from before', async () => {
  await secureStorage.setItem('left-behind', 'old');
  await AsyncStorage.removeItem('superpower:installed');
  const fresh = freshStore();
  expect(await fresh.getItem('left-behind')).toBeNull();
  expect(await AsyncStorage.getItem('superpower:installed')).toBe('1');
});

test("the auth service's old tokens are deleted, not carried over", async () => {
  await AsyncStorage.setItem('superpower:access_token', 'old-access');
  await SecureStore.setItemAsync(
    'superpower.refresh_token',
    'old-refresh',
    SECURE,
  );
  const fresh = freshStore();
  await fresh.getItem('anything');
  expect(await AsyncStorage.getItem('superpower:access_token')).toBeNull();
  expect(
    await SecureStore.getItemAsync('superpower.refresh_token', SECURE),
  ).toBeNull();
});

test('a failed clean-up hands out nothing, and runs again on the next use', async () => {
  await AsyncStorage.removeItem('superpower:installed');
  const fresh = freshStore();
  (AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(
    new Error('locked'),
  );
  await expect(fresh.getItem('x')).rejects.toThrow('locked');
  expect(await fresh.getItem('x')).toBeNull();
});
