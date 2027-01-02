# Mobile flow inventory

The checklist the Maestro flows are measured against (docs/mobile-ui-test-plan.md, section 8).
The IDs are the web suite's (`frontend/e2e/FLOWS.md`), so one journey can be compared across
the two apps. Each flow file starts with its row's ID; a row with no flow is a known gap, or
names the Jest test that covers it instead. Update this file in the same change as the flows.
`/standards-review frontend-app` flags a flow change that doesn't. Its checklist names this file by
path, so `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails if it moves until the checklist is updated.

State per platform: **pass**, **fail** (a known failure, with the reason), blank (no flow yet).
Last run 2026-12-13: iOS 26.3 (iPhone 17 simulator), Android 17 (Pixel_10 emulator); debug builds, and the Release test build for the smoke set and the last section.

Run them with `scripts/maestro.sh android|ios` (section 12 of the plan has every command).

## Scenarios (smoke)

`flows/smoke/`: one flow per scenario in `frontend/e2e/data/scenarios.ts` whose main screen is
reached from Login, as the web's `smoke.spec.ts` does, so a scenario that stops matching what
the app reads fails first. Tag `smoke`.

| Scenario | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| signedOut | the app opens on Login | `signedOut-opens-sign-in.yaml` | pass | pass |
| newParent | Home offers Start Your Journey | `newParent-home-offers-start.yaml` | pass | pass |
| everythingDone | Home offers Continue Your Journey and shows the child view news | `everythingDone-home-shows-child-view-news.yaml` | pass | pass |
| tenChildren | Home offers each of the ten children | `tenChildren-home-offers-each-child.yaml` | pass | pass |
| firstRun | the first sign-in opens the first-run step | `firstRun-opens-first-run.yaml` | | |
| childInSetup | the chat picks up with the first question | `childInSetup-chat-asks-first-question.yaml` | pass | pass |
| childDiscovered | the profile shows the personality | `childDiscovered-profile-shows-personality.yaml` | pass | pass |
| childMidway | Life Pathway opens with no plan | `childMidway-life-pathway-no-plan.yaml` | pass | pass |
| childWithPlan | Life Pathway opens | `childWithPlan-life-pathway-opens.yaml` | pass | pass |
| twoChildren | — | phase 2 (NAV-06) | | |

childInSetup, childDiscovered, childMidway and childWithPlan open a screen further in; the mobile
app has no deep links, so their flows go there from Home (`subflows/to-circles.yaml`).

## Journeys

Tagged `smoke` too: the smoke set is the scenarios above plus these.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| AUTH-01 | the country picks the location; signing in sends it with the email and password and opens Home | `auth/AUTH-01-sign-in-opens-home.yaml` | | |
| AUTH-02 | a refused sign-in (wrong password) says so and stays on Login | `auth/AUTH-02-wrong-password-says-so.yaml` | | |
| ONB-01 | adding a child saves what was entered and opens the chat | `onboarding/ONB-01-new-child-opens-chat.yaml` | pass | pass |
| ONB-04 / ONB-06 | the chat's seven answers are saved once, then the journey's orb opens | `onboarding/ONB-04-chat-answers-saved-once.yaml` | pass | pass |
| NAV-01 | Home's orb opens the six circles | `nav/NAV-01-home-orb-circles.yaml` | pass | pass |
| KID-01 | the child view opens its hub; Discover shows the superpowers | `kids/KID-01-child-view-hub.yaml` | pass | pass |

## Navigation and child view (full suite)

Phase 2. Not tagged `smoke`: `MAESTRO_SUITE=full` runs them.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| NAV-02 | each circle opens its page, naming the child opposite Back; Back returns to the circles | `nav/NAV-02-circles-open-their-pages.yaml` | pass | pass |
| NAV-03 | with only Discover done, Grow is open and Transform, Release and Connect are locked; a tap on one does nothing | `nav/NAV-03-locked-circle-stays.yaml` | pass | pass |
| NAV-04 | Start Again asks first; Cancel deletes nothing | `nav/NAV-04-start-again-cancel-keeps.yaml` | pass | pass |
| NAV-04 | the header's Start Over asks first; Cancel deletes nothing | `nav/NAV-04-start-over-cancel-keeps.yaml` | pass | pass |
| NAV-04 | Start Again confirmed deletes the child and goes Home | `nav/NAV-04-start-again-confirmed-deletes.yaml` | pass | pass |
| NAV-05 | the profile menu opens and closes (a tap outside); Account settings, Home, Sign out | `nav/NAV-05-profile-menu.yaml` | pass | pass |
| NAV-06 | a finished child opens their child view; a child in setup their profile form | `nav/NAV-06-child-rows-open-their-pages.yaml` | pass | pass |
| NAV-06 | the pencil opens the form filled in, with See chat answers; × asks first, Cancel deletes nothing | `nav/NAV-06-pencil-and-delete.yaml` | pass | pass |
| NAV-07 | child view: each circle and Back to home; Back to parent view opens the journey with Start Over | `nav/NAV-07-child-view-circles.yaml` | pass | pass |
| KID-03 | Discover's Order game to a win; Done closes it; slower than the best, nothing saved | `kids/KID-03-order-game-won.yaml` | pass | pass |
| KID-06 | I did it today logs the next quest once | `kids/KID-06-quest-logged-once.yaml` | pass | pass |
| KID-07 | a mood and a note saved once (the note trimmed), then thanked | `kids/KID-07-mood-saved-once.yaml` | pass | pass |
| KID-08 | a win picked, Show my grown-up sends it once and says so | `kids/KID-08-show-my-grown-up.yaml` | pass | pass |

Not device flows (the web suite or Jest covers them): NAV-08 (the header during the warp and
videos), NAV-09 and NAV-10 (web URLs; the app has no deep links), KID-09 (Read to me: speech is
stubbed on the web; on a device it would speak), KID-10 (entry videos: `lib/intros.ts`, unit
tested). Discover's other games to their end (KID-03 beyond Order, above) and each Grow game
(KID-04, KID-05) stay with the web suite: the games share their code, and Focus's moving light
is too quick for Maestro's find-then-tap.

## Writes (full suite)

Phase 3. Each write is checked against what the app sent (`scripts/stand-in.js`, `sent`). Not
tagged `smoke`.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| ONB-01 | Continue on an empty form names each missing field; age 26 refused; nothing sent | `onboarding/ONB-01-missing-fields-named.yaml` | pass | pass |
| ONB-03 | a finished child's form, Save changes sends it once and goes back; the chat untouched | `onboarding/ONB-03-edit-saves-changes.yaml` | pass | pass |
| GRW-01 | the six areas, the done one marked; an area's sheet opens and × closes it | `grow/GRW-01-map-and-sheet.yaml` | pass | pass |
| GRW-02 / GRW-04 | five answers saved once on Finish; recommendations generated and shown; the area then done | `grow/GRW-02-reflection-saved-once.yaml` | pass | pass |
| TRN-02 / TRN-03 | three steps (Continue waits, a chip answers), Start free month; the ask saved, the plan built while Subscription active waits | `transform/TRN-02-start-journey-builds-plan.yaml` | pass | pass |
| TRN-04 / TRN-07 | Log today counts a day and saves it once, on the current version | `transform/TRN-04-log-a-day-saved-once.yaml` | pass | pass |
| TRN-05 | with a plan, the popup opens on the dashboard; Done for now; nothing generated | `transform/TRN-05-plan-opens-dashboard.yaml` | pass | pass |
| REL-02 | two patterns (one un-watched first) and a span; Start tracking saves them once | `release/REL-02-watch-patterns-saved.yaml` | pass | pass |
| ALL-06 | AI content labelled; Report, a reason, Send report sends one report | `release/ALL-06-report-ai-content.yaml` | pass | pass |
| CON-01 / CON-03 | the child's own wins listed; one tapped loads the card; the visit recorded once | `connect/CON-01-wins-load-the-card.yaml` | pass | pass |
| CON-02 | WhatsApp: the card and join link, a second chat, Send names both, Done closes | `connect/CON-02-whatsapp-share.yaml` | pass | pass |
| ACC-01 | Save waits for a change, then sends only what changed | `account/ACC-01-save-sends-only-changes.yaml` | pass | pass |
| ACC-01 | an emptied first name is asked for; nothing sent | `account/ACC-01-first-name-required.yaml` | pass | pass |
| ACC-02 | the header's voice toggle saves the preference once | `account/ACC-02-voice-preference-saved.yaml` | pass | pass |
| ACC-03 | Sign out of all devices asks first, then signs out everywhere, once | `account/ACC-03-sign-out-everywhere.yaml` | | |
| ACC-04 | Delete account: another email keeps it off; the account's (any case, trimmed) deletes once and signs out | `account/ACC-04-delete-account.yaml` | | |
| ACC-05 | a child's × asks first; Yes, delete sends it once; Home then has one child | `account/ACC-05-delete-a-child.yaml` | pass | pass |
| ACC-06 | changing the sign-in email sends a code to the new address, then checks it; the new email is shown | `account/ACC-06-change-email.yaml` | | |
| ACC-07 | Download my data fetches the export once and offers it as a `.json` file through the share sheet | `account/ACC-07-download-my-data.yaml` | | |
| ACC-08 | withdrawing consent for the children's data asks first; Cancel sends nothing | `account/ACC-08-withdraw-cancel-sends-nothing.yaml` | pass | |
| ACC-08 | Withdraw consent sends it once and opens the first-run step | `account/ACC-08-withdraw-child-data.yaml` | pass | |
| ACC-12 | Withdraw permission to use AI sends it once, deletes nothing, and opens the first-run step | `account/ACC-12-withdraw-ai-processing.yaml` | pass | pass |
| ACC-13 | Questions and complaints shows the contact person and the 30-day grievance period | `account/ACC-13-contact-and-grievance-period.yaml` | pass | pass |
| ACC-10 | the email code at sign-in turns on and off (`PUT /users/me/mfa`, each sent once); Add a passkey opens managed login, which the test build hasn't, so it's checked in dev | `account/ACC-10-email-code-at-sign-in.yaml` | pass | |
| ACC-14 | an authenticator app is set up (the key shown, the first code sent once) and removed; Open in authenticator app is Jest's (`src/__tests__/accountSections.test.tsx`), since the test device has no authenticator app | `account/ACC-14-authenticator-app.yaml` | | |
| ACC-11 | Home's prompt to add a passkey: no flow, since the test build has no managed login and never shows it (Jest: `src/__tests__/passkeyPrompt.test.tsx`; checked in dev) | — | | |

Not device flows: ONB-02 (a photo: the picker is the OS's), ONB-05 (voice: the microphone),
ONB-07 and ONB-08 (no writes; the web suite and Jest), the failed-save and Try again cases
(phase 4), REL-03 (the moods are dated 2026-11-15 in the web data, and the device's clock
can't be fixed, so the last 14 days are empty), TRN-01 and TRN-06 (reads), Instagram and
Twitter shares (the same modal code as WhatsApp), and each Cancel after a confirm (NAV-04
covers the pattern; a second dialog in one flow isn't reachable on iOS, plan section 11).

## States (full suite)

Phase 4. The stand-in fails, holds or drops a request (`scripts/stand-in.js`: `fail` with
`TIMES`, `slow`, `offline`). A page's query retries once on its own, so Home's and Account
settings' errors need two failures. Not tagged `smoke`.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| ALL-03 | Home's children fail: it says so (not Start Your Journey); Try again loads them | `states/ALL-03-home-fails-then-loads.yaml` | pass | pass |
| ALL-03 | Grow's areas fail: it says so; Try again loads them | `states/ALL-03-grow-fails-then-loads.yaml` | pass | pass |
| ALL-03 | Account settings' profile fails: Try again, not the form; Try again loads it | `states/ALL-03-account-fails-then-loads.yaml` | pass | pass |
| ALL-03 | a circle answered `circle_locked` goes back to the journey | `states/ALL-03-locked-circle-back-to-journey.yaml` | pass | pass |
| ALL-03 | a child answered `child_not_found` goes Home | `states/ALL-03-gone-child-goes-home.yaml` | pass | pass |
| ALL-03 | a slow page shows the loader (`page-loader`), then the page | `states/ALL-03-slow-page-shows-loader.yaml` | pass | pass |
| ALL-03 | offline (every request dropped), the page says it can't load; back online, Try again loads it | `states/ALL-03-offline-then-back.yaml` | pass | pass |

Not device flows: ALL-01 (sideways scrolling at three widths), ALL-02 (axe), ALL-04 (keyboard
focus) and ALL-05 (console errors) are the web's; each other page's error (the journey, the
profile, the chat, child view's circles) is the web suite's `states/errors.spec.ts`, and the
mobile pages share the same pattern as the three here.

## Sign-in and the first-run step (full suite)

Phase 5; rewritten for Amazon Cognito (docs/cognito-auth-plan.md, phase 2d). Not tagged `smoke`
(AUTH-01's and AUTH-02's sign-in flows are in the smoke set above). The test build signs in with
the dev-only password form (`LOCAL_SIGNIN=1`, `.env.e2e`) against the stand-in's `/auth/*`, as
the local stack's sign-in answers; release builds use managed login, which no flow drives.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| AUTH-01 | after signing out, Login remembers the country; "Signed up in another region?" shows the picker again | `auth/AUTH-01-country-remembered.yaml` | pass | |
| AUTH-03 | the first-run step: only the location's countries, each statement asked for, then the AI permission on its own screen, the step sent as entered, one refresh, then Home | `auth/AUTH-03-first-run-opens-home.yaml` | | |
| AUTH-05 | an expired token is refreshed once, silently, and the request sent again | `auth/AUTH-05-expired-token-refreshed.yaml` | | |
| AUTH-06 | mid-use, a refused refresh signs out to Login | `auth/AUTH-06-refused-refresh-signs-out.yaml` | | |
| AUTH-06 | a refresh the sign-in can't make (503) keeps the session: the page's load fails, not Login, and Try again loads it | `auth/AUTH-06-refresh-unavailable-keeps-session.yaml` | pass | |

Not device flows: AUTH-02's cancelled managed login and the unknown region (their messages are
unit tested, `src/__tests__/signIn.test.ts`), AUTH-03's `403 onboarding_required` coming back
(`src/__tests__/services.test.ts`, `AuthContext.test.tsx`), AUTH-04 (web URLs: the app's URL scheme
only brings managed login back to it, it opens no screen from a link), AUTH-07 (Sign out is NAV-05 and AUTH-01's remembered country; a second account's
cache is the web suite's) and AUTH-08 (the app has no Admin screen at all).

## Generations, Discover and the powers (full suite)

Added 2026-12-13, after the phase 6 review found these rows with neither a flow nor a reason.
Each generation is a job the page starts and polls (2 s apart, in real time), as the web's
`states/polling.spec.ts` does. Not tagged `smoke`.

| ID | Checks | Flow | iOS | Android |
|---|---|---|---|---|
| DIS-01 | while the personality generates the orb says so (Preparing Asha's profile) and keeps polling; once the job completes it opens | `discover/DIS-01-personality-generates-then-opens.yaml` | pass | pass |
| DIS-01 | a failed personality says so and starts nothing; Try again generates it once, and the orb opens | `discover/DIS-01-failed-personality-try-again.yaml` | pass | pass |
| DIS-02 | opening Discover the first time records it once (`viewed`); the results' sections; Replay the reveal; Explore Grow opens Grow | `discover/DIS-02-profile-results.yaml` | pass | pass |
| DIS-03 | the seven powers, in child view (the parent's profile shows the personality, not the powers) | `kids/KID-02-power-flips-once.yaml` | pass | pass |
| GRW-03 | an area with no questions generates them on opening, once, for that area, then shows the first | `grow/GRW-03-area-questions-generate.yaml` | pass | pass |
| GRW-03 | a failed generation says so; Try again runs it again and the first question shows | `grow/GRW-03-failed-questions-try-again.yaml` | pass | pass |
| REL-01 | with none yet, Release starts a generation once; after two polls the observations show | `release/REL-01-observations-generate-then-show.yaml` | pass | pass |
| REL-01 | a failed generation shows nothing; Try again runs it again and they show | `release/REL-01-failed-generation-try-again.yaml` | pass | pass |
| REL-01 | a busy status check (429) isn't a failure: the app checks again and they show, from one generation | `release/REL-01-busy-check-waits.yaml` | pass | pass |
| REL-01 | a generation that never finishes is given up at the deadline (45 s in the test build, `POLL_TIMEOUT_MS`): Try again, nothing shown | `release/REL-01-gives-up-at-deadline.yaml` | pass | pass |
| KID-02 | the seven powers, none opened; opening one opens its game and flips it once (a second open sends nothing) | `kids/KID-02-power-flips-once.yaml` | pass | pass |
| KID-02 | with six opened Grow is locked; the seventh earns the badge, and Grow opens | `kids/KID-02-seventh-power-opens-grow.yaml` | pass | pass |

Not device flows: REL-01's 5 minutes exactly (Maestro has no fake clock, so the test build gives
up at 45 s; the 5 minutes is pinned in Jest, `pollTimeout.test.ts`, and the deadline logic in
`polling.test.ts`). DIS-02's WhatsApp and Instagram share buttons (they open WhatsApp or the OS
share sheet, outside the app; Jest, `profileShare.test.ts`, checks the wa.me link and the
share text).
