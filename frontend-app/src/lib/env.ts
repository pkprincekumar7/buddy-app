import Config from 'react-native-config';
import { Platform } from 'react-native';

// In development the web Vite server (port 5173) proxies /app-assets/* → S3.
// Mobile can hit the same Vite server directly — no S3 credentials needed.
// Android emulator reaches the host machine via 10.0.2.2; iOS simulator uses localhost.
const DEV_ASSETS_BASE =
  Platform.OS === 'android' ? 'http://10.0.2.2:5173' : 'http://localhost:5173';

// On Android emulator, 'localhost' in .env resolves to the emulator's own loopback,
// not the host machine. Remap it to 10.0.2.2 so API calls reach the dev server.
// Production URLs (non-localhost) and iOS simulator are unaffected.
function resolveApiUrl(raw: string): string {
  if (Platform.OS === 'android' && raw.includes('localhost')) {
    return raw.replace('localhost', '10.0.2.2');
  }
  return raw;
}

/** How long a generation is polled before the app gives up (api/polling.ts). */
export const DEFAULT_POLL_TIMEOUT_MS = 5 * 60_000;

/**
 * The poll timeout for this build: 5 minutes, unless this is the Maestro test build (`E2E=1`,
 * `.env.e2e`), which may set `POLL_TIMEOUT_MS` shorter so a device flow can see the deadline
 * pass (docs/mobile-ui-test-plan.md, section 4). Any other build ignores the setting.
 */
export function pollTimeoutMs(e2e?: string, raw?: string): number {
  const ms = Number(raw);
  return e2e === '1' && Number.isFinite(ms) && ms > 0
    ? ms
    : DEFAULT_POLL_TIMEOUT_MS;
}

/** One location's user pool, as the app signs in to it (docs/cognito-auth-plan.md 4.3). */
export interface PoolSettings {
  user_pool_id: string;
  client_id: string;
  /** The managed login domain, without the scheme (`auth-in.example.com`). */
  domain: string;
}

/**
 * The pools this build signs in to, by location: `USER_POOLS`, which the build workflows write
 * from the identity stack's SSM parameters (built in, decision 13.1 item 3;
 * scripts/mobile-pools.sh). One pool per `;`-separated entry, each
 * `location,user_pool_id,client_id,domain`: no quotes or braces, so react-native-config's
 * Gradle and Xcode steps carry it as it is. Anything malformed is left out, so a broken entry
 * means "that region isn't available".
 */
export function parsePools(raw?: string): Record<string, PoolSettings> {
  const pools: Record<string, PoolSettings> = {};
  for (const entry of (raw ?? '').split(';')) {
    const parts = entry.split(',').map(part => part.trim());
    if (parts.length !== 4 || parts.some(part => !part)) continue;
    const [location, user_pool_id, client_id, domain] = parts as [
      string,
      string,
      string,
      string,
    ];
    pools[location] = { user_pool_id, client_id, domain };
  }
  return pools;
}

export const env = {
  /** Sign in with the dev-only password form (`LOCAL_SIGNIN=1`: the local stack's sign-in,
   *  backend/tools/local_signin.py, or the Maestro stand-in), not managed login. Only the
   *  test build (.env.e2e) and a local .env set it; the build workflows never do. */
  LOCAL_SIGNIN: Config.LOCAL_SIGNIN === '1',
  USER_POOLS: parsePools(Config.USER_POOLS),
  API_URL: resolveApiUrl(Config.API_URL ?? ''),
  // Base URL for static assets (/app-assets/*).
  // Set CDN_BASE_URL in .env to point at the production web URL or S3 bucket.
  // Falls back to the local Vite dev server so dev just works without extra config.
  CDN_BASE_URL: Config.CDN_BASE_URL || DEV_ASSETS_BASE,
  POLL_TIMEOUT_MS: pollTimeoutMs(Config.E2E, Config.POLL_TIMEOUT_MS),
  /** The Maestro test build (`E2E=1`, `.env.e2e`): its sign-in screen guesses no country, so a
   *  flow's picks are the same whatever the machine's time zone. */
  E2E: Config.E2E === '1',
};
