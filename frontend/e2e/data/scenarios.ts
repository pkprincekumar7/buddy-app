// Named starting points (docs/web-ui-test-plan.md, section 5.3): each a full stub table, so a
// test says where it starts in one line (`api.use('childMidway')`) and changes only what its
// behaviour needs. Every route a page may call has an answer, writes included, so a request
// no scenario expects (a new endpoint) is what fails a test, not an incidental call.

import type { Reply, Stubs } from '../fixtures';
import { KidServer } from './kid';
import type { RequestOf } from './routes';
import {
  CONSENT_VERSIONS,
  CHILD_ID,
  aChild,
  aChildPresign,
  aDoneKidActivity,
  aJob,
  aKidActivity,
  aPersonality,
  aPersonalityNotStarted,
  aPhotoPresign,
  aProfile,
  aProgressOut,
  aStarted,
  aTranscript,
  aTransform,
  aUserAccount,
  aNewUserAccount,
  aWorldRun,
  anApkLink,
  anArea,
  anExport,
  anOnboarding,
  anOnboardingNotStarted,
  progressAll,
  progressThrough,
  someAreas,
  someKidQuests,
  someObservations,
  someObservationsNotStarted,
  somePowers,
  somePreferences,
  someWorlds,
} from './builders';

type Child = ReturnType<typeof aChild>;

type IntroKey =
  'circles' | 'grow' | 'transform' | 'kids_grow' | 'kids_transform' | 'discover' | 'kids_discover';

/** `GET /children/{id}/intros` and its POST, with a set of played intros per child. */
function introStubs(): Stubs {
  const played = new Map<string, Set<IntroKey>>();
  const of = (id: string | undefined) => {
    const key = id ?? '';
    if (!played.has(key)) played.set(key, new Set());
    return played.get(key)!;
  };
  const order: IntroKey[] = [
    'circles',
    'grow',
    'transform',
    'kids_grow',
    'kids_transform',
    'discover',
    'kids_discover',
  ];
  const seen = (id: string | undefined) => order.filter((k) => of(id).has(k));
  return {
    'GET /children/{id}/intros': ({ params }) => ({ body: { seen: seen(params['id']) } }),
    'POST /children/{id}/intros/{key}': ({ params }) => {
      of(params['id']).add(params['key'] as IntroKey);
      return { body: { seen: seen(params['id']) } };
    },
  };
}

type OnboardingIn = RequestOf<'PUT /users/me/onboarding'>;

/** `PUT /users/me/onboarding`'s checks, as the users service makes them (its main.py), for the
 *  stub accounts' location `in`: the country must sign in there, each consent be sent once,
 *  and at the current version. `null` when the step is accepted. */
function onboardingRefusal(sent: OnboardingIn): Reply<'PUT /users/me/onboarding'> | null {
  const refuse = (status: 409 | 422, code: string) => ({ status, body: { detail: { code } } });
  // India is the only country shared/routing.json signs in to `in`.
  if (sent.country_code !== 'IN') return refuse(422, 'country_not_in_location');
  const versions = Object.fromEntries(sent.consents.map((c) => [c.type, c.version]));
  const types = Object.keys(CONSENT_VERSIONS);
  if (
    Object.keys(versions).length !== sent.consents.length ||
    types.length !== sent.consents.length ||
    !types.every((t) => t in versions)
  ) {
    return refuse(422, 'consents_required');
  }
  const current: Record<string, string> = CONSENT_VERSIONS;
  if (types.some((t) => versions[t] !== current[t])) return refuse(409, 'consent_outdated');
  return null;
}

/** The account the step makes: onboarded, with the country and profile sent. */
function onboardedAccount(sent: OnboardingIn): ReturnType<typeof aUserAccount> {
  return aUserAccount({
    country_code: sent.country_code,
    profile: aProfile({
      first_name: sent.first_name,
      middle_name: sent.middle_name ?? null,
      last_name: sent.last_name ?? null,
      address_line_one: sent.address_line_one ?? null,
      address_line_two: sent.address_line_two ?? null,
      address_line_three: sent.address_line_three ?? null,
    }),
  });
}

/** A made-up authenticator app secret (base32), as `POST /users/me/mfa/totp` answers. */
export const TOTP_SECRET = 'JBSWY3DPEHPK3PXP';

/** A signed-in parent whose children are `children` (the first is the one under test). */
function parent(children: Child[], kid = aKidActivity()): Stubs {
  const first = children[0];
  const byId = (id: string | undefined): Child | undefined => children.find((c) => c.id === id);
  // The email code and the authenticator app at sign-in, as Cognito keeps them (the users
  // service reads them back). The app turns on only with a code after a setup was started.
  let emailMfa = false;
  let totp = false;
  let totpStarted = false;
  return {
    // users: the account (sign-in itself is the edge's, e2e/fixtures.ts, or the mobile
    // stand-in's own /auth/* handlers)
    'GET /users/me': { body: aUserAccount() },
    'PUT /users/me/onboarding': ({ body }) => {
      const sent = body as RequestOf<'PUT /users/me/onboarding'>;
      return onboardingRefusal(sent) ?? { body: onboardedAccount(sent) };
    },
    // The service's 202s have no body (an empty Response).
    'POST /users/me/email': { status: 202, body: null },
    'POST /users/me/email/verify': ({ body }) => ({
      body: { email: `new-${(body as { code: string }).code}@example.test` },
    }),
    'POST /users/me/signout-everywhere': { status: 204, body: null },
    'GET /users/me/mfa': () => ({ body: { email: emailMfa, totp } }),
    'PUT /users/me/mfa': ({ body }) => {
      emailMfa = (body as RequestOf<'PUT /users/me/mfa'>).email;
      return { body: { email: emailMfa, totp } };
    },
    'POST /users/me/mfa/totp': () => {
      if (totp) {
        return {
          status: 409,
          body: { detail: { code: 'totp_already_on', msg: 'Remove the authenticator app first' } },
        };
      }
      totpStarted = true;
      return {
        body: {
          secret: TOTP_SECRET,
          uri: `otpauth://totp/Superpower%3Aparent%40example.test?secret=${TOTP_SECRET}&issuer=Superpower`,
        },
      };
    },
    'POST /users/me/mfa/totp/verify': () => {
      if (!totpStarted) {
        return {
          status: 409,
          body: { detail: { code: 'totp_not_started', msg: 'Start adding the app again' } },
        };
      }
      totp = true;
      totpStarted = false;
      return { body: { email: emailMfa, totp } };
    },
    'DELETE /users/me/mfa/totp': () => {
      totp = false;
      return { body: { email: emailMfa, totp } };
    },
    'GET /users/me/export': { body: anExport() },
    'DELETE /users/me': { status: 202, body: null },
    'DELETE /users/me/consents/child_data': { status: 202, body: null },
    'DELETE /users/me/consents/ai_processing': { status: 202, body: null },
    'GET /users/{user_id}/profile': { body: aProfile() },
    'PATCH /users/{user_id}/profile': ({ body }) => ({
      body: aProfile(body as Partial<ReturnType<typeof aProfile>>),
    }),
    'GET /users/{user_id}/preferences': { body: somePreferences() },
    'PATCH /users/{user_id}/preferences': ({ body }) => ({
      body: somePreferences(body as Partial<ReturnType<typeof somePreferences>>),
    }),
    // children
    'GET /children': { body: children },
    // A report of AI content (C-22): kept by the service, nothing comes back but its id.
    'POST /children/{id}/ai-reports': { status: 201, body: { id: 'r-1' } },
    // Kept, as the children service does: the chat then loads it (without it, a 404 sends
    // the page Home, which a fast test could miss and a slowed one, SLOWMO, sees).
    'POST /children': ({ body }) => {
      const child = aChild({
        ...(body as Partial<Child>),
        id: 'c-new',
        progress: progressThrough('profile'),
      });
      children.push(child);
      return { status: 201, body: child };
    },
    'GET /children/{id}': ({ params }) => {
      const child = byId(params['id']);
      return child
        ? { body: child }
        : { status: 404, body: { detail: { code: 'child_not_found', msg: 'Child not found' } } };
    },
    'PATCH /children/{id}': ({ params, body }) => ({
      body: { ...(byId(params['id']) ?? aChild()), ...(body as Partial<Child>) },
    }),
    'DELETE /children/{id}': { status: 204, body: null },
    'POST /children/{id}/avatar/presign': { body: aChildPresign() },
    'POST /children/{id}/connect/visit': { body: aProgressOut(first?.progress ?? progressAll) },
    // Which intros have played, per child, kept as the children service does: read before
    // an intro plays, and added to once it ends (lib/intros.ts).
    ...introStubs(),
    // Child view's activity, changed by each event as the children service does.
    ...new KidServer(kid).stubs(),
    // onboarding
    'GET /children/{id}/onboarding': { body: anOnboarding() },
    'PUT /children/{id}/onboarding': ({ body }) => ({
      body: anOnboarding({
        answers: (body as { answers?: Record<string, string> })?.answers ?? {},
      }),
    }),
    // discover
    'GET /children/{id}/personality': { body: aPersonality() },
    'POST /children/{id}/personality/generation': { status: 202, body: aStarted() },
    'GET /children/{id}/personality/generation/{job_id}': {
      body: aJob('personality', 'completed'),
    },
    'GET /children/{id}/personality/powers': { body: somePowers() },
    'POST /children/{id}/personality/viewed': { body: aPersonality() },
    // grow
    'GET /children/{id}/growth-areas': { body: someAreas() },
    'PUT /children/{id}/growth-areas/{area_id}': ({ params, body }) => ({
      body: anArea({ ...(body as object), area_id: params['area_id'] ?? 'life_ambition' }),
    }),
    'POST /children/{id}/growth-areas/{area_id}/generation': { status: 202, body: aStarted() },
    'GET /children/{id}/growth-areas/{area_id}/generation/{job_id}': {
      body: aJob('parent_questions', 'completed'),
    },
    'GET /children/{id}/growth-areas/worlds': { body: someWorlds() },
    'POST /children/{id}/growth-areas/worlds/{world}/runs': ({ params, body }) => {
      const scores = (body as { scores?: number[] } | null)?.scores ?? [80, 80, 80];
      const total = Math.round(scores.reduce((a, b) => a + b, 0) / Math.max(scores.length, 1));
      return { body: someWorlds({ [params['world'] ?? '0']: [{ ...aWorldRun(total), scores }] }) };
    },
    // transform
    'GET /children/{id}/transform': { body: aTransform() },
    'PATCH /children/{id}/transform': ({ body, count }) => ({
      body: aTransform({ ...(body as object), version: count + 1 }),
    }),
    'POST /children/{id}/transform/generation': { status: 202, body: aStarted() },
    'GET /children/{id}/transform/generation/{job_id}': { body: aJob('plan', 'completed') },
    'POST /children/{id}/transform/photos/presign': { body: aPhotoPresign() },
    'GET /children/{id}/transform/quests': { body: someKidQuests() },
    'PUT /children/{id}/transform/quests/current': ({ body }) => ({
      body: someKidQuests({ current: (body as { interest: 'drawing' }).interest }),
    }),
    'POST /children/{id}/transform/quests/log': { body: someKidQuests() },
    // release
    'GET /children/{id}/observations': { body: someObservations() },
    'PATCH /children/{id}/observations': { body: someObservations() },
    'POST /children/{id}/observations/generation': { status: 202, body: aStarted() },
    'GET /children/{id}/observations/generation/{job_id}': {
      body: aJob('observations', 'completed'),
    },
    // shared
    'POST /speech/transcriptions': { body: aTranscript() },
    'GET /downloads/apk': { body: anApkLink() },
  };
}

export const scenarios = {
  /** Signed in, no children yet: Home's empty state, Add Child. */
  newParent: (): Stubs => parent([]),

  /** One child, profile saved, the chat not finished. */
  childInSetup: (): Stubs => ({
    ...parent([aChild({ progress: progressThrough('profile') })]),
    'GET /children/{id}/onboarding': { body: anOnboardingNotStarted() },
    'GET /children/{id}/personality': { body: aPersonalityNotStarted() },
    'GET /children/{id}/observations': { body: someObservationsNotStarted() },
  }),

  /** The chat done, the personality ready; Grow and the circles after it locked. */
  childDiscovered: (): Stubs => ({
    ...parent([aChild({ progress: progressThrough('discover') })]),
    'GET /children/{id}/observations': { body: someObservationsNotStarted() },
  }),

  /** Discover and Grow done, Transform open with no plan yet. */
  childMidway: (): Stubs => ({
    ...parent(
      [aChild({ progress: progressThrough('grow') })],
      aKidActivity({
        stars: 7,
        circles_done: {
          discover: true,
          grow: false,
          transform: false,
          release: false,
          connect: false,
        },
        flipped_powers: [0, 1, 2, 3, 4, 5, 6],
        discover_badge: true,
      }),
    ),
    'GET /children/{id}/growth-areas': { body: someAreas([anArea()]) },
    'GET /children/{id}/observations': { body: someObservationsNotStarted() },
  }),

  /** Everything through Transform: a 90-day plan and a tracker. */
  childWithPlan: (): Stubs => ({
    ...parent([aChild({ progress: progressThrough('transform') })]),
    'GET /children/{id}/growth-areas': { body: someAreas([anArea()]) },
    'GET /children/{id}/transform': {
      body: aTransform({ ask: 'Help her finish what she starts', event_name: 'School fair' }),
    },
  }),

  /** All circles done, wins shown, moods and quests logged (the default). */
  everythingDone: (): Stubs => ({
    ...parent([aChild()], aDoneKidActivity()),
    'GET /children/{id}/growth-areas': { body: someAreas([anArea()]) },
    'GET /children/{id}/growth-areas/worlds': {
      body: someWorlds({ '0': [aWorldRun(90)], '1': [aWorldRun(60)] }),
    },
    'GET /children/{id}/transform/quests': {
      body: someKidQuests({ logs: { 'drawing:0': 1 }, last_logged: { 'drawing:0': '2026-11-14' } }),
    },
  }),

  /** Two children: Asha with everything done, Ben still in setup (the chat not finished). */
  twoChildren: (): Stubs =>
    parent([aChild(), aChild({ id: 'c-ben', name: 'Ben', progress: progressThrough('profile') })]),

  /** The 10-child limit. */
  tenChildren: (): Stubs =>
    parent(
      Array.from({ length: 10 }, (_, i) =>
        aChild({ id: i === 0 ? CHILD_ID : `c-${i}`, name: `Child ${i + 1}` }),
      ),
    ),

  /** Signed in for the first time: only the first-run step (docs/cognito-auth-plan.md 4.8),
   *  until it's sent; then the account is onboarded, as the users service records it. */
  firstRun: (): Stubs => {
    let current = aNewUserAccount();
    return {
      ...parent([]),
      'GET /users/me': () => ({ body: current }),
      'PUT /users/me/onboarding': ({ body }) => {
        const sent = body as RequestOf<'PUT /users/me/onboarding'>;
        const refused = onboardingRefusal(sent);
        if (refused) return refused;
        current = onboardedAccount(sent);
        return { body: current };
      },
      // Refused before the step, as require_self refuses it (403 onboarding_required).
      'GET /users/{user_id}/preferences': () =>
        current.onboarded
          ? { body: somePreferences() }
          : {
              status: 403,
              body: {
                detail: {
                  code: 'onboarding_required',
                  msg: 'Finish setting up your account first.',
                },
              },
            },
    };
  },

  /** Signed out: /users/me 401s, and so does the edge's refresh (e2e/fixtures.ts). */
  signedOut: (): Stubs => ({
    'GET /users/me': { status: 401, body: { detail: 'Not authenticated' } },
  }),
} satisfies Record<string, () => Stubs>;

export type ScenarioName = keyof typeof scenarios;
