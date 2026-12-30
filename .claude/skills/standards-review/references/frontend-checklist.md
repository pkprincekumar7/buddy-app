# Frontend checklist (React / TypeScript / Tailwind)

1. **`cn()` for composed classNames** — no manual template-literal class concatenation.
2. **No hardcoded colors** — raw hex/`rgba(...)` values replaced with the centralized
   CSS custom-property tokens in `frontend/src/index.css`. Two documented exceptions, not violations:
   `AVATAR_TEXT_COLOR` in `frontend/src/lib/gradientColors.ts` stays a plain literal because it's baked into a
   standalone `data:image/svg+xml` document (`frontend/src/lib/avatarUtils.ts`) that has no access to the parent
   page's CSS custom properties; each growth area's `hue` in `frontend/src/lib/growthAreaData.ts` stays raw
   because it's parsed numerically by `hueToHex()` (`frontend/src/lib/lifePathwayData.ts`) and spliced into `rgba(${hue},N)` template
   strings, not read as a CSS value. Both have an explanatory comment at their definition. The
   card-brand colours in `lifepathway/StartJourneyModal.tsx` (a third party's own colours) are
   the third. Older literals elsewhere (most in `PersonalityProfile.tsx`, `LifePathway.tsx`,
   `InstagramModal.tsx`) are known debt: report them, but a new literal is the finding to lead with.
3. **Tailwind arbitrary-value spaces escaped as `_`** — a literal space inside `[...]` silently
   breaks the utility with no build or type error. Grep for this specifically:
   `grep -rnoE 'className="[^"]*-\[[^]"]* [^]"]*\][^"]*"' src` and confirm any hit is intentional
   plain text, not a broken bracket value.
4. **No duplicated class strings/markup** — repeated Tailwind combinations or markup blocks
   extracted into a shared `@layer components` class or shared component. Tailwind 4: a class
   used in `@apply` or with a variant (`hover:`, `md:`) must be an `@utility`, not an
   `@layer components` class, and any utility on the same element beats a components-layer
   class whatever its specificity — flag a component class whose state rule (`:focus`, `:hover`)
   is silently overridden by a utility on the element (e.g. shadcn `<Input>`'s `border-input`
   over `.form-input:focus`; fix by adding the state utility, `focus:border-…`).
5. **Grouped props over long flat lists** — related props (card/, invite link/, modal chrome/)
   bundled into nested objects once a component's prop surface grows large.
6. **File size / single responsibility** — large multi-concern files split into focused ones.
7. **No redundant editable surfaces** — content already edited/finalized upstream is displayed
   read-only downstream (e.g. in a share/export confirmation dialog), not re-editable in a second,
   disconnected place.
8. **React Query over hand-rolled fetch state** — `useQuery` preferred over manual
   `useState`/`useEffect`/`cancelled`-flag patterns for server data.
9. **No duplicated derived-state logic** — shared logic like viewport/media-query checks lives in
   one hook (`useMediaQuery` in `frontend/src/hooks/use-mobile.ts`), not reimplemented per component —
   `grep -rn "matchMedia" src` should only hit that hook (a `prefers-reduced-motion` check can
   use it too).
10. **Single source of truth for shared state** — every consumer of an app-wide value (a
    preference toggle, auth session) reads it from the same shared context/hook. Flag any
    component holding its own local copy with its own default and its own one-off fetch of the
    same data — it will silently drift from the real value and from toggles made elsewhere.
    (This exact bug happened with a TTS mute preference: one component kept a disconnected local
    copy defaulting to "on" and never learned about the shared toggle.)
11. **Context scope** — a Context bundles only state whose consumers legitimately need to
    re-render together; unrelated concerns split into separate contexts.
12. **Logic extracted into hooks** — data fetching/timers/refs/cancellation flags inside a large
    component moved into a dedicated custom hook.
13. **No silently swallowed errors** — failed writes/mutations never end in an empty
    `.catch(() => {})`; surface via toast and log. Known break: the clipboard copy in
    `frontend/src/pages/Connect.tsx` ("Join link copied" even when it failed). Fine: empty catches on
    `audio.play()`, the best-effort logout in `frontend/src/api/account.ts`, and the guard on `onComplete` in
    `frontend/src/components/onboarding/ConversationalOnboarding.tsx` (the page's `save` shows its own error
    and never rejects).
14. **Inert-but-real future-feature scaffolding** — if a feature (e.g. light mode) isn't ready,
    its plumbing can exist in code but must stay hidden from users: no visible toggle, no
    incomplete override block for values that don't exist yet.
15. **Accessibility** — new custom interactive elements have `role="button"` + `tabIndex={0}` +
    `onKeyDown`, or use `<button>`; every icon-only control has an `aria-label`, and a selected
    toggle in a set has `aria-pressed`; new modals build on `ui/dialog.tsx` or, for a
    confirmation, `ui/alert-dialog.tsx` (Radix) rather than a hand-rolled `role="dialog"` div with
    no focus trap/restore; an overlay not built on those wrappers renders `<ReturnFocus />`
    (`frontend/src/components/shared/ReturnFocus.tsx`) so focus goes back to its opener (or, when the opener was disabled
    while the dialog opened, focuses it on close itself, as `frontend/src/pages/Observations.tsx` does); images
    keep meaningful `alt` text; every form input has a programmatically-associated label
    (`htmlFor`/`aria-label`/`aria-labelledby`), not just a placeholder; new color pairings meet
    WCAG AA contrast; heading levels stay in document order rather than being picked for font
    size.
16. **Test coverage** — flag missing tests on new critical-path code (auth, forms writing user
    data) as a real finding, same as backend. Unit tests are Vitest (`frontend/src/**/*.test.{ts,tsx}`);
    browser tests are Playwright in `frontend/e2e/`. A change to the browser tests updates `frontend/e2e/FLOWS.md`
    in the same change; a new endpoint has a default stub in `frontend/e2e/data/scenarios.ts` (an
    unstubbed request fails the test through `api.missing`); a mock behaves like its service; the
    floor in `frontend/e2e/coverage-floor.mjs` is never lowered (`git diff e2e/coverage-floor.mjs`).
17. **Form validation consistency** — forms are hand-rolled with per-field `useState` (there is
    no `react-hook-form` or `ui/form.tsx`); a new form library is not added for one form. Error
    display stays to the two existing conventions (inline error string, or `sonner` toast) — no
    third pattern.
18. **Error boundary awareness** — new top-level providers/setup code in `App.tsx` outside
    `<AppShell />` is flagged as unprotected by the top-level boundary; a component that shouldn't
    be able to crash the whole app gets its own small class-based scoped boundary (the only
    boundary today is the top-level one in `App.tsx` — `grep -rln "ErrorBoundary" src`); new async failure paths always surface to the user (toast/inline),
    never just `console.error`.
19. **TypeScript strictness** — no new `any`, `as any`, `@ts-ignore`, or `@ts-expect-error`
    (`grep -rn ": any\|as any" src` and `grep -rn "@ts-ignore\|@ts-expect-error" src` should stay
    empty); catch-block `unknown` values are narrowed with `instanceof` (as in `apiError.ts`)
    rather than blindly cast with `as`; no non-null assertion (`!`) used to silence
    `noUncheckedIndexedAccess` — handle the `undefined` case instead.
20. **Design-system values registered in `tailwind.config.ts`, not repeated inline** — a value
    that belongs in the Tailwind theme (a font family, etc.) is added to `theme.extend` once and
    applied via `className`, not repeated as a raw `style={{...}}` value at every call site.
    `fontFamily: 'Orbitron, sans-serif'` / `'Rajdhani, sans-serif'` were both `@font-face`-declared
    in `index.css` but never added to `tailwind.config.ts`'s `theme.fontFamily` — so 84 call sites
    across 12 files repeated the raw string as an inline style instead of
    `className="font-orbitron"`/`"font-rajdhani"`. Check for a repeated non-color inline style
    value the same way item 2 checks for repeated raw colors: `grep -rn "fontFamily:" src`.
21. **Generated API clients untouched** — `frontend/src/api/generated/*.ts` is never hand-edited, and
    every service call goes through the typed clients (`frontend/src/api/services.ts`, the
    `frontend/src/api/<area>.ts` wrappers). From the repository root,
    `node scripts/sync-api-clients.mjs --check` must pass.
    **The page holds no token:** signing in and out go through `frontend/src/lib/signIn.ts`
    (page visits to the edge's `/auth/*`, never `fetch`), the account comes from
    `GET /api/v1/users/me` (`frontend/src/lib/AuthContext.tsx`), and the web app makes no call to
    the frozen `auth` client.
22. **Stage splashes** — an entry video uses `useStageSplash(delay, { childId, key })` and passes
    its `waiting` and `endSplash` to `<StageSplash waiting onReady>`, so it plays once per child
    (`frontend/src/lib/intros.ts`). No component whose hooks do work on mount (a fetch, joining a generation)
    sits inside content keyed on the splash (`key={showSplash ? 'splash' : 'content'}` in
    `LifePathway.tsx`): that block remounts when the splash ends, and the work runs twice.
23. **No dead code** — no unused component, export, type, branch or step, and no code path behind
    an empty config table or a case that cannot happen (`noUnusedLocals` catches only locals;
    grep for each new export's uses). Something removed here is removed in `frontend-app` too.
