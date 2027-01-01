# frontend — Coding Standards

React 19 + Vite + TypeScript + Tailwind CSS 4 + shadcn/radix-ui + `@tanstack/react-query` +
`react-router` + `framer-motion` + `next-themes`, on Node 22. `../frontend-app` is a React Native
port of this app, kept feature-for-feature in sync: a change here is carried over there (see
`../frontend-app/CLAUDE.md`). These are the standards to follow when writing or editing code in
this directory. They were distilled from an explicit best-practices review of this codebase; see
`.claude/skills/standards-review/SKILL.md` (at the repo root) for the on-demand audit that checks
a file against this same list.

## Tailwind & styling

- Use `cn()` (from `@/lib/utils`) for conditional/composed `className` strings — never manual
  template-literal concatenation (`` `foo ${bar ? 'a' : 'b'}` ``).
- Never hardcode raw color values (hex, `rgba(...)`) inline. Use the centralized CSS
  custom-property tokens declared in `src/index.css` (e.g. `rgb(var(--constellation-gold-rgb))`)
  so a future palette or theme change is a one-file edit, not a repo-wide search. Older files
  still hold literals (most in `PersonalityProfile.tsx`, `LifePathway.tsx` and
  `InstagramModal.tsx`): that's debt, not a pattern to copy. The exceptions are the third-party
  card-brand colours in `lifepathway/StartJourneyModal.tsx`, and the two the standards-review
  checklist documents (`AVATAR_TEXT_COLOR`, each growth area's `hue`).
- Tailwind arbitrary-value brackets (`className="border-[...]"`) **cannot contain a literal
  space** — escape it as `_` (e.g. `border-[rgb(var(--x-rgb)_/_.2)]`). A raw space silently
  splits the class into invalid tokens with no build-time or type-time error — this has caused a
  real, hard-to-spot bug here before.
- Tailwind only generates classes found in `index.html` and the `.ts`/`.tsx` files under `src/`
  (`tailwind.config.ts`'s `content`; `index.css` turns off automatic detection with
  `source(none)`). A class name written anywhere else, such as a new `.js` or `.json` file, gets
  no CSS: keep class names in those files, or add the path to `content`.
- When the same combination of Tailwind classes (or the same block of markup) repeats across a
  file or multiple files, extract it into a shared `@layer components` class (see `.card-surface`
  in `index.css`) or a shared component — don't copy-paste it. Tailwind 4 caveats: an
  `@layer components` class can't be used in `@apply` or with variants (`hover:`, `md:`) — make
  it an `@utility` for that — and any utility on the same element beats it whatever the
  specificity (utilities outrank the components layer), so add the state's utility too (e.g.
  `focus:border-…` next to `.form-input` on a shadcn `<Input>`).
- A value that belongs in Tailwind's theme (a font family, etc.) is registered once in
  `tailwind.config.ts`'s `theme.extend` and applied via `className`, not repeated as a raw inline
  `style={{...}}` value at every call site. `fontFamily: 'Orbitron, sans-serif'` /
  `'Rajdhani, sans-serif'` were `@font-face`-declared in `index.css` but never added to
  `tailwind.config.ts`, so the raw string got repeated as an inline style 84 times across 12 files
  before `fontFamily: { orbitron: [...], rajdhani: [...] }` was added and every site converted to
  `className="font-orbitron"`/`"font-rajdhani"`.

## Components & props

- Once a component's prop list grows large and prop names naturally cluster (e.g. everything
  about "the card", "the invite link", "modal chrome"), group them into nested objects instead of
  a long flat list of individually-named props.
- Once a page or component file grows very large or covers multiple unrelated concerns, split it
  into smaller, focused files (see the `Connect.tsx` → `components/connect/*` split).
- Avoid redundant editable surfaces for the same content: once something has been edited/finalized
  at one step in a flow, a later step that only needs to *display* it for confirmation (e.g. a
  share/export dialog) should render it read-only, not offer a second, disconnected place to edit
  the same text.

## Data & state

- Prefer `@tanstack/react-query`'s `useQuery` over hand-rolled `useState` + `useEffect` + a manual
  `cancelled`-flag fetch pattern — it handles request cancellation/races and caching for you.
- Don't reimplement the same derived-state logic (e.g. a viewport/media-query check) separately in
  multiple components — extract one shared hook (`useMediaQuery`) and use it everywhere.
- When a value is meant to be shared app-wide (a user preference/toggle, auth session, etc.),
  every consumer must read it from the same shared context/hook. Never let a component keep its
  own disconnected local copy with its own default and its own one-off fetch — it will silently
  drift out of sync with the real value and with any toggle made elsewhere in the app.
- A React Context should only bundle state whose consumers legitimately need to re-render
  together. Split unrelated concerns into separate contexts (e.g. auth session vs. a TTS toggle)
  rather than growing one context to cover everything.
- Business/data logic embedded in a large component (data fetching, timers, refs, cancellation
  flags) should be extracted into a dedicated custom hook.
- Never silently swallow a failed write/mutation with an empty `.catch(() => {})` — surface it to
  the user (toast) and log it. One still breaks this and is debt, not an example: the clipboard
  copy in `pages/Connect.tsx`, which says "Join link copied" even when the copy failed. Empty
  catches that are fine: on `audio.play()`, the best-effort logout in `api/account.ts`, and the
  guard on `onComplete` in `components/onboarding/ConversationalOnboarding.tsx` (the page's
  `save` shows its own error and never rejects).

## API clients

- Each backend service has a typed `openapi-fetch` client in `src/api/services.ts`, typed by
  `src/api/generated/<service>.ts`. Those files are generated from `backend/openapi/*.json` by
  `node scripts/sync-api-clients.mjs` (run from the repository root; it writes both apps). Never
  edit them by hand: when a service spec changes, rerun the script. CI runs it with `--check`
  and fails on a stale file.
- Service calls are wrapped per area in `src/api/<area>.ts` (`children`, `grow`, `transform`…),
  which pages and hooks import; an error response becomes an `ApiError` (`src/api/errors.ts`)
  whose `code` is the service's `detail.code`.
- **The page never holds a token** (`docs/cognito-auth-plan.md` 5.1). Signing in and out are page
  visits to the edge's `/auth/*` (`src/lib/signIn.ts`: a full-page `GET /auth/signin?location=`, a
  form `POST /auth/signout`), never `fetch` calls; who is signed in comes from
  `GET /api/v1/users/me` (`src/lib/AuthContext.tsx`); a 401 gets one `POST /auth/refresh` and a
  retry (`src/api/client.ts`, `serviceFetch` in `src/api/services.ts`). There is no `auth`
  client: that service is deleted (`docs/cognito-auth-plan.md` phase 2a).

## Routing

`src/pages.config.ts`'s `PAGES` map gives each main page its route (`/<Name>`, lazy-loaded) inside
the layout. Everything else is declared by hand in `src/App.tsx`: `/`, each page's
`/<Name>/:childId` route (`/Onboarding`, `/ConversationalOnboarding`, `/PersonalityJourney` and its
`/DimensionCircles`, `/PersonalityProfile`, `/LifePathway`, `/Observations`, `/Connect`),
`/Kids/:childId/:area` (the lazy `KidsMode`), `/GrowthAreas/:childId` and the redirects from its old
`Activity`, `Game` and `GreatInsights` sub-routes, and `/Login` (the sign-in screen). An account
whose first-run step isn't done sees only `pages/FirstRun.tsx`, whatever the route. There are no
admin routes (`docs/cognito-auth-plan.md` 4.10). Look in both places before adding or renaming a
route.

## Stage splashes and intros

- An entry video ("intro") plays once per child, on any device. `lib/intros.ts` reads and saves
  which intros are done through the children service (`GET /api/v1/children/{id}/intros`,
  `POST …/intros/{key}`), keeps a copy for this tab in sessionStorage (`lib/seenThisSession.ts`),
  and sends a failed save again the next time that child's intros are read. The keys are
  `circles`, `grow`, `transform`, `kids_grow`, `kids_transform`, `discover` and `kids_discover`
  (`IntroKey` in `api/children.ts`).
- Use `useStageSplash(delay, { childId, key })`, which returns `[show, endSplash, waiting]`, with
  `<StageSplash waiting={waiting} onReady={endSplash} …>`. `onReady` says how the splash ended
  (`SplashEnd`): `ended` or `skipped` is saved on the server, `failed` (the video wouldn't load)
  only in this tab, and `blocked` (autoplay refused) or a page left part-way not at all. While
  `waiting`, only the backdrop shows. The Skip button appears 1 s after the video starts.
- `PersonalityJourney`'s circles entrance (`.journey-hub-in`) is the `circles` intro: it also
  plays once per child.
- Don't put a component whose hooks do work on mount inside content keyed on the splash.
  `LifePathway` renders its content with `key={showSplash ? 'splash' : 'content'}`, so that block
  remounts when the splash ends; `StartJourneyModal` (whose `useNinetyDayPlan` joins running
  generations on mount) once sat inside it, mounted twice and started every generation twice.
  It now sits outside the keyed block — keep stateful work there too.

## Dead code

- Remove a component, export, type or branch once nothing uses it; `noUnusedLocals` only
  catches locals, not unused exports. Recent removals in both apps: the `StartOverButton`
  component (only `ConfirmModal` remains in that file), `slideUp`, `AREA_ORDER`, unused types,
  and the chat's phase splash, which ran behind an empty `PHASE_SPLASHES` table, with checks
  and a `'final'` step type that could never be reached. Don't add a code path behind an empty
  config table "for later"; add it with the first real entry. A removal is made in both apps.

## Theming

- If a feature anticipates something not ready yet (e.g. light mode, before colors are
  finalized), the plumbing can exist in code — provider wired, tokens structured for it — but
  must stay inert and hidden from users: no visible toggle, and no incomplete `.class` override
  block for values that don't exist yet.

## Accessibility

- Custom non-native interactive elements consistently pair `role="button"` + `tabIndex={0}` + an
  `onKeyDown` handler for Enter/Space (see `InstagramModal.tsx`, `TwitterModal.tsx`,
  `AccomplishmentCards.tsx`, `Observations.tsx`, `Connect.tsx`). Never add a clickable `div`/`span`
  without all three — or use a native `<button>` instead, which needs none of them.
- Prefer the existing Radix wrappers for any new modal/dialog — `src/components/ui/dialog.tsx`
  (used by `lifepathway/StartJourneyModal.tsx`, `connect/shared.tsx`)
  or, for a confirmation, `ui/alert-dialog.tsx` (used by `ConfirmModal` in
  `shared/StartOverButton.tsx`, by `AccountSettings.tsx` and by `account/DataSection.tsx`). They
  give Escape, focus trap and focus return for free. The remaining overlays (`GrowthAreaSheet.tsx`,
  `kids/GameDialog.tsx`, `Layout.tsx`'s profile panel) are hand-rolled with a manual `keydown`
  listener for Escape and no focus trap, as is Observations' "Tracking started" overlay
  (`pages/Observations.tsx`). Don't add another hand-rolled modal — build new ones on the Radix
  wrappers instead of copying the hand-rolled pattern.
- Focus goes back to the opener when a dialog closes through `shared/ReturnFocus.tsx`, which
  `ui/dialog.tsx` and `ui/alert-dialog.tsx` already render (Radix only does it for its own
  Trigger, and most dialogs here open from state). An overlay that isn't built on those wrappers
  renders `<ReturnFocus />` inside itself, as `GrowthAreaSheet`, `GameDialog`, `Layout` and
  `connect/shared.tsx` do. When the opener can't hold focus while the dialog opens (a button
  disabled while it saves), give focus back to it on close yourself, as Observations does with
  Start tracking.
- Every icon-only control needs an accessible name: `aria-label` on the `<button>` (the
  dashboard's minus button, "Remove one from {label}", as on mobile; the Instagram backdrop swatches, "Backdrop N").
  A toggle in a set also says which one is selected with `aria-pressed`.
- Images already carry meaningful `alt` text everywhere they appear in this codebase — keep that
  up for any new `<img>`.
- Every form input needs a programmatically-associated label — `<label htmlFor="id">` matching
  the input's `id`, or `aria-labelledby`/`aria-label` when a visible `<label>` isn't used. A
  placeholder alone is not a label (it disappears on input and isn't reliably announced by screen
  readers). Check this explicitly on any new form field, not just the existing hand-rolled forms
  in `Login.tsx`/`FirstRun.tsx`/onboarding.
- Don't introduce a new text/background color pairing without checking contrast against WCAG AA
  (4.5:1 for normal text, 3:1 for large text) — this matters especially for anything using the
  custom CSS-variable color tokens in `src/index.css` at partial opacity, since a token that reads
  fine at full opacity can fail contrast once alpha is reduced.
- Keep heading levels (`<h1>`–`<h6>`) in document order per page/section — don't pick a heading
  level for its font size. Use Tailwind classes for visual sizing and reserve the heading tag
  itself for actual document structure.

## Testing

`TESTING.md` explains how to run everything; `docs/web-ui-test-plan.md` (at the repo root) is
the plan behind it.

- **Unit and component tests**: Vitest + Testing Library in jsdom (`vitest.config.ts`, setup in
  `src/test/setup.ts`), files next to the code as `src/**/*.test.{ts,tsx}`. No server, no API.
- **Browser tests**: Playwright in `e2e/` (`playwright.config.ts`), against a stubbed API.
  - Every new or changed test updates `e2e/FLOWS.md` in the same change. Test titles start with
    the row's ID (`test('NAV-03 …')`).
  - The stubbed API (`e2e/fixtures.ts`) fails a test on any request that has no stub
    (`api.missing`). A new endpoint needs a default answer in every scenario in
    `e2e/data/scenarios.ts`, not only in the test that exercises it.
  - Mocks behave like the service. The transform mock (`e2e/data/transform.ts`) replaces each
    map field sent in a save whole and leaves a plan created by a job at version 0, as the
    service does; a mock that is kinder than the service hides real bugs.
  - Use the existing helpers rather than new ones: `stubMedia`, `spoken`,
    `stubSpeechRecognition`, `axe` and others in `e2e/helpers/page.ts`; `holdVideos` in
    `e2e/nav.spec.ts` for a stage video that must not end yet.
  - The coverage floor in `e2e/coverage-floor.mjs` (93% of lines in `src/`) is a ratchet: raise
    it when coverage rises, never lower it to make a change pass — add the tests instead.
  - Run with `SLOWMO=0` (the local default pauses 800 ms per step). On a loaded machine, use
    `--workers=4`; timeouts there are load, not failures, so rerun before debugging them.
- Flag missing tests on new critical-path code (auth, forms that write user data, limits) as a
  real finding, the same way the backend checklist does.

## Form validation

- There is no form library: `react-hook-form` is not a dependency and there is no `ui/form.tsx`.
  `zod` is used only for env-var validation in `src/lib/env.ts`. Every form (`Login.tsx`,
  `FirstRun.tsx`, `account/EmailSection.tsx`, `ChildProfileStep.tsx`, `Observations.tsx`) is
  hand-rolled with per-field `useState`, and the mobile app ports them the same way. Adding a
  form library is a decision for both apps, not one form.
- Surface validation/submission errors via the existing conventions only: an inline `error` string
  near the field for form-level errors (as in `Login.tsx`), or a `sonner` `toast.error(...)` for
  request-level failures. Don't introduce a third error-display pattern.

## Error boundaries & async error handling

- A top-level class-based Error Boundary in `src/App.tsx` wraps `<AppShell />` and renders a
  friendly fallback with a retry button on any render-time throw. A throw outside that boundary
  (in `AppThemeProvider`, `QueryClientProvider`, `Router`, `AuthProvider`, `ViewModeProvider`,
  `TtsProvider`, `AmbientAudioProvider`, `NavigationTracker`, `ScrollToTop` or the toaster in
  `App.tsx`) is
  **not** caught and will hard-crash the whole app. Be aware of this boundary when
  adding new top-level providers or setup code — don't assume everything above `<AppShell />` is
  protected.
- For a component/page whose crash shouldn't take down the whole app (an isolated modal or
  widget), wrap just that region in its own small class-based Error Boundary — a scoped boundary
  around just that region — rather than relying solely on the top-level one.
- Error Boundaries never catch promise rejections/async errors — those must be handled
  per-call-site with `try/catch` and surfaced via `toast.error(...)` or inline error state (see
  Form validation above). Don't let a new async failure path only get `console.error`'d with no
  user-facing surfacing — always surface something to the user, not just log.

## TypeScript strictness

- `tsconfig.app.json` is intentionally strict (`strict`, `noImplicitAny`, `strictNullChecks`,
  `noUnusedLocals`/`noUnusedParameters`, `noFallthroughCasesInSwitch`, and
  `noUncheckedIndexedAccess`), and there are currently zero `: any`, `as any`, `@ts-ignore`, or
  `@ts-expect-error` occurrences anywhere in `src`. Keep it that way — never reach for `any` or a
  ts-ignore/expect-error comment as a shortcut past a type error; fix the underlying type instead.
- Catch blocks type their variable as `unknown` under `strict`, but most existing call sites
  blindly cast it (`e as Error | undefined`, `e as { status?: number; detail?: unknown }`, etc. —
  see `AccountSettings.tsx` and the `httpErrorMessage(err as Error, …)`
  calls in the hooks) instead of narrowing with a runtime check. Prefer the
  `instanceof ApiError` pattern (`ApiError` in `src/api/errors.ts`, narrowed as in
  `src/lib/apiError.ts` and `src/api/*.ts`) over an unchecked `as` cast on an `unknown` catch
  variable or on loosely-typed API payloads/`location.state`.
- With `noUncheckedIndexedAccess` on, array/object index access is typed as possibly `undefined` —
  don't reach for the non-null assertion operator (`!`) to silence that; it's the same unsafe
  escape hatch as `as any` with a different spelling; handle the `undefined` case (optional
  chaining, a default, or an explicit check) instead.

## Commands

```
npm run dev                 # vite
npm run lint                # eslint (lint:fix to fix)
npm run typecheck           # tsc 7: app, vite/node config, e2e, ../frontend-app/e2e-stand-in
npm test                    # vitest (test:watch to watch)
SLOWMO=0 npm run test:e2e   # playwright, full speed
npm run test:e2e:ci         # playwright with coverage, then the floor check (as CI)
npm run test:e2e:shard      # one CI shard's raw coverage; test:e2e:merge joins the shards
npm run build               # then npm run preview to serve the build
node ../scripts/sync-api-clients.mjs   # regenerate src/api/generated in both apps
```

The repo's pre-commit hook (`frontend/.husky/pre-commit`, installed by `npm install`) runs
lint-staged when anything under `frontend/src/` is staged: `eslint --fix --max-warnings 0
--no-warn-ignored`, then `prettier --write`, on `.ts`/`.tsx`, and `prettier --write` on `.css`. A
warning blocks the commit, so fix it rather than skipping the hook (`--no-warn-ignored` keeps a
staged file ESLint ignores, `src/components/ui/**` or `src/api/generated/**`, from counting as
one). (The same hook runs ruff on staged backend files.)

Two TypeScripts are installed, as TypeScript 7's release notes recommend: `tsc` is TypeScript 7
(`@typescript/native` → `typescript@7`), and the package `typescript` is TypeScript 6.0
(`@typescript/typescript6`, binary `tsc6`). typescript-eslint (typed linting) and openapi-typescript
(`sync-api-clients.mjs`) load `typescript` for the TypeScript 6 compiler API, which TypeScript 7
doesn't have (7.1's own API is new and unstable). The `overrides` entry lets openapi-typescript,
which asks for TypeScript 5, use 6.0. Once both support TypeScript 7 (typescript-eslint#10940),
drop the 6.0 alias and that `overrides` entry together. TypeScript 7 removed `baseUrl`: `paths`
are relative to the tsconfig.

In the editor, `node_modules/typescript/lib` has no `tsserver.js`, so VS Code's "Use Workspace
Version" finds nothing there and keeps its bundled TypeScript. For the project's 6.0, point
`typescript.tsdk` at `frontend/node_modules/@typescript/old/lib` (an internal folder of
`@typescript/typescript6`: check it's still there after upgrading that package); for 7, install
Microsoft's TypeScript 7 extension (`TypeScriptTeam.native-preview`).

## The Claude skills

- **The audit's checklist is `.claude/skills/standards-review/references/frontend-checklist.md`.**
  A rule changed here changes it too, and so does renaming, moving or removing a file it names.
  `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) only sees full paths
  (`frontend/src/components/shared/ReturnFocus.tsx`); it skips short ones such as
  `src/api/services.ts`, since they could belong to either app. Write new references in full.
