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

export const env = {
  GOOGLE_CLIENT_ID: Config.GOOGLE_CLIENT_ID ?? '',
  IOS_CLIENT_ID: Config.IOS_CLIENT_ID ?? '',
  API_URL: resolveApiUrl(Config.API_URL ?? ''),
  // Base URL for static assets (/app-assets/*).
  // Set CDN_BASE_URL in .env to point at the production web URL or S3 bucket.
  // Falls back to the local Vite dev server so dev just works without extra config.
  CDN_BASE_URL: Config.CDN_BASE_URL || DEV_ASSETS_BASE,
  POLL_TIMEOUT_MS: pollTimeoutMs(Config.E2E, Config.POLL_TIMEOUT_MS),
};
