# Mobile UI test suite — plan

A plan for automated tests that run the mobile app (`frontend-app/`) on the iOS Simulator and
an Android emulator and drive its UI flows end to end with [Maestro](https://maestro.dev), the
way the web app's Playwright suite does in a browser ([web-ui-test-plan.md](web-ui-test-plan.md)).
Phases 0 to 5 are built: the stand-in, the test build, the 15-flow smoke set, 13 navigation and child view flows, 16 write flows, 7 state flows, 11 auth and admin flows and 11 generation and Discover flows (73 in all) passed on both platforms. Amazon Cognito's phase 2d (`docs/cognito-auth-plan.md`) then reworked the sign-in flows: Register and Admin are gone, the test build signs in with the dev-only password form, and the auth and account flows were rewritten (72 flows now; section 5 and `FLOWS.md`). Phase 6 added CI: `maestro.yml` runs the flows on both platforms; `check.yml` calls it for the smoke sets and it runs every flow by hand or weekly, each behind a repository variable (section 12.3); `./check.sh maestro-android` / `maestro-ios` run them locally.

**Status** (kept current as phases land; the per-row state goes in `frontend-app/.maestro/FLOWS.md`):

| Phase | State |
|---|---|
| 0. Foundation | **done** 2026-12-12: 5 smoke flows pass on iOS and Android |
| 1. Smoke set | **done** 2026-12-12: 15 smoke flows (9 scenarios, 6 journeys) pass on iOS and Android |
| 2. Navigation and child view | **done** 2026-12-12: 13 flows (NAV-02 to NAV-07, KID-03, 06, 07, 08), full suite, on iOS and Android |
| 3. Writes | **done** 2026-12-12: 16 flows (ONB-01, 03; GRW-01, 02; TRN-02, 04, 05; REL-02; CON-01, 02; ACC-01 to 05), each write checked against what was sent, on iOS and Android |
| 4. States | **done** 2026-12-12: 7 flows (ALL-03: failed loads and Try again, circle_locked, child_not_found, the loader, offline) on iOS and Android |
| 5. Auth and admin | **done** 2026-12-13: 11 flows (AUTH-02, 05, 06; ADM-01, 02) on iOS and Android. **Reworked** 2026-12-29 for Amazon Cognito (phase 2d): the register and admin flows and the locked-account one removed; AUTH-01's remembered country, AUTH-03's first-run step, AUTH-06's 503 refresh and ACC-06 to 08 (email, export, withdrawal) added, and every sign-in now picks a country |
| 6. CI | **done** 2026-12-13 locally: the `maestro-android` / `maestro-ios` groups in `check.sh`, `maestro.yml` (both platforms; smoke sets called from `check.yml`, every flow by hand or weekly, each behind its repository variable), the Release test build on both platforms (smoke set 15/15 on each), the stand-in's typecheck. The review after it added 11 flows (DIS-01, 02, 03; GRW-03; REL-01, with its busy check and deadline; KID-02), 73 in all, on iOS and Android, and `frontend-app/TESTING.md`. Full CI runs since: all 73 passed on Android (run 50580333133) and 70 of 73 on iOS (run 50614258329; [maestro-runs.md](maestro-runs.md), section 4) |

Contents

1. Goal and scope
2. Three kinds of test
3. Tools and versions
4. Layout and configuration
5. The stand-in API server
6. Subflows and helpers
7. Conventions
8. Flow inventory
9. Phases, tests and estimates
10. Coverage measurement
11. Pitfalls to expect
12. CI and `check.sh`
13. Keeping it up to date

---

## 1. Goal and scope

**Goal.** Every main journey of the mobile app has a Maestro flow that runs on **both** iOS and
Android, against a stand-in API, with no backend, database, account or LLM, and writes nothing
real. Measured locally: the smoke set (15 flows) in about 11–14 minutes per platform; the full
suite (73 flows) in about 75 minutes on iOS and 110 on Android.

**Why device tests at all.** Android and iOS run the same TypeScript (`frontend-app/src/`), so
Jest already covers the logic for both (section 10). What differs between the platforms, and
what Jest can't see, is the app on a real OS: native navigation, the keyboard covering fields,
permission prompts, touch targets, safe areas, fonts, and platform-only code paths
(`Platform.OS`, such as the Android emulator's `10.0.2.2` address in `src/lib/env.ts`).

**Why not Playwright.** Playwright drives web browsers only. The mobile app is native React
Native: no web page or WebView to open, and no web build (`react-native-web` isn't a
dependency). Playwright's phone emulation tests the *web* app at a phone's size, which the web
suite already does.

**In scope.** The screens in `src/navigation/index.tsx`: Login, the first-run step (`FirstRun`), Home, the child
profile form, the chat, the journey's orb and circles, Discover, Grow, Transform, Release,
Connect, child view (`KidsMode`), Account settings and Not found; their loading, error
and locked states; every action that changes something (checked against what the app sent);
sign-in and sign-out.

**Out of scope:**

| Not covered | Why | What covers it instead |
|---|---|---|
| A coverage number | Maestro drives the built app from outside; it can't see which lines ran | Jest coverage (section 10) |
| Managed login (release builds) | Cognito's hosted pages open in the system browser, with a real user pool | The test build sets `LOCAL_SIGNIN=1` (`.env.e2e`): flows sign in with the dev-only password form against the stand-in's `/auth/*`; the managed-login session is Jest-tested (`src/__tests__/session.test.ts`) |
| Timed games, exactly | Maestro has no fake clock | Flows check a game starts and ends; scoring rules stay in Jest |
| Real LLM output | Different every run, costs money | Fixed answers in the stand-in |
| Push notifications (`@notifee`) | Delivered by the OS, hard to trigger | Jest with notifee mocked; a manual check |
| Sound, speech and the microphone actually working | A flow can't hear what plays or speak into the microphone | Flows check the controls and the messages; Jest for the logic |
| Exact look (colours, fonts) | Screenshot comparisons are flaky across machines and OS versions | Optional screenshots later (`takeScreenshot`) |
| Real devices | Not on this machine or in CI | A manual check on a phone before a release |

---

## 2. Three kinds of test

| | Jest + Testing Library | Maestro (this plan) | Playwright (web) |
|---|---|---|---|
| What runs | One component or hook, natives mocked | The real app, built, on a simulator or emulator | The web app in Chromium |
| Platforms | Neither: Node | iOS and Android | Web only |
| Speed | The fastest: no build, no device | ~30 s–2 min per flow, per platform | Minutes for the suite |
| Good for | Logic, states, what a tap calls | Journeys across screens, native behaviour, both OSes | Web flows, layout, timers |
| Coverage number | Yes | No | Yes (web code) |
| Lives in | `frontend-app/src/**/__tests__/` | `frontend-app/.maestro/` | `frontend/e2e/` |

Rule of thumb: logic and single-screen states in Jest; a journey across screens, or anything
that depends on the OS, in Maestro. Don't test the same thing twice at length.

---

## 3. Tools and versions

What this machine has (checked 2026-12-12, phase 0):

| Tool | State | Note |
|---|---|---|
| Xcode | 27.3, installed (since 2026-12-22; 26.3 at phase 0) | iPhone simulators on iOS 26.3; phase 0 ran on `iPhone 17` |
| CocoaPods | 1.16.2 (as `Podfile.lock`) | `cd frontend-app/ios && pod install` once, before the first iOS build |
| Android SDK | installed (`~/Library/Android/sdk`) | an emulator image (android-37) and a `Pixel_10` AVD |
| `adb`, `emulator` | in the SDK, **not on `PATH`** | `scripts/maestro.sh` adds them from `$ANDROID_HOME` |
| Java | OpenJDK 17 | what Gradle and Maestro need |
| Node | 22.23 | runs the stand-in with its own TypeScript support (below) |
| Maestro CLI | **2.13.0**, in `~/.maestro` | the pinned version; `scripts/maestro.sh` adds `~/.maestro/bin` to `PATH` and turns off Maestro's usage analytics (`MAESTRO_CLI_NO_ANALYTICS=1`) |

The app: Expo ~59.0, React Native 0.89.1, bundle and application ID `com.superpowerapp` on both
platforms. `react-native-config` reads its settings (`API_URL`, `CDN_BASE_URL`,
`LOCAL_SIGNIN`, `USER_POOLS`, `E2E`) from an env file **at build time**, so the test build has
its own file (section 4). `E2E=1` also makes the sign-in screen guess no country (it otherwise
preselects the device's: `frontend-app/src/lib/countryGuess.ts`), so a flow's country picks are
the same whatever the machine's time zone.

Install Maestro (once per machine, a download of about 333 MB from GitHub):

```bash
# Pin the version: the install script reads MAESTRO_VERSION, so set it before running it.
export MAESTRO_VERSION=2.13.0
curl -fsSL "https://get.maestro.mobile.dev" | bash
~/.maestro/bin/maestro --version
```

The script also adds `~/.maestro/bin` to `PATH` in `~/.zshrc` and `~/.bash_profile`;
`scripts/maestro.sh` doesn't depend on that.

The stand-in server (section 5) is TypeScript that imports the web suite's data. Node 22 runs it
with no new dependency: `--experimental-transform-types` handles the `private readonly`
constructor parameters, and a small resolve hook (`e2e-stand-in/hooks.mjs`) adds the `.ts` the
web data's imports leave out.

---

## 4. Layout and configuration

```
frontend-app/
  .env.e2e                     the test build's settings: API_URL at the stand-in, no secrets (committed)
  .maestro/
    config.yaml                the flows to run (flows/**); the smoke set is the flows tagged `smoke`
    FLOWS.md                   the inventory (section 8), each row's flow file
    flows/
      smoke/                   one flow per scenario: the main screen loads
      nav/  onboarding/  discover/  grow/  transform/  release/  connect/  kids/  account/  auth/  states/
    subflows/
      start.yaml               choose a scenario, clear the app's data, launch it
      sign-in.yaml             the country, email and password → the first screen
      sign-in-form.yaml        fill in and send Login's form (COUNTRY, PASSWORD): an error stays
      choose-country.yaml      pick COUNTRY in a country picker (FIELD: its testID)
      finish.yaml              fail if a request had no stub
      child-view.yaml          switch to the child view
      to-circles.yaml          Home → the orb → the circles
      hide-keyboard.yaml       close the keyboard with a tap on a plain text
      type-answer.yaml         type a reflection answer, and type it again until it arrives whole
    scripts/
      stand-in.js              Maestro runScript helpers: pick a scenario, fail a route, read what was sent
  e2e-stand-in/
    server.mts                 the stand-in API (section 5)
    register.mjs, hooks.mjs    let Node load the web data's extensionless imports
    tsconfig.json              its typecheck, run by frontend's `npm run typecheck`
  android/app/src/e2e/         the Release test build's plain-HTTP exception, local addresses only
  TESTING.md                   the commands to run the tests
scripts/
  maestro.sh                   start the stand-in, build if needed, run the flows on one platform
  ci-install-maestro.sh        CI: the pinned Maestro release, checked against its SHA-256
```

**The test build.** `ENVFILE=.env.e2e` selects the file `react-native-config` reads:

```
API_URL=http://localhost:5299
CDN_BASE_URL=http://localhost:5299
LOCAL_SIGNIN=1
E2E=1
POLL_TIMEOUT_MS=45000
```

`E2E=1` makes `index.js` hide the debug build's LogBox banners, which can cover a button a flow
taps, makes `android/app/build.gradle` add the Release test build's plain-HTTP exception
(below), and lets `src/lib/env.ts` read `POLL_TIMEOUT_MS`. Nothing else reads it.

`POLL_TIMEOUT_MS` is how long a generation is polled before the app gives up: 45 s in the test
build instead of 5 minutes, so REL-01's deadline flow doesn't wait 5 minutes (Maestro can't fake
the app's clock). It applies to the Grow, Release and Transform generations (`api/polling.ts`); the personality's
own poll (`api/discover.ts`) keeps its 5 minutes. Those generations end within a few polls in the
flows (~5–10 s), so 45 s leaves a slow CI emulator room. `env.ts` ignores it unless `E2E=1`, so no other build can change the deadline;
`pollTimeout.test.ts` pins that. Like every `react-native-config` value it's fixed when the app
is built: change it, and rebuild the test build.

On Android, `src/lib/env.ts` turns `localhost` in `API_URL` into `10.0.2.2` (the host as the
emulator sees it), but **not** in `CDN_BASE_URL`: there, `localhost` stays the emulator itself,
so the assets fail to load. That's what the tests want anyway (the splashes skip, as with the
404 on iOS), but don't rely on `CDN_BASE_URL` for anything else on Android.

On iOS, `react-native-config` reads `ENVFILE` when the pods' build step runs, and Xcode can keep
an earlier value: check in phase 0 that the built app has the stand-in's URL, and clean the
build if not. Builds (Android's Release build is signed with the debug key, so it needs no
keystore):

| Platform | Locally | CI |
|---|---|---|
| iOS | `scripts/maestro.sh ios`: `ENVFILE=.env.e2e react-native run-ios --udid <booted> --no-packager` (debug, with Metro) | `MAESTRO_BUILD=release`: `react-native run-ios --mode Release`, JS bundled in, no Metro |
| Android | `scripts/maestro.sh android`: `ENVFILE=.env.e2e react-native run-android --deviceId <serial> --no-packager --active-arch-only` (debug, with Metro) | `MAESTRO_BUILD_ONLY=1 MAESTRO_ABI=x86_64`: `ENVFILE=.env.e2e ./gradlew assembleRelease -PreactNativeArchitectures=x86_64 -PsplitAbis=x86_64`, JS bundled in; then `MAESTRO_APP=<apk>` installs it on the emulator |

A Release build allows no plain HTTP on Android, so the test build's Release variant adds
`android/app/src/e2e/` (a network security config allowing plain HTTP to `10.0.2.2`,
`localhost` and `127.0.0.1` only). `app/build.gradle` adds it only when the env file sets
`E2E=1`, which only `.env.e2e` does: no other build, the store build's included, changes. On iOS
the app's `NSAllowsLocalNetworking` already allows `localhost` and nothing else in plain HTTP.
`-PsplitAbis` picks the APK's ABI (default `arm64-v8a`, the store build's): CI's emulator is x86_64.

The test build and a developer's own build share the bundle ID, so each replaces the other on
the device: after a Maestro run, `yarn ios` or `yarn android` builds the dev app again. Phase 0
checked that the iOS build picks up `.env.e2e`: the app's first requests reached the stand-in.

The developer's own `.env` is never read or changed by the tests.

`scripts/maestro.sh` options (environment variables): `MAESTRO_SUITE=full` (every flow; default
the smoke set), `MAESTRO_BUILD=release` (the Release test build, no Metro), `MAESTRO_BUILD_ONLY=1`
(Android: build the Release APK and stop, no device needed), `MAESTRO_APP=<.apk or .app>`
(install that Release test build instead of building), `MAESTRO_SKIP_BUILD=1` (use the test build already installed, for JS-only
changes, which Metro reloads), `MAESTRO_DEVICE=<id>`, and `MAESTRO_FLOWS="flows/auth …"` (only
these flows, relative to `frontend-app/.maestro`, to rerun one while fixing it), and
`MAESTRO_SHARD=<i>/<n>` (shard i of n of the suite: its flow files sorted by path and dealt out
in turn, as CI splits them: Android 5 for every flow and 3 for the smoke set, iOS 3 for every flow). Reports and
logs go to `frontend-app/build/maestro/<platform>/`.

---

## 5. The stand-in API server

Playwright answers requests inside the browser (`page.route`). On a device the app makes real
HTTP requests, so the stand-in is a small local server, **reusing the web suite's data** so
both apps are tested against the same answers:

- `frontend/e2e/data/` (builders, scenarios, `GrowServer`, `KidServer`, `TransformServer`) is
  shared as it is.
- The route matching (`matchersOf`, `match`, `resolve`) and the stub types are in
  `frontend/e2e/data/match.ts`, used by the Playwright fixture and by this server: one copy
  (`fixtures.ts` re-exports the types, so the specs are unchanged).
- A request no stub answers gets a 501 and is listed, and the flow fails on it (as the web
  fixture's teardown does).
- `/app-assets/**` gets a 404, so the stage splashes skip at once (as on the web).

**Control routes** (only on the stand-in, under `/__e2e/`), called from flows with Maestro's
`runScript` and its `http` object:

| Route | Does |
|---|---|
| `POST /__e2e/reset {scenario, with}` | a fresh scenario (`everythingDone`, `newParent`, `childInSetup`, …) and its behaviours (`with`: `chatSaves`, `newChildStartsChat`, `childDeletes`, `growReflects`, `growGenerates`, `growGenerationFailsOnce`, `transformStarts`, `transformWithPlan`, `discoverFirstVisit`, `personalityGenerates`, `personalityFailed`, `observationsGenerate`, `observationsFailOnce`, `observationsBusyCheck`, `observationsNeverFinish`, `kidPowersFresh`, `kidPowersSixOpened`), the call log emptied, online |
| `POST /__e2e/fail {route, status, detail, once, times}` | a route answers an error, always, once, or `times` times |
| `POST /__e2e/slow {route, ms}` | holds a reply, to see a loading state |
| `POST /__e2e/finish` | a generation a behaviour holds (`personalityGenerates`) finishes at its next poll: a count of polls would race a slow device |
| `POST /__e2e/offline {on}` | drops every API request's connection while on, as no network would |
| `GET /__e2e/calls?route=…` | the requests answered, with their bodies, to check what a write sent |
| `GET /__e2e/missing` | the requests no stub answered (`finish.yaml` fails the flow on any) |
| `GET /__e2e/health` | 200 once it listens (`scripts/maestro.sh` waits for it) |

The mobile app's sign-in differs from the web's. The web's goes through the edge's cookies;
the test build (`LOCAL_SIGNIN=1`) posts JSON to `/auth/signin`, `/auth/refresh` and
`/auth/signout`, outside `/api/v1`, as the local stack's sign-in answers
(`backend/tools/local_signin.py`), keeps the token pair in the iOS Keychain or Android Keystore
(`expo-secure-store`, `src/api/session.ts`) and sends `Authorization: Bearer <access>` on every
call. So the stand-in answers those three itself, not from a scenario (rebuilt in phase 2d of
`docs/cognito-auth-plan.md`):

- `POST /auth/signin` signs in **every** scenario, with any email and password, to a location
  with a pool (every served country's, `locationHint`); another location gets
  `422 unknown_location`. The app starts with no session (`start.yaml` clears its data), so a
  signed-in scenario is reached through Login, as a real launch is.
- It answers a fixed pair (`e2e-access-token`, `e2e-refresh-token`). Any `/api/v1` route
  without that access token as the Bearer gets 401; `POST /auth/refresh` without that refresh
  token or a location gets `401 not_signed_in`; `POST /auth/signout` answers 204.
- The three are logged in `/__e2e/calls` (the password as `***`), and `/__e2e/fail` and
  `/__e2e/slow` take them as routes, so a flow can refuse a sign-in or a refresh.

**Why not the real backend in test mode.** `docker compose --env-file .env --env-file .env.test`
runs every service against the `mongo` container and Moto, but the LLM keys stay real
(`docs/getting-started.md`, "Manual and test modes"): every generation would call the LLM and
cost money, and answers would differ between runs. The stand-in keeps the flows free and fixed.

Runs on port 5299 (the web tests use 5288). One stand-in serves one device, and the test build's
`API_URL` is fixed at 5299 (`scripts/maestro.sh` refuses any other `STAND_IN_PORT`), so iOS and
Android runs take turns.

---

## 6. Subflows and helpers

- **`start.yaml`** (input `SCENARIO`): `runScript` to reset the scenario, then `launchApp` with
  `clearState: true` (a fresh install's storage) and `permissions: { all: deny }`, so no system
  prompt interrupts a flow, except Android 17's `android.permission.ACCESS_LOCAL_NETWORK`,
  allowed so the app can reach the stand-in at `10.0.2.2`. No flow passes its own permissions
  today; one that needs one allowed (the microphone, photos) would. Inputs: `SCENARIO` and
  `WITH` (the stand-in's extra behaviours). On iOS also `clearKeychain` first: the tokens live in the Keychain, which `clearState`
  leaves (the app also forgets a pair from before a fresh install, `src/api/client.ts`).
- **`sign-in.yaml`**: type the test email and password on Login (`testID`s `login-email`,
  `login-password`), submit with the keyboard's Go key, wait for the form to go, and on iOS
  dismiss the "Save Password?" sheet if it comes. The caller waits for its own first screen.
- **`finish.yaml`**: every flow ends with it; it fails the flow if a request had no stub, as the
  web fixture's teardown does.
- **`child-view.yaml`**: switch to the child view through the profile menu, and wait for its hub.
- **`to-circles.yaml`**: from Home, Continue Your Journey, then the orb, and wait for the six
  circles (`testID`s `circle-discover` … `circle-start-again`).
- **`hide-keyboard.yaml`** (input `TEXT`): close the keyboard by tapping a plain text. Maestro's
  own `hideKeyboard` presses Go on iOS (which submits) and Back on Android (which leaves the
  screen when no keyboard is up), so flows don't use it.
- **`type-answer.yaml`** (input `TEXT`): type a reflection answer and, while the box doesn't
  show it whole, tap the box, erase it and type it again, up to six more times, waiting for
  the screen to settle after the tap and the erase (GRW-02: a slow iOS simulator can drop or
  move letters).
- **Checking a write**: `scripts/stand-in.js` with `ACTION: sent`, a `ROUTE` and the `EXPECTED`
  bodies in order (`'[]'` for none); `FIELD: params` compares the path's `{…}` instead, for a
  `DELETE` (which child). `WAIT_MS` keeps asking until the bodies match, for a save the app
  sends after a pause: the screen shows the change first (TRN-04, `WAIT_MS: '5000'`).
- **Waiting**: `extendedWaitUntil` for something only the next screen has, and
  `waitForAnimationToEnd` after a screen change. Never a fixed wait.

---

## 7. Conventions

- **Find things the way a person does**: by visible text or accessibility label. Add a
  `testID` only where there's nothing to read (a game board, an icon button).
- **One journey per flow**, named for what a person sees, starting with its inventory ID:
  `flows/transform/TRN-02-start-journey-builds-plan.yaml`.
- **Every flow runs on both platforms.** Where they differ (a back gesture, a date picker),
  `runFlow` with `when: platform: …`, not two copies.
- **Each flow starts fresh** (`start.yaml`): any one can run alone.
- **Assert what was sent** for every write, through `/__e2e/calls`.
- **No real data**: no copied responses, no real names, emails or photos.
- **Close the keyboard** (`subflows/hide-keyboard.yaml`, not Maestro's `hideKeyboard`, section 6)
  before tapping a field or button it may cover.
- **A flow that fails once and passes on retry is a bug to fix**, not to retry. CI runs a failed
  flow once more so one slow wait doesn't fail the run, and names it as flaky in the job summary
  ([maestro-runs.md](maestro-runs.md), Retry of failed flows): that's the flow to fix.

---

## 8. Flow inventory

The same IDs as the web suite's `frontend/e2e/FLOWS.md`, so one journey can be compared across
the two apps. `frontend-app/.maestro/FLOWS.md` lists each row, its flow file, and its state on
iOS and Android. A row that isn't worth a device flow says so and names its Jest test.

| Area | Rows | Device flows (about) | Notes |
|---|---|---|---|
| Auth (AUTH) | sign in (the country, remembered), a refused sign-in, the first-run step, sign out, an expired session | 7 | the password form only (section 1) |
| Navigation (NAV) | Home → the orb → the circles, each circle and back, a locked circle, Start Again, the profile menu | 6 | the stack's back gesture on iOS, the back button on Android |
| Onboarding (ONB) | the profile form, a photo, the chat's seven answers, voice input, the save and the personality | 5 | the photo picker and the microphone need permissions set in `start.yaml` |
| Discover (DIS) | the reveal, the results | 2 | |
| Grow (GRW) | an area, its questions generated, the activity overlay, the result | 3 | |
| Transform (TRN) | the milestones, the Start Journey popup, the plan, the dashboard, the tracker, a photo | 5 | |
| Release (REL) | the observations, the moods | 2 | |
| Connect (CON) | the wins, a share | 2 | sharing opens the OS share sheet: check it opens, then dismiss it |
| Child view (KID) | the hub, each circle, one game start to end, logging a mood and a quest | 6 | |
| Account (ACC) | the profile, preferences, delete account (asks first), the sign-in email, the export, withdrawing consent | 6 | |
| States (ALL) | a failed load with Try again, offline, not found | 3 | |
| **Total** | | **~45** | |

---

## 9. Phases, tests and estimates

Each phase ends green on **both** platforms and is a natural commit point. Times are Claude Code
session time; the limit is build and flow run time, not writing (a flow takes 30 s–2 min per
platform, and each is run, fixed and run again). By hand, budget about 3–4 working days.

| Phase | Contents | Flows (about) | Time |
|---|---|---|---|
| 0. Foundation | Install (section 3), `.env.e2e`, the first iOS and Android test builds, the stand-in server with the shared matcher (5), subflows (6), `testID`s the first flows need, `FLOWS.md`, `scripts/maestro.sh` | a smoke flow per scenario | 1–1.5 h (builds ~30–40 min of it) |
| 1. Smoke set | Sign in, add a child, the chat, one circle, the child view | 5–8 | ~45 min |
| 2. Navigation and child view | NAV, KID | ~12 | 1–1.5 h |
| 3. Writes | ONB, GRW, TRN, REL, CON, ACC, each checked against what was sent | ~18 | 1.5–2 h |
| 4. States | ALL, failures and Try again, offline | ~4 | 30 min |
| 5. Auth and admin | AUTH, ADM | ~7 | 30 min |
| 6. CI | Section 12: the `maestro-android` and `maestro-ios` groups and flags in `check.sh`, `maestro.yml` and the `check.yml` job that calls it, each platform behind a repository variable | — | ~30 min, plus one CI run |
| **Total** | | **~45–50** (the smoke set's flows overlap the later phases') | **~5–8 h** (smoke set alone: ~2 h with phase 0) |

Measured in phase 0 (5 smoke flows, debug builds, build skipped): iOS ~2 min, Android ~1.5 min.
Phase 1 (the 15-flow smoke set): iOS ~12 min, Android ~13 min. Phase 2 (13 flows): iOS ~20 min, Android ~32 min (KID-03 and NAV-07 take ~6 min each there). Phase 3 (16 flows): iOS ~19 min, Android ~30 min (GRW-02 ~4 min on iOS, ~10 min on Android: each Next tap waits for the screen to settle). Phase 4 (7 flows): iOS ~6 min, Android ~9 min. Phase 5 (11 flows): iOS ~10 min, Android ~12 min. Phase 6, the Release test build and the smoke set: Android 18 min (build 6m40s, flows 11m34s), iOS 14 min (flows 11m24s). The 11 flows added after the review: iOS ~11 min, Android ~19 min. The full suite, all phases: iOS ~75 min, Android ~110 min (~87 on 2026-12-13).
First builds: iOS ~4 min after `pod install`, Android ~15 min (the native C++ libraries); later
builds ~1–2 min. Run time, measured (the first estimate was 3–5 min for the smoke set and 10–20
for the full suite, too low): the smoke set ~11–14 min per platform, the full suite ~75 min on
iOS and ~85–110 on Android; more in CI, where the Android emulator gets 4 cores (`maestro.yml`). The commands for
each case are in section 12.2.

---

## 10. Coverage measurement

Maestro gives no coverage number. The number for the mobile app is **Jest's**, and it counts
for both platforms, since they run the same code:

- **Two measures, split by what each tool can see** (decided 2026-12-10):
  - **Jest: a line number, without `screens/`.** A screen is navigation and wiring between
    parts, which unit tests check badly and the device flows check well. Every other file in
    `src/` counts, loaded by a test or not; the tests and the generated clients are left out.
  - **Maestro: flows, not lines.** Each journey in `frontend-app/.maestro/FLOWS.md` is marked
    done once a flow checks it, as `frontend/e2e/FLOWS.md` is for the web. Maestro can't see
    which lines ran; a line number for it (an Istanbul-instrumented test build, its coverage
    sent out of the app and merged with Jest's) is possible later, if one combined number is
    wanted.
- **The floor** (done 2026-12-10): `collectCoverageFrom` and `coverageThreshold` in
  `jest.config.js`, run by `yarn test:coverage` in `check.yml` (Frontend App Tests) and
  `check.sh` (`app`). It's a ratchet: raise a threshold when coverage rises, never lower one
  to make a change pass. Started at what it measured then, rounded down: lines 56% (56.3%),
  statements 55%, functions 48%, branches 38%. Raised 2026-12-11, after tests for
  `AuthContext`, `useGrowthAreaQuestions`, `useLifePathwayArea`, `useNinetyDayPlan`, the
  onboarding steps (`ConversationalOnboarding`, `ChildProfileStep`) and the life-pathway
  flow (`StartJourneyModal`, `DashboardStep`, `TrackStep`), to lines 76% (76.9%),
  statements 75%, functions 67%, branches 61%. Raised again the same day, after tests for
  `AppHeader`, `lib/router`, `observationsData`, `jobProgress`, `recommendations`, the
  account calls, `TtsContext`, `AmbientAudioContext`, `useKidWorlds`, `useVoiceRecognition`,
  the connect modals (`connect/shared`, `InstagramModal`), the life-pathway fields and
  `NinetyDaySection`, `RecentMoods`, `ProfileSections` and `StageSplash`, to lines 87%
  (87.1%), statements 85% (86.0%), functions 79% (79.7%), branches 72% (72.8%). Raised on
  2026-12-29 with the move to Cognito (`api/session.ts`, the account sections) to lines 87%
  (87.5%), statements 86% (86.4%), functions 81% (81.1%), branches 73% (73.2%).
- **By folder** (2026-12-11, lines): `hooks/` 96%, `api/` 95%, `lib/` 94%, `theme/` 86%,
  `navigation/` 83%, `components/` 82%. `screens/`, outside the number, is at 7.6% in Jest
  (measured on its own the same day: `--collectCoverageFrom='src/screens/**/*.{ts,tsx}'`
  `--coverageThreshold='{}'`).
- **The floor holds for the full run only.** Every counted file is in the number, so
  `yarn test:coverage` on one test file fails the threshold. To measure one file, run
  `npx jest <test> --coverage --collectCoverageFrom=<source file>`.
- **Where to raise it**: little is left that's worth a Jest test. Most of what's left is in
  the animation-only components (`WarpStreaks`, `Spokes`, `TraitDiagram`, about 155 lines
  between them). Tests of them would only check the mocks; the device flows see them better.
  The rest is a few lines each, spread across files; pick them up when those files change
  rather than as a batch of their own.

The native code (`MainActivity.kt`, `MainApplication.kt`, `AppDelegate.swift`) is the
template's start-up code. Native coverage (JaCoCo, Xcode) only becomes worth it if the app adds
native modules of its own.

---

## 11. Pitfalls to expect

**Found** (phases 0 to 6, with what fixed it):

| Pitfall | Why | What fixed it |
|---|---|---|
| The app stops on its first screen: "Property 'ReadableStream' doesn't exist" | Since expo 58.1, Expo installs its own `fetch` in place of React Native's, built on `ReadableStream`, which Hermes doesn't have and nothing in the app installed. Every API call failed, sign-in included, in every build. **A real app bug**: Jest mocks the network, so only a device run could see it | `web-streams-polyfill` (3.3.3, the one Expo tests its fetch with), imported first in `index.js`. It only adds the stream globals that are missing |
| `tapOn: Sign in` finds nothing after `hideKeyboard` | On iOS, Maestro's `hideKeyboard` presses the keyboard's Go key, which submits the form | `sign-in.yaml` submits with `pressKey: Enter` on both platforms |
| An iOS flow fails now and then after signing in | iOS offers "Save Password?" in a sheet over the next screen, only sometimes | `sign-in.yaml` waits for the form to go, then taps Not Now if the sheet comes |
| Android: no request reaches the stand-in; a "Nearby devices" prompt at launch | Android 17 (API 37) asks for the local network permission (`ACCESS_LOCAL_NETWORK`, in the Nearby devices group) before an app reaches a local address such as `10.0.2.2`, and `start.yaml` denies every permission | `start.yaml` allows `android.permission.ACCESS_LOCAL_NETWORK` and denies the rest. Real users aren't affected: production talks to a public HTTPS address |
| Android: every flow that signs in fails with `login-password` not found | Seen on a local Pixel AVD with Google Play services (CI's runs never hit it): Google's autofill popup opens over Login's email field and hides the app's view hierarchy from Maestro | `scripts/maestro.sh` switches the autofill service off for the run and puts it back on exit |
| The first iOS build fails or uses old pods | `ios/Pods` isn't committed; `Podfile.lock` was older than `node_modules` | `pod install` once (section 3); it updated `Podfile.lock` to the installed Expo pods |
| iOS: the profile menu's rows can't be found or tapped | The menu's backdrop and panel were `Pressable`s, which iOS makes one accessible element each, hiding the rows inside from VoiceOver too. **A real app bug** (accessibility) | `accessible={false}` on both in `AppHeader.tsx`, as `GameDialog` does |
| Android: the chat's input bar is under the keyboard, then gone after the first answer | With edge-to-edge on (targetSdk 35+), `adjustResize` no longer shrinks the window, and the chat's `KeyboardAvoidingView` only acted on iOS. Then, with it on, the next question's view mounted while the keyboard was closing and kept the keyboard's padding, clipping the bar. **A real app bug**: on Android a parent couldn't see what they typed | `ConversationalOnboarding.tsx`: `behavior="padding"` on both platforms, and on Android the answer closes the keyboard first and moves on once it has closed |
| iOS: the child form's keyboard covers the fields below, and the age's number pad can't be closed | Padding the screen (`KeyboardAvoidingView`) didn't scroll the focused field into view, and the number pad has no return key. **A real app bug** | `Onboarding.tsx`: the form's `PageScroll` has `automaticallyAdjustKeyboardInsets`; `ChildProfileStep.tsx`: a Done bar above the number pad (`InputAccessoryView`, `testID` `child-age-done`), which `ONB-01` taps on iOS |
| Android: a circle's tap does nothing | The circle's label sits outside the node's touch area, and Maestro taps the text's centre | `testID`s `circle-…` on the node; flows tap those |
| A tap on "OR PICK AN AVATAR" opens Add Photo | Maestro's text matching ignores case, so it also hit the Add Photo button's "or pick an avatar" | Tap a text that only appears once |
| iOS: a confirmation dialog opened after another has closed can't be found | Start Again, then Cancel, then the header's Start Over (or the other way round): the second dialog shows, but iOS's accessibility tree has only the app's root, even seconds later. Not `accessibilityViewIsModal` (tried). **Possibly a real accessibility bug**: check with VoiceOver on a device | Not fixed; each flow opens one dialog (`ACC-08`'s Cancel and Withdraw are two flows) |
| "Back to parent view" isn't Home | It opens the child's journey page (`/PersonalityJourney/{id}`), as the web does | Flows wait for that page |
| A new child's chat opens finished | The `newParent` scenario's onboarding read was the finished one | The stand-in's `newChildStartsChat` behaviour (`/__e2e/reset` `with`) |
| iOS: the profile menu, opened again after a dialog, can't be found | The same as the dialog after a dialog: a child deleted from the menu, then the menu opened again, shows on screen but only the root is in the accessibility tree. So it's any modal opened after another has closed. **Possibly a real accessibility bug** | Not fixed; `ACC-05` checks Home instead of the menu |
| A tap on a field's name puts the text in the wrong place | A field's label and its input have the same accessible text, and Maestro taps the first: the label | `index: 1` (the input), or a `testID` |
| A tap to close the keyboard types a letter | The text tapped was under the keyboard, so the tap hit a key | `hide-keyboard.yaml` with a text above the keyboard |
| The first letters typed are lost now and then | The text went in while the keyboard was still opening | `waitForAnimationToEnd` after the tap, before `inputText` |
| A checkbox's state can't be matched | The state is in the element's value, not its text, and `checked:` didn't match on iOS | Check what the state changes instead (`CON-02`: the sent line names the chats) |
| The ask is saved twice before the plan | `generatePlan` saves the ask again just before asking for the plan, even when the pause's save already sent it (`useNinetyDayPlan.ts`), so the plan is built from the saved words. Deliberate, but one more write than needed | Not changed; `TRN-02` expects both saves |
| A journey whose later answers depend on what was written | The stand-in answers from fixed data | Behaviours (`/__e2e/reset` `with`): `childDeletes`; `growReflects` and `transformStarts` / `transformWithPlan` use the web suite's `GrowServer` and `TransformServer` |
| A failed load shows the page anyway | The app's queries retry once on their own (`src/lib/query-client.ts`), so a request failed once is answered by the retry | The stand-in's `fail` takes `TIMES` (`TIMES: '2'` for a query's page) |
| The page loader can't be found | It was an unnamed `View`, invisible to screen readers too. **A small accessibility gap** | `PageLoader.tsx`: `accessibilityRole="progressbar"`, `accessibilityLabel="Loading"`, `testID` `page-loader` |
| Offline can't be set on the iOS simulator | Maestro's airplane mode is Android only | The stand-in's `offline` switch drops every API request's connection, which the app sees as no network on both platforms |
| Register's fields can't be told from their labels (Register is gone since phase 2d; Login's and the first-run step's inputs have testIDs for the same reason: `login-*`, `signin-country`, `firstrun-*`) | On Register a label is two elements with its text, and on Android the Country label is none, so "the second match" lands on the label on one platform or finds nothing on the other | `testID`s on Register's inputs (`reg-first-name`, `reg-email`, `reg-password`, `reg-confirm`) and the country picker (`reg-country`, a new `testID` prop on `CountrySelect`) |
| India isn't found in the country list | The list is about 15 screens; at the default 20 s the scroll stops at E, and a fast scroll goes straight past it | `scrollUntilVisible` at its normal speed with `timeout: 90000` (`subflows/choose-country.yaml`; it was Register's) |
| Android Release build: no request reaches the stand-in | A Release build allows no plain HTTP (React Native sets `usesCleartextTraffic` false for release, after `build.gradle` runs, so it can't be overridden there) | `android/app/src/e2e/`: a network security config allowing plain HTTP to `10.0.2.2`, `localhost` and `127.0.0.1` only, added by `app/build.gradle` only when the env file has `E2E=1`. Checked: the e2e build's merged manifest has it, a store-like build's has none |
| CI's emulator can't install the Release APK | The ABI split makes only an `arm64-v8a` APK; the emulator on `ubuntu-latest` is x86_64 | `-PsplitAbis=x86_64` (default stays `arm64-v8a`), with `-PreactNativeArchitectures` the same |
| The stand-in was never type-checked | `frontend-app`'s tsconfig includes `*.ts`, not `.mts`, and the stand-in's types come from the web suite (`@playwright/test`) | `frontend-app/e2e-stand-in/tsconfig.json`, checked by frontend's `npm run typecheck` with the web app's packages |
| iOS build: "libskia.xcframework/…: No such file or directory" | Skia's podspec copies its prebuilt frameworks into `node_modules` at `pod install` time; a fresh `yarn install` doesn't have them | `pod install` after any reinstall of `node_modules`; the CI job runs it every time, the Pods cache only saves downloads |
| `pod install`: "Unicode Normalization not appropriate for ASCII-8BIT" | CocoaPods needs a UTF-8 locale | `LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8` (set in the CI step too) |
| DIS-01 on Android: the orb was already open when the flow got there | The job ended after two polls (~4 s); the slower emulator reached the orb later. A count of polls races the device | The stand-in holds the job until the flow calls `POST /__e2e/finish` (`ACTION: finish`), after it has seen the wait |
| Android: "Preparing profile" (the orb's label while it waits) isn't found | A disabled `Pressable`'s label isn't in Android's accessibility tree | The flow waits for the heading, "Preparing Asha's profile", on both platforms |
| DIS-02: "See Asha's results" never shows | A personality viewed before opens on the results, not the reveal; and `childDiscovered` has Discover done, so no `viewed` is sent | The flow starts on the results and reaches the reveal with Replay; `discoverFirstVisit` has Discover not done until `viewed` |
| The emulator runs an old debug build ("Unable to load script") | Started with `-no-snapshot-save`, it boots the saved snapshot: an app installed since is gone | `MAESTRO_APP=<apk>` installs the Release test build again (or build again) |
| In CI, pages are blank below the header and the Back row (the chat, the child profile step, the 6 pillars, the profile results), so 4–5 of the 15 Android smoke flows failed, a different set each run | `android-emulator-runner` turns the emulator's animations off (`disable-animations: true`), which Reanimated treats as reduced motion. Under it, Reanimated left `entering` animations at their first frame, opacity 0. **A real app bug** for anyone with Android's "Remove animations" on. Locally, with animations on, every flow passed | Reanimated 4.7.2, a patch release with upstream Android `entering` fixes (#10811 and others), fixed the animations that start after a screen is open, but not those that start as it opens (the chat's page fade, the profile cards). So every `entering` goes through `useEntering()` (`src/lib/animations.ts`), which drops it under reduced motion: the view just appears; `useEntering.test.ts` fails on an `entering` without it. CI keeps animations off, so it covers reduced motion; local runs cover animations on. To run locally with animations off: `adb shell settings put global window_animation_scale 0` (and `transition_animation_scale`, `animator_duration_scale`), then set all three back to 1 |
| In CI, "Start Asha's 90 days" isn't found on Transform (childMidway, both platforms) | The button ends a long page (about 7 swipes), and a CI device scrolls slowly: 30 s wasn't enough scrolls, and later 120 s wasn't either (30-40 s per swipe on the Android emulator, 4 swipes) | `timeout: 360000` on that scroll in childMidway, TRN-02, TRN-04 and TRN-05. Maestro stops as soon as it finds the button, so it costs nothing on a fast device |
| In CI, the iOS smoke job was cancelled after 12 flows | The timeout was 75 min; the run needs about 95–100 (measured 97½: setup 6, the Release build 50, the flows 34, saving caches 4½) | The iOS smoke set's timeout is 150 min (`maestro.yml`); Android's smoke set now runs as 3 shards of 90 min each |
| TRN-04 on iOS: `PATCH /children/{id}/transform was sent body []` | The count ("1 / 20") shows at once; the save goes out 600 ms later (`PATCH_DEBOUNCE_MS` in `useNinetyDayPlan.ts`, so quick taps make one save). A fast device checked before it went | `ACTION: sent` takes `WAIT_MS` and keeps asking until the bodies match; TRN-04 waits up to 5 s |
| The iOS debug build fails to link: "Undefined symbols … facebook::react::Sealable", from Expo, SVG, gesture handler and Reanimated | React Native's core comes prebuilt (`Pods/React-Core-prebuilt`), and a build swaps in the Debug or Release flavour, noting it in `.last_build_configuration`. After a Release test build, the note was gone after `pod install` (here for Reanimated 4.7.2; most likely it cleared it), and with no note the script takes the flavour on disk for Debug, so a debug build linked the Release core. Local only: CI starts clean and builds Release | Hermes has the same swap (`Pods/hermes-engine`); with only the core fixed, the app built but stopped at launch ("Symbol not found: …CDPDebugAPI…" in `hermesvm`). Mark both as Release, then build again, and the build swaps the Debug ones in: `printf Release > frontend-app/ios/Pods/React-Core-prebuilt/.last_build_configuration` and `printf Release > frontend-app/ios/Pods/hermes-engine/.last_build_configuration` |
| In CI, an Android shard fails before any flow runs: "Error reading Zip content from a SeekableByteChannel", then `adb … emu kill`: "Connection refused" | `android-emulator-runner` downloads the system image once, with no retry, and the download came back cut short; `sdkmanager` only warns about it and exits 0, so the emulator never started | `maestro.yml`'s "Install the emulator system image" step installs it first and checks for `system.img` and `package.xml`, 3 tries; the runner then finds it installed |
| In CI, every flow in one Android shard fails at its first step (`login-email is visible`), while the other shards pass | "Pixel Launcher isn't responding": on a slow runner the launcher stalled about a minute after boot, and its dialog stayed over the app (which was on Sign in) for every flow left in the shard | `hide_error_dialogs` didn't stop it: Android reads it only when the device's configuration changes, so set after boot it does nothing. On CI, `scripts/maestro.sh` checks every 5 s while the flows run for another app's dialog (`dumpsys window`: "Application Not Responding: <package>") and stops that app with `am force-stop`, which closes the dialog; the job log says when it does. The app's own dialog is left, so a hang of the app still fails its flow, and so is Maestro's driver's (`dev.mobile.maestro*`), whose stop would end every flow left |
| In CI, the full Android set's flows on the orb, circles, Life Pathway and reveal screens take 5–30 min, single taps and swipes wait 40 s–2.5 min, and some flows run out of time ("No visible element found") with the element on screen (run 50459148888) | Their decorative loops (the orb's spin and pulses, the spoke glow and travelling dots, the glows) kept moving under reduced motion: Reanimated 4.7's CSS animations and an endless `withRepeat` don't follow the setting, so on the software-drawn emulator Maestro waited for each screen to settle. They now use `LOOP` (`src/lib/animations.ts`): under reduced motion they jump straight to their resting frame and stay there (playing them once wasn't enough: the orb's rings spin for 18 and 26 s); `Spokes` doesn't start its glow and dots. Loading spinners and placeholders still loop. In the same run two shards' emulators exited without a message (`device 'emulator-5554' not found`); after a failure the job now prints the runner's memory and any out-of-memory kills |
| In CI, an Android shard's emulator vanishes partway through (`device 'emulator-5554' not found`) and every flow left fails in under 0.1 s, with memory to spare and no out-of-memory kill (runs 50459148888 and 50520012016: 6 of 10 shards; 50561177263 and 50575566509: 1 of 5 each) | 4 of the 6 deaths came within a minute of the tap on the orb that starts the warp, whose streaks are a full-screen Skia canvas redrawn every frame; the other 2 in the kids' Energy game, which redraws its bubbles all the time. The emulator draws in software there (`swiftshader_indirect`). In 50561177263 and 50575566509 the warp passed and the one death was again at the tap that opens the Energy game (KID-02), with no crash dump; taking the bubbles' glow off didn't stop it. Under reduced motion the warp now draws only its veil (`WarpOverlay.tsx`), and KID-02's seventh power is Order, not Energy (`kidPowersSixOpened` in `e2e-stand-in/server.mts`), so no flow opens the Energy game on CI. After a failure the job prints the runner's memory and adds the emulator's crash reports (`/tmp/android-runner`) to the report as `emulator-crash/`. If deaths go on, try pinning the emulator (the runner installs the latest, 37.3.10 here) or another `-gpu` mode |
| In CI, every flow in an Android shard fails in under a second, the emulator still there: `DeviceServerDiedException: Device server died during 'deviceInfo'` (run 50575566509, shard 3) | Maestro's driver on the device died 5 s in, on an emulator so busy just after boot that the Pixel Launcher wasn't responding either; Maestro doesn't start the driver again | On CI, `scripts/maestro.sh` runs the failed flows once more, 30 s later, if the emulator is still there (since run 51636025883 any failed flow, on both platforms, up to 5 unless all were the driver dying: [maestro-runs.md](maestro-runs.md), Retry of failed flows); the first attempt's report is kept as `report-first.xml`. A flow that fails again still fails the job |
| In CI, every iOS flow fails within seconds at `launchApp`: "Failed to get app binary directory for bundle com.superpowerapp" (run 50459116260) | The build succeeded, but `react-native run-ios` couldn't install it ("The specified device was not found" for the booted simulator) and still exited 0. `scripts/maestro.sh` now installs the .app the build log names itself, with `xcrun simctl install`, and fails with a clear message if it can't |
| In CI, iOS flows run out of time waiting for an element that's on screen in the failure screenshot ("Show my grown-up" in KID-08, the circles after the warp in DIS-02), and single steps take 10 s or more (run 50586964726, the first iOS full run: 70 of 73 passed) | The simulator had Reduce Motion off, so the app's decorative loops and the warp kept moving; Maestro reads a screen through XCTest, which waits for the app to settle, and on a shared macOS runner each read was slow enough that the waits ran out first | `maestro.yml`'s "Boot an iPhone simulator" step turns Reduce Motion on (`defaults write com.apple.Accessibility ReduceMotionEnabled`), before the app is built, installed and launched, and fails if it didn't take. The app then draws what the Android emulator does |
| In CI on iOS, AUTH-02-email-not-allowed sends the form with no country and empty passwords, so the app answers "Please select your country." instead of the expected message (run 50614258329) | The country list's scroll stopped with India on the screen's bottom edge (y 827–872 of 874), and Maestro tapped it at y 849, in the strip iOS keeps for its home-indicator gesture: the tap never reached the list, which stayed open, and the password typing went nowhere | The country picker's subflow (`subflows/register.yaml` then, `subflows/choose-country.yaml` since the Cognito rework) scrolls the country to the middle (`centerElement: true`) before the tap, then waits for the list to close (`notVisible: Select your country…`), so a missed tap fails there, by name |
| In CI on iOS, GRW-02 fails on what was saved or on the box's text: one answer arrives with letters dropped or moved ("Answer 3" saved as "Aner 3s", run 50614258329; "Anwer 3" twice, run 50639149663; "Answer 5" wrong on all four tries, run 51278598677) | Maestro types far faster than a person, and iOS can move the cursor or drop a letter in a text box whose text the app keeps in its state; `eraseText` deletes only what is before the cursor, so a retry can leave a stray letter behind | GRW-02 types each answer through `subflows/type-answer.yaml`, which checks the box shows the whole answer and, while it doesn't, up to six more times taps the box (`reflection-answer`) to put the cursor at the end, erases it and types it again, waiting for the screen to settle after the tap and the erase |
| In CI on iOS, KID-03 fails after Done: `"You did it!" is not visible`, the game still open 10 s on (runs 50586964726 and 50614258329); and locally it can fail on `BEST: 7.0S`, the app showing NEW BEST! | CI: Maestro tapped Done's centre and the app got the touch, yet the game didn't close; locally Done closes it every time, by Maestro or by hand, so the cause wasn't found. Locally: Maestro taps the six stars in about 6 s, under the saved 7 s best | KID-03 pauses 8 s after the first star (an `optional` wait for text that never shows), so the round is always slower than the best, and taps Done once more if the game is still open |
| The iOS build fails in CI with "Could not resolve package dependencies" | `expo-modules-jsi` is a Swift 6.2 package (`swift-tools-version: 6.2`); `macos-15`'s default Xcode 16.4 has Swift 6.1 | `maestro.yml` and `build-ios-ipa.yml` run on `xcode-27` with Xcode 27.3 pinned (`DEVELOPER_DIR`), as locally. A newer Expo may need a newer Xcode: change both files together |
| The iOS build fails in CI with `cannot convert value of type 'module<ExpoFont>'` (or "expected value in dictionary literal") in `ExpoModulesProvider.swift` | Expo SDK 59 names each module with a Swift 6.3 module selector (`ExpoFont::FontLoaderModule`); Xcode 26.3's Swift 6.2 can't parse it; Swift 6.3 came with Xcode 26.4 | Xcode 27.3 on the `xcode-27` image, the Mac's build (2026-12-22) |

**Expected** (known for this setup, not hit yet):

| Pitfall | Why | What to do |
|---|---|---|
| The Android app can't reach `localhost` | The emulator's `localhost` is itself | `src/lib/env.ts` maps it to `10.0.2.2`; give the stand-in that address too where it builds URLs |
| Plain HTTP refused | Android blocks cleartext and iOS's App Transport Security blocks HTTP, outside local addresses | Debug builds allow local addresses; the Release test build does too, for local addresses only (checked: "Android Release build: no request reaches the stand-in", above) |
| A system prompt stops a flow | Microphone, photos, notifications | Set permissions in `launchApp` (`start.yaml`) |
| The keyboard covers the button | Text fields near the bottom | `subflows/hide-keyboard.yaml` before the tap (not Maestro's `hideKeyboard`, section 6) |
| A check on something next to an element fails right after `scrollUntilVisible` to that element (CON-01: UP to a button with the card above it, run 50561177263; DOWN to a list item with the next one below it, earlier runs) | The scroll stops as soon as the element shows, at the screen's edge, so what lies beyond it can still be off screen | Scroll to the thing you check, not to its neighbour; or to something past it, such as the screen's heading |
| A tap lands mid-animation | Stack transitions, the warp, the circles' entrances | `waitForAnimationToEnd`, then wait for the next screen's content |
| The first launch is slow | Metro bundles the JS on a debug build's first run | Warm it once before the run, or use the bundled Release build |
| Text differs between platforms | Fonts, wrapping, the system's own buttons | Match on accessibility labels or `testID`, or a regular expression, not exact layout |
| Two devices, one stand-in | Each run resets the stand-in | One platform at a time: the test build's `API_URL` is fixed at port 5299 |
| A flow starts signed in | iOS keeps the Keychain across `clearState`, and the tokens are there | `clearKeychain` in `start.yaml` on iOS |
| An old `API_URL` in the iOS build | Xcode reuses the pods' generated config | Clean the build after changing `ENVFILE`; check the URL in phase 0 |
| The real `.env` used by mistake | `react-native-config` reads `.env` by default | Always build with `ENVFILE=.env.e2e`; `scripts/maestro.sh` does it |
| A changed `.env.e2e` setting has no effect | `react-native-config` values are fixed at build time | Rebuild the test build (`MAESTRO_BUILD=release`, or Android's `MAESTRO_BUILD_ONLY=1`), not `MAESTRO_SKIP_BUILD` |

---

## 12. CI and `check.sh`

**Decision (2026-12-12, CI part changed 2026-12-13).** Flows are written for, and pass on,
**both** platforms. Each platform has its own switches: in `check.sh` the `maestro-android` /
`maestro-ios` groups, and in CI four repository variables, the smoke set and the weekly full run
per platform (12.3). All of them are off until set, so CI runs on a device only what's chosen.

To run every flow locally on an Android emulator set up like CI's, or to start the full runs
on CI, follow [maestro-runs.md](maestro-runs.md).

### 12.1 Two choices: which tests, which device

| Choice | Options |
|---|---|
| Which tests | The **smoke set** (default, tag `smoke`): 15 flows, one per scenario plus the main journeys (sign in, add a child, the chat, a circle, the child view), ~11–14 min per platform locally. The **full suite** (`MAESTRO_SUITE=full`): all 72 flows, ~75 min on iOS and ~85–110 min on Android locally |
| Which device | Android (`maestro-android`) and iOS (`maestro-ios`), each on its own; both, Android first |

`MAESTRO_SUITE=full` only picks the tests; on its own it runs nothing.

### 12.2 `check.sh`

The Maestro groups are off by default, like `e2e`, and are not in a plain `./check.sh` run. They
run in two ways:

- **Named**, on their own: `./check.sh maestro-android`, `./check.sh maestro-ios`, or both.
- **Added to a complete run** with `RUN_MAESTRO_ANDROID=1` and `RUN_MAESTRO_IOS=1`.

| # | Runs | Command |
|---|---|---|
| 1 | Android smoke set only | `./check.sh maestro-android` |
| 2 | Android full suite only | `MAESTRO_SUITE=full ./check.sh maestro-android` |
| 3 | iOS smoke set only | `./check.sh maestro-ios` |
| 4 | iOS full suite only | `MAESTRO_SUITE=full ./check.sh maestro-ios` |
| 5 | Both smoke sets | `./check.sh maestro-android maestro-ios` |
| 6 | Both full suites | `MAESTRO_SUITE=full ./check.sh maestro-android maestro-ios` |
| 7 | Complete `check.sh` and the Android full suite | `RUN_MAESTRO_ANDROID=1 MAESTRO_SUITE=full ./check.sh` |
| 8 | Complete `check.sh` and the iOS full suite | `RUN_MAESTRO_IOS=1 MAESTRO_SUITE=full ./check.sh` |
| 9 | Complete `check.sh` and both full suites | `RUN_MAESTRO_ANDROID=1 RUN_MAESTRO_IOS=1 MAESTRO_SUITE=full ./check.sh` |

Drop `MAESTRO_SUITE=full` from 7–9 for the smoke set instead. A complete run still skips `e2e`
unless `RUN_E2E=1` is set too.

How the groups behave:

- **A device must be booted first.** `maestro-android` checks `adb devices` and
  `maestro-ios` checks `xcrun simctl list devices booted`. A group that is asked for and finds no
  device **fails** with the command to start one; it doesn't skip and count as passed.
- **iOS needs macOS.** On Linux, `maestro-ios` fails with that message. Android runs on both.
- **One platform at a time.** Both platforms share the stand-in server (section 5), so Android
  runs first, then iOS, even with `--parallel`.
- **The summary names both flags** when the groups were skipped, as it does for `e2e`.
- Each group runs `scripts/maestro.sh` (section 4): start the stand-in, build the test app if
  needed, run the flows.

### 12.3 CI (`maestro.yml`, called by `check.yml`)

The steps are in `.github/workflows/maestro.yml`, one job per platform; `check.yml` only calls
it. Which runs happen is set by four repository variables:

| Variable | When `true` |
|---|---|
| `MAESTRO_ANDROID_SMOKE` | `check.yml` runs the Android smoke set (15 flows) on pull requests, pushes to `main` and manual runs; on its weekly run only if `MAESTRO_ANDROID_FULL_WEEKLY` isn't `true` |
| `MAESTRO_IOS_SMOKE` | the same on iOS |
| `MAESTRO_ANDROID_FULL_WEEKLY` | `maestro.yml` runs every flow on Android, on 1 shard, on Mondays at 04:00 UTC (its own run) |
| `MAESTRO_IOS_FULL_WEEKLY` | the same on iOS, at 04:05 UTC (a second run) |

Repository variables (Settings → Secrets and variables → Actions → Variables), not environment
ones; unset, or anything but `true`, is off. No secrets.

| Run | Android | iOS |
|---|---|---|
| Pull request, push to `main`, manual `check.yml` | smoke set, if `MAESTRO_ANDROID_SMOKE` | smoke set, if `MAESTRO_IOS_SMOKE` |
| `check.yml`'s Monday run (03:23 UTC) | smoke set, if `MAESTRO_ANDROID_SMOKE` and not `MAESTRO_ANDROID_FULL_WEEKLY` | smoke set, if `MAESTRO_IOS_SMOKE` and not `MAESTRO_IOS_FULL_WEEKLY` |
| `maestro.yml`'s Monday runs, one per platform | every flow on 1 shard at 04:00 UTC, if `MAESTRO_ANDROID_FULL_WEEKLY` | every flow on 1 shard at 04:05 UTC, if `MAESTRO_IOS_FULL_WEEKLY` |
| Manual `maestro.yml` (Actions → Maestro → Run workflow) | always: `platform` android (default) or ios, one platform a run; `suite` full (default) or smoke; `shards` default or 1–5 | the same |

| Job | Runs on | What runs |
|---|---|---|
| `android` | `ubuntu-latest` | an API 35 x86_64 emulator (KVM on, `reactivecircus/android-emulator-runner`; its system image installed first, with 3 tries; on CI, another app's "isn't responding" dialog closed while the flows run), with the Release test build, built before the emulator starts |
| `ios` | `xcode-27`, Xcode 27.3 pinned (`DEVELOPER_DIR`) | the newest plain iPhone on the newest iOS no newer than that Xcode's simulator SDK (an iPhone 17 on iOS 27.2 for Xcode 27.3), with the Release test build. Expo SDK 59's generated provider needs Swift 6.3 (Xcode 26.4 or newer); `xcode-27` rather than `macos-26` so CI builds with the Mac's Xcode 27.3 |

How it's wired, and why:

- **The steps once.** `check.yml`'s `maestro-android` and `maestro-ios` jobs are each
  `uses: ./.github/workflows/maestro.yml` with their own `platform` and `suite: smoke`, so the
  smoke and full runs can't drift apart. One call per platform, each when its variable is on, so
  each passes or fails on its own; GitHub lists a called workflow's skipped jobs too, so each
  call also shows the other platform's job as skipped. The jobs' names are fixed
  (`Mobile App on Android (Maestro)`), since GitHub doesn't evaluate a skipped job's name.
- **Its own schedule told apart by the inputs.** In a called workflow `github.event_name` is the
  caller's, so `check.yml`'s Monday run would look like `maestro.yml`'s own. The jobs run when a
  `platform` was given (a manual run or `check.yml`); with none (`maestro.yml`'s own schedule)
  only on that platform's own cron line (`github.event.schedule`: `0 4 * * 1` Android,
  `5 4 * * 1` iOS) and if its `FULL_WEEKLY` variable is `true`.
- **Concurrency per job**, `maestro-<platform>-<suite>-<shard>-<ref>`, with no workflow-level group:
  `github.workflow` in a called workflow is the caller's, and a group built from it would clash
  with `check.yml`'s. A newer smoke run cancels an older one; a second full run waits.
- **Timeout**: Android 90 min a smoke shard and 180 a shard of every flow; iOS 150 for the smoke set (it took 97½ min) and 300 a shard of every flow.
- **The default branch decides.** GitHub offers Run workflow, and runs a schedule, only for
  workflows in the default branch (`main`), and a scheduled run uses `main`'s code.
  `maestro.yml` is on `main`, so Run workflow and the Monday schedule are available; a manual
  run can pick another branch. Pull requests' smoke sets (from `check.yml`) use the pull
  request's own copy of `maestro.yml`.

Results: `maestro test --format junit --output …`; the report, the stand-in's and the build's
logs and the screenshots of failed flows are the job's artifact (`maestro-android-<shard>`
or `maestro-ios-<shard>`, `-1` for a single job, kept 7 days). Maestro is the pinned release checked against its SHA-256
(`scripts/ci-install-maestro.sh`). Neither check is required yet: add the Android one to the
branch rules once it has passed reliably for a while.

The smoke set rather than every flow on each change: every flow takes ~85–110 min on
Android locally (~75 on iOS), and about 4.5–5 h on one runner. So `maestro.yml` runs every flow as
shards in parallel, each building the app: 5 on Android (14–15 flows each, about 24–29 min a
shard, run 50580333133) and 3 on iOS (24–25 each, about 75–85 min a shard, run 50614258329),
measured ([maestro-runs.md](maestro-runs.md), section 4). The Android smoke set runs as 3
shards (about 25–30 min); the iOS one stays one job, as its build is most of it.

**A platform with its variables off can break unnoticed.** Run `./check.sh maestro-ios` (or
`maestro-android`) locally now and then, or a manual `maestro.yml`, before a release at the
latest.

### 12.4 Cost: public and private repositories

GitHub's billing rules as of 2026-12; check
[GitHub Actions billing](https://docs.github.com/en/billing/managing-billing-for-your-products/managing-billing-for-github-actions/about-billing-for-github-actions)
before changing anything, since plans and allowances change.

| | Public repository (buddy-app today) | Private repository |
|---|---|---|
| Standard GitHub-hosted runners (`ubuntu-latest`, `macos-*`) | **Free**, with no minute limit | A free monthly allowance of minutes, by plan (GitHub Free: 2,000 a month; Pro: 3,000). After that, billed per minute |
| macOS minutes | Free, like Linux | Count against the allowance at about **10 times** the Linux rate: 2,000 free minutes are about 200 macOS minutes, less than one full iOS run (about 400 macOS minutes: 3 shards of ~135, from run 51636025883) |
| Larger runners (more cores) | **Always billed**, even in a public repository | Always billed, and not covered by the allowance |
| When the allowance runs out | — | With the spending limit at $0 (the default on personal accounts), jobs stop running instead of being billed; raise the limit to keep them running |
| Running locally (`check.sh`) | Free | Free |

What this means for each job:

| Job | Public repository | Private repository |
|---|---|---|
| Android smoke (`MAESTRO_ANDROID_SMOKE`) | Free | 3 shards, each building the app: ~75–90 min a pull request from the allowance (*estimate*; one job measured ~50), about 25 a month on GitHub Free with nothing else running. The other `check.yml` jobs share the same allowance, so watch it |
| iOS smoke (`MAESTRO_IOS_SMOKE`) | Free, but macOS runners queue (5 at a time) | ~97 macOS min (measured), ~975 counted, a pull request: about 2 a month on GitHub Free. Turn it off, and run iOS by hand before a release |
| Android every flow, weekly (`MAESTRO_ANDROID_FULL_WEEKLY`) | Free | 1 shard of ~77–94 min (*estimate* from the measured shards): ~85 min a run, ~340 a month: about a sixth of GitHub Free's allowance |
| iOS every flow, weekly (`MAESTRO_IOS_FULL_WEEKLY`) | Free (1 of the 5 macOS runners) | 1 shard of ~220 min (measured 216 in run 51636025883: setup and build ~85 min, then ~129 min of flows): ~2,200 counted a run, ~8,800 a month, far more than the allowance. Turn it off |

Rules for both:

- Use standard runners only (`ubuntu-latest`, `xcode-27`), never a larger runner label, so the
  Maestro jobs are free in a public repository.
- Before making the repository private, turn off the iOS variables (and decide on Android's
  weekly run); a run started while it's public stays free.
- If the repository becomes private, check the monthly minutes used (Settings → Billing and
  plans) after the first week, and set the spending limit on purpose.

---

## 13. Keeping it up to date

- A new screen or journey adds its row to `frontend-app/.maestro/FLOWS.md` (and to the web's
  `frontend/e2e/FLOWS.md` if both apps have it), with a flow or the reason it has none.
- A change to an API's shape changes the shared builders in `frontend/e2e/data/` once, for both
  suites.
- This file's status table and section 11 change as phases land.
- The `/standards-review` checklists (`.claude/skills/standards-review/references/`) name
  `frontend-app/.maestro/`, its `FLOWS.md` and the web's `frontend/e2e/FLOWS.md` by path, and
  treat a renamed testID or label that a flow finds by as a finding unless the flows changed too.
  Moving one of those files fails the skill path check (`./check.sh scripts`, and in CI) until the
  checklists are updated.
- Commands to run the flows are in `frontend-app/TESTING.md` (done in phase 6), as `frontend/TESTING.md` has the web's.
