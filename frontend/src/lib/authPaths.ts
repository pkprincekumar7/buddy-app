/** The sign-in screen: the country picker that starts the managed login (lib/signIn.ts). */
export const SIGN_IN_PATH = '/Login';

/** Routes that are publicly accessible without authentication. */
export const PUBLIC_AUTH_PATHS = [SIGN_IN_PATH] as const;

export const isPublicAuthPath = (path: string): boolean =>
  (PUBLIC_AUTH_PATHS as readonly string[]).includes(path);

/**
 * Where to go after signing in: the page the person was sent away from (`from`, in the sign-in
 * page's location state), when it's one of this app's own pages, else `fallback`. Only a
 * plain in-app path is followed: never another site ("//…", a scheme) or a sign-in page.
 */
export function afterSignIn(state: unknown, fallback: string): string {
  const from = state && typeof state === 'object' ? (state as { from?: unknown }).from : undefined;
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('//')) return fallback;
  if (from.includes('\\') || isPublicAuthPath(from.split(/[?#]/)[0] ?? '')) return fallback;
  return from;
}

/**
 * The page to come back to after signing in, query and hash included (a Growth Map link's
 * `?q=`), but not the edge's `auth_error`, which is for the sign-in screen only.
 */
export function returnPathOf(at: { pathname: string; search: string; hash: string }): string {
  const params = new URLSearchParams(at.search);
  params.delete('auth_error');
  const search = params.toString();
  return `${at.pathname}${search ? `?${search}` : ''}${at.hash}`;
}
