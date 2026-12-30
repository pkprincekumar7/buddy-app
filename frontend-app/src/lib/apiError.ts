import { ApiError } from '@/api/errors';

interface HttpErrorOptions {
  fallback?: string;
  statusMessages?: Record<number, string>;
  codeMessages?: Record<string, string>;
}

/**
 * The users service's 403 for a blocked country (the first-run step) and the WAF's geo-block
 * 403 (infra-live-edge/terraform/waf.tf) share the body
 * `{"detail": {"code": "country_not_supported", "msg": "..."}}`. Returns that
 * message, so callers' generic per-status text never masks it.
 */
function countryNotSupportedMessage(
  err: ApiError | Error | null | undefined,
): string | undefined {
  if (!(err instanceof ApiError) || typeof err.detail !== 'object')
    return undefined;
  if (err.detail.code !== 'country_not_supported') return undefined;
  const msg = err.detail.msg;
  return typeof msg === 'string'
    ? msg
    : 'This service is not available in your country.';
}

/** The service's own message: `detail.msg`, or a 422's first problem. */
function serviceMessage(
  err: ApiError | Error | null | undefined,
): string | undefined {
  if (!(err instanceof ApiError) || typeof err.detail !== 'object')
    return undefined;
  const msg = err.detail.msg;
  if (typeof msg === 'string') return msg;
  const errors = err.detail.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first: unknown = errors[0];
    const text =
      first && typeof first === 'object'
        ? (first as { msg?: unknown }).msg
        : undefined;
    // pydantic prefixes a validator's own message with "Value error, ".
    if (typeof text === 'string') return text.replace(/^Value error, /, '');
  }
  return undefined;
}

const UNAVAILABLE = 'Service temporarily unavailable. Please try again later.';
const UNREACHABLE =
  "We couldn't reach Superpower. Check your connection and try again.";

/**
 * The message to show for a failed call. In order: a blocked country; `codeMessages` for
 * the service's `detail.code` (match on codes, not text); `statusMessages` by status; the
 * service's own message; a plain-text detail; then `fallback`. No answer at all (fetch's
 * TypeError: offline, or the request never left) says so; a body that wasn't the API's (an
 * HTML error page, given as `<status> <statusText>`) gets `fallback`, not its status line.
 */
export function httpErrorMessage(
  err: ApiError | Error | null | undefined,
  {
    fallback = 'Something went wrong.',
    statusMessages = {},
    codeMessages = {},
  }: HttpErrorOptions = {},
): string {
  const countryMessage = countryNotSupportedMessage(err);
  if (countryMessage != null) return countryMessage;
  if (err instanceof ApiError) {
    const byCode = err.code != null ? codeMessages[err.code] : undefined;
    if (byCode != null) return byCode;
    const byStatus = statusMessages[err.status];
    if (byStatus != null) return byStatus;
    const fromService = serviceMessage(err);
    if (fromService != null) return fromService;
    if (typeof err.detail !== 'string') return fallback;
    const statusLine =
      err.detail === `${err.status}` || err.detail.startsWith(`${err.status} `);
    return statusLine ? fallback : err.detail;
  }
  if (err instanceof TypeError) return UNREACHABLE;
  return err?.message ?? fallback;
}

/** What the error screen says for a failed `GET /users/me`: a sentence for the codes that
 *  keep a signed-in person out (the screen also offers Sign out), never the raw response. */
export function authErrorMessage(error: unknown): string {
  // No answer at all (offline, or the request never left).
  if (!(error instanceof ApiError)) return UNREACHABLE;
  return httpErrorMessage(error, {
    fallback: UNAVAILABLE,
    codeMessages: {
      account_not_linked:
        "This account isn't set up for Superpower. Sign out and sign in with the account you were invited with, or contact support.",
      location_not_served:
        "We couldn't reach your account's region just now. Try again, or sign out and sign in again.",
      refresh_unavailable:
        "We couldn't reach the sign-in service. Check your connection and try again.",
    },
    statusMessages: {
      500: UNAVAILABLE,
      502: UNAVAILABLE,
      503: UNAVAILABLE,
      504: UNAVAILABLE,
    },
  });
}
