import { test as base, expect, type Page, type Request, type Route } from '@playwright/test';
import type { RouteKey } from './data/routes';
import {
  match,
  matchersOf,
  resolve,
  type Call,
  type ErrorStatus,
  type Matcher,
  type Stub,
  type Stubs,
} from './data/match';
import { scenarios, type ScenarioName } from './data/scenarios';
import { CHILD_ID, USER_ID } from './data/builders';
import { GrowServer } from './data/grow';
import { KidServer } from './data/kid';
import { TransformServer } from './data/transform';

/**
 * The stubbed API (docs/web-ui-test-plan.md, section 5). Every /api/v1 request is answered
 * from `api.stubs`, keyed by the spec's route ("GET /children/{id}/kids"), so the real web
 * app runs with no backend and writes nothing real. A test starts from a scenario
 * (`api.use('childWithPlan')`, default `everythingDone`) and changes only what it needs. A
 * request no stub answers fails the test in teardown, naming the route. The matching itself is
 * in data/match.ts, shared with the mobile app's stand-in server.
 *
 * The edge's `/auth/*` routes (lib/signIn.ts) are answered here too, as `api.edge`: sign-in
 * comes straight back signed in (or with `/?auth_error=…`), sign-out comes back signed out,
 * `POST /auth/refresh` answers `edge.refresh`'s status, and `GET /auth/passkey` comes back to
 * the settings page, as managed login's add-a-passkey page does.
 */

/** lib/passkeyPrompt.ts's key. */
const PASSKEY_PROMPT_KEY = 'superpower.passkeyPrompt';

export type { Call, ErrorStatus, Handler, Reply, Stub, Stubs } from './data/match';

function bodyOf(request: Request): unknown {
  try {
    return request.postDataJSON() as unknown;
  } catch {
    return request.postData(); // FormData (speech upload) or text
  }
}

/** What the edge token handler (`/auth/*`) does in a test, and what it was asked. */
export interface Edge {
  /** `POST /auth/refresh`'s status: 204 new cookies, 401 session ended, 503 Cognito down. */
  refresh: 204 | 401 | 503;
  /** The scenario a sign-in comes back to (default `everythingDone`). */
  signInTo: ScenarioName | null;
  /** Run after `signInTo` is in place, to change what the signed-in account sees. */
  afterSignIn: (() => void) | null;
  /** Comes back from managed login with `/?auth_error=<this>` instead of signing in. */
  signInError: string | null;
  /** The locations sign-in was started for, in order. */
  readonly signIns: string[];
  /** `POST /auth/signout` calls. */
  signOuts: number;
  /** `POST /auth/refresh` calls. */
  refreshes: number;
  /** `GET /auth/passkey` visits: managed login's add-a-passkey page, which returns to the
   *  settings page. */
  passkeys: number;
}

export class Api {
  stubs: Stubs;
  readonly edge: Edge = {
    refresh: 204,
    signInTo: null,
    afterSignIn: null,
    signInError: null,
    signIns: [],
    signOuts: 0,
    refreshes: 0,
    passkeys: 0,
  };
  /** Requests answered, in order. */
  readonly calls: Call[] = [];
  /** Requests no stub answered, "METHOD /path". */
  readonly missing: string[] = [];
  private readonly counts = new Map<string, number>();
  private matchers: Matcher[] | undefined;

  constructor(stubs: Stubs) {
    this.stubs = stubs;
  }

  /** Replace every stub with a scenario's (section 5.3). */
  use(name: ScenarioName): this {
    this.stubs = scenarios[name]();
    this.matchers = undefined;
    // Signed out has no refresh cookie: the edge refuses the refresh.
    this.edge.refresh = name === 'signedOut' ? 401 : 204;
    return this;
  }

  set<K extends RouteKey>(key: K, stub: Stub<K>): this {
    (this.stubs as Record<string, unknown>)[key] = stub;
    this.matchers = undefined;
    return this;
  }

  /** The stub currently answering `key` (to wrap it). */
  get<K extends RouteKey>(key: K): Stub<K> | undefined {
    return (this.stubs as Record<string, Stub<K> | undefined>)[key];
  }

  /** Child view's activity from `initial`, changed by each event as the server does. */
  kids(initial?: ConstructorParameters<typeof KidServer>[0]): KidServer {
    const server = new KidServer(initial);
    Object.assign(this.stubs, server.stubs());
    this.matchers = undefined;
    return server;
  }

  /** Parent-view Grow from `areas`: saves kept, generations as jobs (data/grow.ts). */
  grow(...args: ConstructorParameters<typeof GrowServer>): GrowServer {
    const server = new GrowServer(...args);
    Object.assign(this.stubs, server.stubs());
    this.matchers = undefined;
    return server;
  }

  /** Life Pathway's plan document (data/transform.ts): saves merged, generations as jobs. */
  transform(...args: ConstructorParameters<typeof TransformServer>): TransformServer {
    const server = new TransformServer(...args);
    Object.assign(this.stubs, server.stubs());
    this.matchers = undefined;
    return server;
  }

  /** `key` answers `status` from now on. */
  fail(key: RouteKey, status: ErrorStatus = 500, detail: unknown = 'Something went wrong'): this {
    return this.set(key, { status, body: { detail } });
  }

  /** `key` fails once, then answers as before (for Try again). */
  failOnce<K extends RouteKey>(
    key: K,
    status: ErrorStatus = 500,
    detail: unknown = 'Something went wrong',
  ): this {
    const before = this.get(key);
    let failed = false;
    return this.set(key, async (call) => {
      if (!failed) {
        failed = true;
        return { status, body: { detail } };
      }
      return resolve(before, call);
    });
  }

  /** 403 circle_locked, as a service answers for a circle not yet open. */
  locked(key: RouteKey): this {
    return this.fail(key, 403, { code: 'circle_locked', msg: 'Finish the earlier circles first.' });
  }

  notFound(key: RouteKey): this {
    return this.fail(key, 404, { code: 'child_not_found', msg: 'Child not found' });
  }

  /** Hold `key`'s reply for `ms`, to see its loading state. */
  slow<K extends RouteKey>(key: K, ms: number): this {
    const before = this.get(key);
    return this.set(key, async (call) => {
      await new Promise((r) => setTimeout(r, ms));
      return resolve(before, call);
    });
  }

  /** The next call to `key` gets 401; the refresh succeeds and the retry is answered. */
  expireSession<K extends RouteKey>(key: K): this {
    const before = this.get(key);
    let expired = false;
    this.edge.refresh = 204;
    return this.set(key, async (call) => {
      if (!expired) {
        expired = true;
        return { status: 401, body: { detail: 'Not authenticated' } };
      }
      return resolve(before, call);
    });
  }

  /** `key` gets 401 and the refresh is refused too: the session ends. */
  endSession(key: RouteKey = 'GET /users/me'): this {
    this.edge.refresh = 401;
    return this.fail(key, 401, 'Not authenticated');
  }

  /** The calls made to `key`, in order. */
  callsTo(key: RouteKey): Call[] {
    return this.calls.filter((c) => c.key === key);
  }

  /** The bodies the app sent to `key`, in order. */
  sent(key: RouteKey): unknown[] {
    return this.callsTo(key).map((c) => c.body);
  }

  /** Put the browser in child view for the test child (lib/ViewModeContext's storage). */
  async childView(page: Page, childId = CHILD_ID): Promise<void> {
    await page.addInitScript(
      ([userId, id]) =>
        localStorage.setItem('superpower.view', JSON.stringify({ userId, childId: id })),
      [USER_ID, childId],
    );
  }

  /** Show Home's passkey prompt (components/home/PasskeyPrompt.tsx), which `install` puts
   *  away so the other tests' Home is as before. Once: a dismissal then stays, across reloads. */
  async passkeyPrompt(page: Page): Promise<void> {
    await page.addInitScript((key) => {
      if (sessionStorage.getItem('e2e.passkeyPrompt')) return;
      sessionStorage.setItem('e2e.passkeyPrompt', 'shown');
      localStorage.removeItem(key);
    }, PASSKEY_PROMPT_KEY);
  }

  async install(page: Page): Promise<void> {
    // Home's passkey prompt is put away, unless the test asks for it (passkeyPrompt).
    await page.addInitScript((key) => {
      if (!sessionStorage.getItem('e2e.passkeyPrompt')) localStorage.setItem(key, 'done');
    }, PASSKEY_PROMPT_KEY);
    // Nothing leaves the machine: any other host is refused unless a test stubs it
    // (stubUploads; routes added later take precedence).
    await page.route(
      (url) => url.hostname !== '127.0.0.1',
      (route) => route.abort('blockedbyclient'),
    );
    // The avatar videos and images: a failed one ends its splash at once (StageSplash).
    await page.route('**/app-assets/**', (route) => route.abort());
    await page.route(
      (url) => url.pathname.startsWith('/auth/'),
      async (route) => {
        await answerEdge.call(this, route);
      },
    );
    await page.route('**/api/v1/**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = url.pathname.replace(/^\/api\/v1/, '');
      this.matchers ??= matchersOf(this.stubs);
      const found = match(this.matchers, request.method(), path);
      if (!found) {
        this.missing.push(`${request.method()} ${path}`);
        await route.fulfill({
          status: 501,
          json: { detail: `no stub for ${request.method()} ${path}` },
        });
        return;
      }
      const count = (this.counts.get(found.key) ?? 0) + 1;
      this.counts.set(found.key, count);
      const call: Call = {
        key: found.key,
        path,
        params: found.params,
        query: url.searchParams,
        body: bodyOf(request),
        count,
      };
      this.calls.push(call);
      const reply = await resolve(this.get(found.key), call);
      // No body, as the service's 204s and empty 202s (`body: null`) have none.
      if (reply.status === 204 || (reply.status === 202 && reply.body === null)) {
        await route.fulfill({ status: reply.status });
        return;
      }
      await route.fulfill({ status: reply.status ?? 200, json: reply.body ?? null });
    });
  }
}

/** The edge token handler, as lib/signIn.ts and api/client.ts use it (Api.edge). */
async function answerEdge(this: Api, route: Route): Promise<void> {
  const request = route.request();
  const url = new URL(request.url());
  const key = `${request.method()} ${url.pathname}`;
  if (key === 'POST /auth/refresh') {
    this.edge.refreshes += 1;
    const status = this.edge.refresh;
    if (status === 204) await route.fulfill({ status: 204 });
    else
      await route.fulfill({
        status,
        json: {
          detail: { code: status === 401 ? 'session_ended' : 'refresh_unavailable', msg: 'No' },
        },
      });
    return;
  }
  if (key === 'GET /auth/signin') {
    this.edge.signIns.push(url.searchParams.get('location') ?? '');
    const error = this.edge.signInError;
    if (!error) {
      this.use(this.edge.signInTo ?? 'everythingDone');
      this.edge.afterSignIn?.();
    }
    const back = error ? `/?auth_error=${encodeURIComponent(error)}` : '/';
    await route.fulfill({ status: 302, headers: { location: back } });
    return;
  }
  if (key === 'POST /auth/signout') {
    this.edge.signOuts += 1;
    this.use('signedOut');
    await route.fulfill({ status: 303, headers: { location: '/' } });
    return;
  }
  if (key === 'GET /auth/passkey') {
    // Managed login adds the passkey and returns to the web client's second callback URL.
    this.edge.passkeys += 1;
    await route.fulfill({ status: 302, headers: { location: '/AccountSettings' } });
    return;
  }
  this.missing.push(key);
  await route.fulfill({ status: 501, body: `no stub for ${key}` });
}

interface Fixtures {
  api: Api;
  /** Console errors and uncaught exceptions on the page (ALL-05). */
  consoleErrors: string[];
}

export const test = base.extend<Fixtures>({
  consoleErrors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on('pageerror', (err) => errors.push(`uncaught: ${err.message}`));
    page.on('console', (msg) => {
      // The aborted /app-assets/ media and blocked hosts (Api.install) log a failed load.
      if (msg.type() === 'error' && !/net::ERR_(FAILED|BLOCKED_BY_CLIENT)/.test(msg.text()))
        errors.push(msg.text());
    });
    await use(errors);
  },
  // Automatic: a test that never names `api` still gets the stubbed API, so nothing it
  // does reaches the dev server's proxy.
  api: [
    async ({ page }, use, testInfo) => {
      const coverage = !!process.env['COVERAGE'];
      if (coverage) await page.coverage.startJSCoverage({ resetOnNavigation: false });
      const api = new Api(scenarios.everythingDone());
      await api.install(page);
      await use(api);
      if (coverage) {
        const entries = await page.coverage.stopJSCoverage();
        const { addCoverageReport } = await import('monocart-reporter');
        await addCoverageReport(entries, testInfo);
      }
      expect(api.missing, 'requests with no stub (add them to the scenario or the test)').toEqual(
        [],
      );
    },
    { auto: true },
  ],
});

export { expect };
