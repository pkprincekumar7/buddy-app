// How a stubbed request finds its answer (docs/web-ui-test-plan.md, section 5), shared by the
// Playwright fixture (e2e/fixtures.ts) and the mobile app's stand-in server
// (frontend-app/e2e-stand-in/server.mts, docs/mobile-ui-test-plan.md, section 5): one copy, so
// both apps are answered the same way. No Playwright imports: the stand-in runs in plain Node.

import type { BodyOf, RouteKey } from './routes';

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 500 | 501 | 502 | 503;

/** A success reply typed by its route, or an error reply with any body. */
export type Reply<K extends RouteKey> =
  { status?: 200 | 201 | 202 | 204; body: BodyOf<K> } | { status: ErrorStatus; body?: unknown };

/** What a handler sees of the request. `count` is this route's 1-based call number. */
export interface Call {
  key: RouteKey;
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: unknown;
  count: number;
}

export type Handler<K extends RouteKey> = (call: Call) => Reply<K> | Promise<Reply<K>>;
export type Stub<K extends RouteKey> = Reply<K> | Handler<K>;
export type Stubs = { [K in RouteKey]?: Stub<K> };

export interface Matcher {
  key: RouteKey;
  method: string;
  segments: string[];
  placeholders: number;
}

function matcherOf(key: RouteKey): Matcher {
  const [method = '', path = ''] = key.split(' ');
  const segments = path.split('/').slice(1);
  return {
    key,
    method,
    segments,
    placeholders: segments.filter((s) => s.startsWith('{')).length,
  };
}

/** The stubs' matchers, the fewest placeholders first, so literal segments win over `{x}`. */
export function matchersOf(stubs: Stubs): Matcher[] {
  return (Object.keys(stubs) as RouteKey[])
    .map(matcherOf)
    .sort((a, b) => a.placeholders - b.placeholders);
}

/** The route a request is for, and its path parameters; literal segments win over `{x}`. */
export function match(
  matchers: Matcher[],
  method: string,
  path: string,
): { key: RouteKey; params: Record<string, string> } | undefined {
  const parts = path.split('/').slice(1);
  for (const m of matchers) {
    if (m.method !== method || m.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const ok = m.segments.every((seg, i) => {
      const part = decodeURIComponent(parts[i] ?? '');
      if (seg.startsWith('{')) {
        params[seg.slice(1, -1)] = part;
        return part !== '';
      }
      return seg === part;
    });
    if (ok) return { key: m.key, params };
  }
  return undefined;
}

export async function resolve<K extends RouteKey>(
  stub: Stub<K> | undefined,
  call: Call,
): Promise<Reply<K>> {
  if (!stub) return { status: 501, body: { detail: `no stub for ${call.key}` } };
  return typeof stub === 'function' ? stub(call) : stub;
}
