// The stand-in API for the Maestro flows (docs/mobile-ui-test-plan.md, section 5). The app,
// built with ENVFILE=.env.e2e, sends every request here instead of to the services. Each
// request is answered from a scenario of the web suite's data (frontend/e2e/data/), matched
// the same way the Playwright fixture matches (frontend/e2e/data/match.ts), so the two apps are
// tested against the same answers. Nothing leaves the machine and nothing real is written.
//
// Run with scripts/maestro.sh, or by hand from the repository root:
//   node --experimental-transform-types --no-warnings \
//     --import ./frontend-app/e2e-stand-in/register.mjs frontend-app/e2e-stand-in/server.mts
//
// Control routes, only here, for the flows' runScript helpers (.maestro/scripts/stand-in.js):
//   POST /__e2e/reset   {scenario, with?}           a fresh scenario (and BEHAVIOURS), the call log emptied
//   POST /__e2e/fail    {route, status?, detail?, once?, times?}  a route answers an error
//                                                   (always, once, or `times` times)
//   POST /__e2e/slow    {route, ms}                 hold a route's reply
//   POST /__e2e/finish                              let a held generation finish (its next
//                                                   poll completes; personalityGenerates)
//   POST /__e2e/offline {on}                        drop every API and /auth request's connection, as
//                                                   no network would; a reset turns it off
//   GET  /__e2e/calls?route=…                       the requests answered, with their bodies
//   GET  /__e2e/missing                             requests no stub answered
//   GET  /__e2e/health                              200 once listening
//
// Sign-in: the test build has LOCAL_SIGNIN=1 (.env.e2e), so the app signs in with the dev-only
// password form (src/api/session.ts), which posts JSON to /auth/signin, /auth/refresh and
// /auth/signout, outside /api/v1, as the local stack's sign-in does
// (backend/tools/local_signin.py). Those three are answered here, not from a scenario, logged
// in /__e2e/calls like the rest, and /__e2e/fail and /__e2e/slow take them as routes too.

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import {
  scenarios,
  type ScenarioName,
} from '../../frontend/e2e/data/scenarios';
import {
  aChild,
  aJob,
  aKidActivity,
  aPersonality,
  aPersonalityNotStarted,
  aUserAccount,
  anOnboarding,
  anArea,
  anOnboardingNotStarted,
  TODAY,
  progressThrough,
  someObservations,
} from '../../frontend/e2e/data/builders';
import {
  match,
  matchersOf,
  resolve,
  type Call,
  type ErrorStatus,
  type Matcher,
  type Stub,
  type Stubs,
} from '../../frontend/e2e/data/match';
import type { RouteKey } from '../../frontend/e2e/data/routes';
import { GrowServer } from '../../frontend/e2e/data/grow';
import { KidServer } from '../../frontend/e2e/data/kid';
import { planFor, TransformServer } from '../../frontend/e2e/data/transform';
import { COUNTRIES } from '../src/lib/countries';
import { locationHint } from '../src/lib/locationHint';

const PORT = Number(process.env['STAND_IN_PORT'] ?? 5299);
const HOST = '127.0.0.1'; // the Android emulator's 10.0.2.2 is the host's loopback
/** The longest a route can be held (POST /__e2e/slow): flows use a few seconds. */
const MAX_SLOW_MS = 60_000;

/** A request's path or query as one log line: a newline in it can't start a fake entry. */
function oneLine(text: string): string {
  return text.replace(/\n|\r/g, '');
}
const DEFAULT_SCENARIO: ScenarioName = 'everythingDone';

// The app keeps its session as the token pair /auth/signin answers (src/api/session.ts), so
// the stand-in hands out a fixed pair and checks the Bearer header.
const ACCESS = 'e2e-access-token';
const REFRESH = 'e2e-refresh-token';
const EXPIRES_IN = 3600;

/** The local sign-in's routes (backend/tools/local_signin.py), answered by the stand-in. */
const AUTH_ROUTES = [
  'POST /auth/signin',
  'POST /auth/refresh',
  'POST /auth/signout',
] as const;
type AuthRoute = (typeof AUTH_ROUTES)[number];
const isAuthRoute = (key: string): key is AuthRoute =>
  (AUTH_ROUTES as readonly string[]).includes(key);

/** The locations with a user pool: every served country's, as the local stack makes them. */
const LOCATIONS: ReadonlySet<string> = new Set(
  COUNTRIES.map(c => locationHint(c.code)).filter(
    (l): l is string => l !== undefined,
  ),
);

/** The local sign-in's refusal body. */
const refusal = (code: string, msg: string) => ({ detail: { code, msg } });

/** An error /__e2e/fail set on an auth route, and how many answers it has left (0: always). */
interface AuthFailure {
  status: number;
  detail: unknown;
  times: number;
  failed: number;
}

/** What /__e2e/calls returns for a call: the query as an object, for JSON. */
interface LoggedCall extends Omit<Call, 'query' | 'key'> {
  key: RouteKey | AuthRoute;
  method: string;
  query: Record<string, string>;
}

class StandIn {
  private stubs: Stubs = {};
  private matchers: Matcher[] = [];
  private counts = new Map<string, number>();
  private authFailures = new Map<AuthRoute, AuthFailure>();
  private authSlow = new Map<AuthRoute, number>();
  calls: LoggedCall[] = [];
  missing: string[] = [];
  scenario: ScenarioName = DEFAULT_SCENARIO;
  /** A behaviour's generation keeps running while this is true (POST /__e2e/finish ends it):
   *  a count of polls would race a slow device, which can reach the page after the job ended. */
  held = false;

  constructor() {
    this.reset(DEFAULT_SCENARIO);
  }

  reset(name: ScenarioName, extras: BehaviourName[] = []): void {
    this.scenario = name;
    // Every scenario can be signed into (answerAuth): the app starts with no session
    // (start.yaml clears its data), and a signed-in scenario is reached through Login like a
    // real launch.
    this.stubs = scenarios[name]();
    this.authFailures.clear();
    this.authSlow.clear();
    this.matchers = matchersOf(this.stubs);
    this.held = false;
    for (const extra of extras) BEHAVIOURS[extra](this);
    this.counts.clear();
    this.calls = [];
    this.missing = [];
  }

  set<K extends RouteKey>(key: K, stub: Stub<K>): void {
    (this.stubs as Record<string, unknown>)[key] = stub;
    this.matchers = matchersOf(this.stubs);
  }

  get<K extends RouteKey>(key: K): Stub<K> | undefined {
    if (!Object.hasOwn(this.stubs, key)) return undefined;
    return (this.stubs as Record<string, Stub<K> | undefined>)[key];
  }

  /** `route` answers `status`, always or the first `times` times (then as before, for Try
   *  again: the app's queries retry once on their own, so a page's error needs two). */
  fail(
    route: RouteKey | AuthRoute,
    status: ErrorStatus,
    detail: unknown,
    times: number,
  ): void {
    if (isAuthRoute(route)) {
      this.authFailures.set(route, { status, detail, times, failed: 0 });
      return;
    }
    const before = this.get(route);
    let failed = 0;
    this.set(route, async (call: Call) => {
      if (times <= 0 || failed < times) {
        failed += 1;
        return { status, body: { detail } };
      }
      return resolve(before, call);
    });
  }

  /** Hold `route`'s reply for `ms`, to see its loading state. */
  slow(route: RouteKey | AuthRoute, ms: number): void {
    if (isAuthRoute(route)) {
      this.authSlow.set(route, ms);
      return;
    }
    const before = this.get(route);
    this.set(route, async (call: Call) => {
      await new Promise(r => setTimeout(r, ms));
      return resolve(before, call);
    });
  }

  /** The route named `name` (POST /__e2e/fail or /slow), as the stand-in's own key: an auth
   *  route or one the scenario stubs, else undefined. The key returned is taken from those
   *  lists, not from the request, so an inherited name (`__proto__`, `toString`) is refused
   *  and the request's text never becomes a property name. */
  routeNamed(name: string): RouteKey | AuthRoute | undefined {
    return (
      AUTH_ROUTES.find(r => r === name) ??
      (Object.keys(this.stubs) as RouteKey[]).find(k => k === name)
    );
  }

  /** /auth/signin, /auth/refresh and /auth/signout, as the local sign-in answers JSON: any
   *  email and password sign in to a location with a pool; a refresh needs the refresh token
   *  and a location; sign-out always succeeds. */
  async answerAuth(
    req: IncomingMessage,
    url: URL,
    raw: string,
  ): Promise<[number, unknown]> {
    const method = req.method ?? 'GET';
    const key = `${method} ${url.pathname}`;
    if (!isAuthRoute(key)) {
      this.missing.push(key);
      return [404, { detail: 'Not Found' }];
    }
    const body = json(raw);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    // The log keeps the body, but never a password, as the local sign-in logs none.
    const logged = { ...body };
    if ('password' in logged) logged['password'] = '***';
    this.calls.push({
      key,
      path: url.pathname,
      params: {},
      query: {},
      body: logged,
      count,
      method,
    });
    const ms = this.authSlow.get(key);
    if (ms !== undefined) await new Promise(r => setTimeout(r, ms));
    const failure = this.authFailures.get(key);
    if (failure && (failure.times <= 0 || failure.failed < failure.times)) {
      failure.failed += 1;
      return [failure.status, { detail: failure.detail }];
    }
    const location =
      typeof body['location'] === 'string' ? body['location'] : '';
    switch (key) {
      case 'POST /auth/signin': {
        const { email, password } = body;
        if (
          typeof email !== 'string' ||
          !email ||
          typeof password !== 'string' ||
          !password
        )
          return [422, refusal('invalid_body', 'Give an email and a password')];
        if (!LOCATIONS.has(location))
          return [
            422,
            refusal('unknown_location', 'No user pool for that location'),
          ];
        return [
          200,
          {
            access_token: ACCESS,
            refresh_token: REFRESH,
            expires_in: EXPIRES_IN,
            location,
          },
        ];
      }
      case 'POST /auth/refresh':
        if (body['refresh_token'] !== REFRESH || !location)
          return [
            401,
            refusal('not_signed_in', 'No refresh token or location'),
          ];
        if (!LOCATIONS.has(location))
          return [
            422,
            refusal('unknown_location', 'No user pool for that location'),
          ];
        return [200, { access_token: ACCESS, expires_in: EXPIRES_IN }];
      case 'POST /auth/signout':
        return [204, null];
    }
  }

  async answer(
    req: IncomingMessage,
    url: URL,
    raw: string,
  ): Promise<[number, unknown]> {
    const method = req.method ?? 'GET';
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const found = match(this.matchers, method, path);
    if (!found) {
      this.missing.push(`${method} ${path}`);
      return [501, { detail: `no stub for ${method} ${path}` }];
    }
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    // No session, or the wrong token: 401, as the services answer.
    if (bearer !== ACCESS) return [401, { detail: 'Not authenticated' }];
    const count = (this.counts.get(found.key) ?? 0) + 1;
    this.counts.set(found.key, count);
    const call: Call = {
      key: found.key,
      path,
      params: found.params,
      query: url.searchParams,
      body: bodyOf(raw, req.headers['content-type']),
      count,
    };
    this.calls.push({
      ...call,
      method,
      query: Object.fromEntries(url.searchParams),
    });
    const reply = await resolve(this.get(found.key), call);
    return [reply.status ?? 200, reply.body ?? null];
  }
}

function bodyOf(raw: string, type: string | undefined): unknown {
  if (raw === '') return null;
  if ((type ?? '').includes('application/json')) {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return raw; // FormData (speech upload) or text
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (status === 204) {
    res.writeHead(204).end();
    return;
  }
  res
    .writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(body ?? null));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

function json(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw || '{}') as unknown;
    return v !== null && typeof v === 'object'
      ? (v as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * Behaviour a flow adds to its scenario (`POST /__e2e/reset {scenario, with: [...]}`), for a
 * journey whose later answers depend on what the app wrote, as the web specs do with
 * `api.set(...)` handlers.
 */
const BEHAVIOURS = {
  /** ONB-04: once the chat's answers are saved, the child is past the chat and discover has
   * the personality ready (it generates on its own after the save). */
  chatSaves: (s: StandIn): void => {
    let saved = false;
    const save = s.get('PUT /children/{id}/onboarding');
    s.set('PUT /children/{id}/onboarding', async (call: Call) => {
      saved = true;
      return resolve(save, call);
    });
    s.set('GET /children/{id}', () => ({
      body: aChild({
        progress: progressThrough(saved ? 'conversation' : 'profile'),
      }),
    }));
    s.set('GET /children/{id}/personality', () => ({
      body: saved ? aPersonality() : aPersonalityNotStarted(),
    }));
  },
  /** ONB-01: a child added in this flow (`c-new`) has no answers yet, as the onboarding
   * service answers for a new child, so the chat starts at its first question. */
  newChildStartsChat: (s: StandIn): void => {
    s.set('GET /children/{id}/onboarding', ({ params }) => ({
      body:
        params['id'] === 'c-new' ? anOnboardingNotStarted() : anOnboarding(),
    }));
  },
  /** ACC-08, ACC-12: once consent for the children's data or the AI permission is withdrawn,
   *  the account is no longer onboarded, as the users service records it, so the app shows
   *  the first-run step. */
  consentWithdraws: (s: StandIn): void => {
    let withdrawn = false;
    for (const route of [
      'DELETE /users/me/consents/child_data',
      'DELETE /users/me/consents/ai_processing',
    ] as const) {
      const withdraw = s.get(route);
      s.set(route, async (call: Call) => {
        withdrawn = true;
        return resolve(withdraw, call);
      });
    }
    const me = s.get('GET /users/me');
    s.set('GET /users/me', async (call: Call) =>
      withdrawn
        ? { body: aUserAccount({ onboarded: false, consents: [] }) }
        : resolve(me, call),
    );
  },
  /** ACC-05: a deleted child is gone from the list the app fetches next. */
  childDeletes: (s: StandIn): void => {
    const deleted = new Set<string>();
    const remove = s.get('DELETE /children/{id}');
    s.set('DELETE /children/{id}', async (call: Call) => {
      deleted.add(String(call.params['id']));
      return resolve(remove, call);
    });
    const list = s.get('GET /children');
    s.set('GET /children', async (call: Call) => {
      const reply = await resolve(list, call);
      return Array.isArray(reply.body)
        ? {
            ...reply,
            body: reply.body.filter(child => !deleted.has(child.id)),
          }
        : reply;
    });
  },
  /** GRW-02: Life Ambition done and Self Care in progress, as the web's grow.spec.ts sets
   * them: a save keeps the answers, and the recommendations generate (data/grow.ts). */
  growReflects: (s: StandIn): void => {
    const server = new GrowServer(
      [
        anArea(),
        anArea({
          area_id: 'self_care',
          area_name: 'Self Care',
          status: 'in_progress',
          completed_at: null,
        }),
      ],
      {
        recommendations: [
          {
            title: 'A bedtime routine',
            detail: 'Same three steps every night.',
            source: 'both',
          },
        ],
        // everythingDone's child played the Self Care world at 10:00 that day.
        latestRunAt: `${TODAY}T10:00:00Z`,
      },
    );
    setAll(s, server.stubs());
  },
  /** TRN-02 / TRN-03: Life Pathway's plan document with no ask or plan yet; saves merged, the
   * plan generated as a job (data/transform.ts). */
  transformStarts: (s: StandIn): void => {
    setAll(s, new TransformServer().stubs());
  },
  /** TRN-04 / TRN-05: the same with the ask answered and its plan made. */
  transformWithPlan: (s: StandIn): void => {
    const ask = 'She loves drawing';
    setAll(
      s,
      new TransformServer({ ask, plan: planFor(ask) as never }).stubs(),
    );
  },
  /** DIS-02: Discover not done yet (the personality ready): `viewed` makes it done, and Grow
   *  open, as the children service records it. */
  discoverFirstVisit: (s: StandIn): void => {
    let viewed = false;
    const child = s.get('GET /children/{id}');
    s.set('GET /children/{id}', async (call: Call) => {
      const reply = await resolve(child, call);
      const body = reply.body as ReturnType<typeof aChild>;
      return viewed
        ? reply
        : {
            ...reply,
            body: {
              ...body,
              progress: { ...body.progress, discover: false, grow: false },
            },
          };
    });
    const record = s.get('POST /children/{id}/personality/viewed');
    s.set('POST /children/{id}/personality/viewed', async (call: Call) => {
      viewed = true;
      return resolve(record, call);
    });
  },
  /** DIS-01: the personality generates (job-1), held until the flow calls POST /__e2e/finish;
   *  the next poll completes it. */
  personalityGenerates: (s: StandIn): void => {
    s.held = true;
    let ready = false;
    s.set('GET /children/{id}/personality', () => ({
      body: ready
        ? aPersonality()
        : aPersonality({
            status: 'generating',
            view_model: null,
            job_id: 'job-1',
          }),
    }));
    s.set('GET /children/{id}/personality/generation/{job_id}', () => {
      if (!s.held) ready = true;
      return { body: aJob('personality', ready ? 'completed' : 'processing') };
    });
  },
  /** DIS-01: the personality failed; Try again starts a generation, which finishes it. */
  personalityFailed: (s: StandIn): void => {
    let started = false;
    s.set('GET /children/{id}/personality', () => ({
      body: started
        ? aPersonality()
        : aPersonality({ status: 'failed', view_model: null }),
    }));
    s.set('POST /children/{id}/personality/generation', () => {
      started = true;
      return { status: 202, body: { job_id: 'job-2', status: 'pending' } };
    });
    s.set(
      'GET /children/{id}/personality/generation/{job_id}',
      ({ params }) => ({
        body: aJob('personality', 'completed', params['job_id']),
      }),
    );
  },
  /** REL-01: none yet; the page starts a generation, two polls, then they show. */
  observationsGenerate: (s: StandIn): void => {
    let done = false;
    s.set('GET /children/{id}/observations', () => ({
      body: done
        ? someObservations()
        : someObservations({ status: 'not_started', items: [] }),
    }));
    s.set(
      'GET /children/{id}/observations/generation/{job_id}',
      ({ count }) => {
        if (count >= 2) done = true;
        return {
          body: aJob('observations', count >= 2 ? 'completed' : 'processing'),
        };
      },
    );
  },
  /** REL-01: the first generation (job-1) fails; Try again's (job-2) completes. */
  observationsFailOnce: (s: StandIn): void => {
    let tries = 0;
    s.set('GET /children/{id}/observations', () => ({
      body:
        tries >= 2
          ? someObservations()
          : someObservations({ status: 'not_started', items: [] }),
    }));
    s.set('POST /children/{id}/observations/generation', () => {
      tries += 1;
      return {
        status: 202,
        body: { job_id: `job-${tries}`, status: 'pending' },
      };
    });
    s.set(
      'GET /children/{id}/observations/generation/{job_id}',
      ({ params }) => ({
        body: aJob(
          'observations',
          params['job_id'] === 'job-1' ? 'failed' : 'completed',
          params['job_id'],
        ),
      }),
    );
  },
  /** REL-01: the first status check is busy (429); the app waits longer and checks again,
   *  which completes it, rather than failing. */
  observationsBusyCheck: (s: StandIn): void => {
    let done = false;
    s.set('GET /children/{id}/observations', () => ({
      body: done
        ? someObservations()
        : someObservations({ status: 'not_started', items: [] }),
    }));
    s.set(
      'GET /children/{id}/observations/generation/{job_id}',
      ({ count }) => {
        if (count === 1)
          return { status: 429, body: { detail: { code: 'rate_limited' } } };
        done = true;
        return { body: aJob('observations', 'completed') };
      },
    );
  },
  /** REL-01: the generation never finishes, so the app gives up at its deadline (20 s in the
   *  test build, .env.e2e's POLL_TIMEOUT_MS) and offers Try again. */
  observationsNeverFinish: (s: StandIn): void => {
    s.set('GET /children/{id}/observations', () => ({
      body: someObservations({ status: 'not_started', items: [] }),
    }));
    s.set('GET /children/{id}/observations/generation/{job_id}', () => ({
      body: aJob('observations', 'processing'),
    }));
  },
  /** GRW-03: only Life Ambition has questions; opening another area generates its own. */
  growGenerates: (s: StandIn): void => {
    setAll(s, new GrowServer([anArea()]).stubs());
  },
  /** GRW-03: the same, the first generation failing (Try again's completes). */
  growGenerationFailsOnce: (s: StandIn): void => {
    const outcome = (_kind: string, poll: number, attempt: number) =>
      attempt === 1 ? 'failed' : poll >= 2 ? 'completed' : 'processing';
    setAll(s, new GrowServer([anArea()], { outcome }).stubs());
  },
  /** KID-02: Discover in child view with no power opened yet (data/kid.ts keeps the state). */
  kidPowersFresh: (s: StandIn): void => {
    setAll(s, new KidServer(aKidActivity()).stubs());
  },
  /** KID-02: six powers opened (six stars); the seventh earns the badge and opens Grow. The
   * one left is Order (2), not Energy (6): on CI the Android emulator died at the tap that
   * opens the Energy game in four runs in a row (50459148888 to 50575566509), while Order's
   * opens fine (KID-02-power-flips-once). */
  kidPowersSixOpened: (s: StandIn): void => {
    setAll(
      s,
      new KidServer(
        aKidActivity({ stars: 6, flipped_powers: [0, 1, 3, 4, 5, 6] }),
      ).stubs(),
    );
  },
} satisfies Record<string, (s: StandIn) => void>;

function setAll(s: StandIn, stubs: Stubs): void {
  for (const [key, stub] of Object.entries(stubs))
    s.set(key as RouteKey, stub as Stub<RouteKey>);
}
type BehaviourName = keyof typeof BEHAVIOURS;

const standIn = new StandIn();
/** POST /__e2e/offline: API requests get no answer, their connection dropped. */
let offline = false;

async function control(
  req: IncomingMessage,
  url: URL,
  raw: string,
): Promise<[number, unknown]> {
  const route = `${req.method} ${url.pathname.slice('/__e2e'.length)}`;
  const body = json(raw);
  switch (route) {
    case 'GET /health':
      return [200, { status: 'ok', scenario: standIn.scenario }];
    case 'POST /reset': {
      const name = String(body['scenario'] ?? DEFAULT_SCENARIO);
      if (!(name in scenarios)) {
        return [
          400,
          {
            detail: `unknown scenario ${name}: ${Object.keys(scenarios).join(
              ', ',
            )}`,
          },
        ];
      }
      const extras = Array.isArray(body['with'])
        ? body['with'].map(String)
        : [];
      const unknown = extras.filter(e => !(e in BEHAVIOURS));
      if (unknown.length > 0) {
        return [
          400,
          {
            detail: `unknown behaviour ${unknown.join(', ')}: ${Object.keys(
              BEHAVIOURS,
            ).join(', ')}`,
          },
        ];
      }
      standIn.reset(name as ScenarioName, extras as BehaviourName[]);
      offline = false;
      return [200, { scenario: name, with: extras }];
    }
    case 'POST /fail':
    case 'POST /slow': {
      const asked = String(body['route'] ?? '');
      const key = standIn.routeNamed(asked);
      if (key === undefined)
        return [400, { detail: `the scenario has no route ${asked}` }];
      if (route === 'POST /fail') {
        standIn.fail(
          key,
          Number(body['status'] ?? 500) as ErrorStatus,
          body['detail'] ?? 'Something went wrong',
          body['once'] === true ? 1 : Number(body['times'] ?? 0),
        );
      } else {
        const ms = Number(body['ms'] ?? 2000);
        if (!(ms >= 0 && ms <= MAX_SLOW_MS))
          return [400, { detail: `ms must be 0 to ${MAX_SLOW_MS}` }];
        standIn.slow(key, ms);
      }
      return [200, { route: key }];
    }
    case 'POST /finish':
      standIn.held = false;
      return [200, { held: false }];
    case 'POST /offline':
      offline = body['on'] !== false;
      return [200, { offline }];
    case 'GET /calls': {
      const only = url.searchParams.get('route');
      return [
        200,
        only ? standIn.calls.filter(c => c.key === only) : standIn.calls,
      ];
    }
    case 'GET /missing':
      return [200, standIn.missing];
    default:
      return [404, { detail: `no control route ${route}` }];
  }
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`);
    const raw = await readBody(req);
    let status: number;
    let body: unknown;
    if (url.pathname.startsWith('/__e2e/')) {
      [status, body] = await control(req, url, raw);
    } else if (
      offline &&
      (url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/auth/'))
    ) {
      console.log(`dropped (offline) ${req.method} ${oneLine(url.pathname)}`);
      req.socket.destroy();
      return;
    } else if (url.pathname.startsWith('/api/v1/')) {
      [status, body] = await standIn.answer(req, url, raw);
    } else if (url.pathname.startsWith('/auth/')) {
      [status, body] = await standIn.answerAuth(req, url, raw);
    } else {
      // /app-assets/** among them: a failed asset ends its stage splash at once (StageSplash).
      [status, body] = [404, { detail: 'not found' }];
    }
    if (process.env['STAND_IN_QUIET'] !== '1') {
      console.log(
        `${status} ${req.method} ${oneLine(url.pathname)}${oneLine(
          url.search,
        )}`,
      );
    }
    send(res, status, body);
  })().catch((err: unknown) => {
    console.error(err);
    if (!res.headersSent) send(res, 500, { detail: 'stand-in error' });
  });
});

server.listen(PORT, HOST, () => {
  console.log(
    `stand-in API on http://${HOST}:${PORT} (scenario ${standIn.scenario})`,
  );
});
