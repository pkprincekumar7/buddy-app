# `check.yml` and `maestro.yml`: what CI runs, and when

[`check.yml`](../.github/workflows/check.yml) is the code quality gate: every pull request into `main` or `develop`, and
every push to `main`, goes through it. [`maestro.yml`](../.github/workflows/maestro.yml) runs the
mobile app's device flows; `check.yml` calls it for the smoke sets, and it runs every flow by
hand or weekly. This page is the reference for their triggers, jobs, order, variables and times.
To run the same checks locally, see [check-sh.md](check-sh.md). What each step checks, in
detail, is in [ci-cd.md](ci-cd.md).

## When they run

| Event | `check.yml` | `maestro.yml` |
|---|---|---|
| Pull request into `main` or `develop` | yes | its smoke jobs, through `check.yml`, when their variables are on |
| Push to `main` | yes | the same |
| Push to `develop` (or any other branch) | **no**: open a pull request | no |
| Monday 03:23 UTC (`check.yml`) / 04:00 UTC (`maestro.yml`) | yes, on `main` | every flow, per platform, when its `FULL_WEEKLY` variable is on |
| Manual (Actions → workflow → Run workflow) | yes, any branch | yes: pick `platform` (both, android, ios) and `suite` (full, smoke) |

- **A newer run cancels an older one of the same kind.** `check.yml`'s concurrency group is the
  workflow, the event and the pull request number (the branch for a push, scheduled or manual
  run), with `cancel-in-progress`. A pull request never cancels `main`'s push run, even when its
  source branch is `main`.
- **The default branch decides** what can be started by hand and what runs on a schedule:
  GitHub offers Run workflow, and runs a schedule, only for workflows in `main`, and a scheduled
  run uses `main`'s code. A pull request runs its own copy of both files, so a change to them is
  tested on the pull request before it reaches `main`.
- **The other workflows** (deploys, Terraform, drift, the APK and IPA builds) never run on a
  push or pull request: by hand, or drift on its own schedule ([ci-cd.md](ci-cd.md)).

## `check.yml`'s jobs

| Job | Needs | Runs on | Timeout (min) | Runs when |
|---|---|---|---|---|
| Backend Lint | — | `ubuntu-latest` | 15 | always |
| Backend Service List | — | `ubuntu-latest` | 5 | always |
| Backend Tests | Backend Lint | `ubuntu-latest` | 15 | always |
| Backend Service (one per service, matrix) | Backend Lint, Backend Service List | `ubuntu-latest` | 15 | when there are services |
| Backend Services (the matrix's summary) | Backend Service List, Backend Service | `ubuntu-latest` | 5 | always (`always()`) |
| Frontend Lint | — | `ubuntu-latest` | 20 | always |
| Frontend Tests (Vitest) | Frontend Lint | `ubuntu-latest` | 15 | always |
| Frontend Browser Tests, shards 1–4 (matrix) | — | `ubuntu-latest` | 25 | always |
| Frontend Browser Tests (Playwright, the shards' summary) | the four shards | `ubuntu-latest` | 10 | unless cancelled |
| Frontend App Lint | — | `ubuntu-latest` | 20 | always |
| Frontend App Tests (Jest) | Frontend App Lint | `ubuntu-latest` | 15 | always |
| **Maestro** (calls `maestro.yml` once, smoke; its `android` job on `ubuntu-latest`, its `ios` job on `xcode-27`) | Frontend App Lint | as called | smoke: Android 90, iOS 150 | a platform is on when its `MAESTRO_*_SMOKE` is `true` (on the Monday run, only if its `MAESTRO_*_FULL_WEEKLY` isn't); the call passes `both`, or the one platform that's on, and is skipped when neither is |
| Lambda@Edge Unit Tests | — | `ubuntu-latest` | 10 | always |
| Terraform Lint | — | `ubuntu-latest` | 15 | always |
| Terraform Test | — | `ubuntu-latest` | 15 | always |
| Security Scan | Backend, Frontend and Frontend App Lint | `ubuntu-latest` | 45 | always |
| Upload Code Scanning Results × 3 (semgrep, checkov, trivy-config) | Security Scan | `ubuntu-latest` | 10 | not for Dependabot or a fork's pull request |
| Image Scan | Backend Lint | `ubuntu-latest` | 30 | always |
| DAST & API Spec | Backend, Frontend and Frontend App Lint | `ubuntu-latest` | 40 | always |
| CodeQL × 2 (python, javascript-typescript) | Backend, Frontend and Frontend App Lint | `ubuntu-latest` | 30 | always |
| End-to-End Journeys | — | `ubuntu-latest` | 40 | not for Dependabot or a fork's pull request |
| Dependency Review | — | `ubuntu-latest` | 10 | pull requests only |

## In parallel, and in sequence

GitHub starts every job with no `needs` at once; a job with `needs` starts when those have
passed. Steps inside a job run one after another.

```
START ─┬─ Backend Lint ─────────┬─ Backend Tests
       │                        ├─ Backend Service × N (parallel) ─ Backend Services
       │                        └─ Image Scan
       ├─ Backend Service List ─┘   (Backend Service waits for it too)
       │
       ├─ Frontend Lint ──────────── Frontend Tests (Vitest)
       ├─ Browser Tests, shards 1-4 (parallel) ─ Frontend Browser Tests (Playwright)
       │
       ├─ Frontend App Lint ──┬─ Frontend App Tests (Jest)
       │                      └─ Maestro ─┬─ maestro.yml: android (smoke)   if MAESTRO_ANDROID_SMOKE
       │                                  └─ maestro.yml: ios (smoke)       if MAESTRO_IOS_SMOKE
       │
       │   once Backend, Frontend and Frontend App Lint have all passed:
       │                      ├─ Security Scan ─ Upload Code Scanning Results × 3
       │                      ├─ DAST & API Spec
       │                      └─ CodeQL × 2
       │
       ├─ Lambda@Edge Unit Tests
       ├─ Terraform Lint
       ├─ Terraform Test
       ├─ End-to-End Journeys
       └─ Dependency Review         (pull requests only)
```

- **At the start, 13 jobs at once** (12 on a push, with no Dependency Review): the three lint
  jobs, Backend Service List, the four shards, Lambda@Edge, both Terraform jobs, End-to-End
  Journeys and Dependency Review.
- **Then** each test job after its lint, the service matrix, Image Scan, and the Maestro jobs
  beside Jest. In the run they show as `Maestro / Mobile App on Android (Maestro)` and
  `Maestro / Mobile App on iOS (Maestro)`; with one platform off, its job is listed as skipped
  (GitHub lists a called workflow's skipped jobs too).
- **Limits.** A free plan runs 20 jobs at once, at most 5 of them on macOS; beyond that, jobs
  queue.

## `maestro.yml`

### The Maestro variables

Repository variables (Settings → Secrets and variables → Actions → **Variables**), not
environment variables: the jobs have no `environment`, and a job's `if` is decided before an
environment's variables would load. Unset, or anything but `true`, is off. No secrets are
needed: the app talks only to the stand-in API on the runner.

| Variable | When `true` |
|---|---|
| `MAESTRO_ANDROID_SMOKE` | `check.yml` runs the Android smoke set (15 flows) |
| `MAESTRO_IOS_SMOKE` | `check.yml` runs the iOS smoke set |
| `MAESTRO_ANDROID_FULL_WEEKLY` | `maestro.yml` runs every flow (73) on Android, Mondays at 04:00 UTC |
| `MAESTRO_IOS_FULL_WEEKLY` | the same on iOS |

### What runs on each event

| Event | Android | iOS |
|---|---|---|
| Pull request, push to `main`, manual `check.yml` | smoke set, if `MAESTRO_ANDROID_SMOKE` | smoke set, if `MAESTRO_IOS_SMOKE` |
| `check.yml`'s Monday run | smoke set, if `MAESTRO_ANDROID_SMOKE` and not `MAESTRO_ANDROID_FULL_WEEKLY` | smoke set, if `MAESTRO_IOS_SMOKE` and not `MAESTRO_IOS_FULL_WEEKLY` |
| `maestro.yml`'s Monday run | every flow, if `MAESTRO_ANDROID_FULL_WEEKLY` | every flow, if `MAESTRO_IOS_FULL_WEEKLY` |
| Manual `maestro.yml` | always (`platform` android or both); `suite` full by default | always (`platform` ios or both) |

### Its jobs

| Job | Runs on | Steps, in order |
|---|---|---|
| `android` | `ubuntu-latest` | checkout; Java 17, Node 22.13.0; `yarn install`; Maestro (pinned, SHA-256 checked); the Release test build (x86_64 APK, `.env.e2e`); KVM; the API 35 system image (3 tries: the emulator runner's own download doesn't retry); an API 35 Pixel 7 emulator; install, start the stand-in API, run the flows one at a time, closing any other app's "isn't responding" dialog; after a failure, the runner's memory, any out-of-memory kills and the emulator's crash reports; upload the report |
| `ios` | `xcode-27`, Xcode 27.3 pinned (`DEVELOPER_DIR`) | checkout; Java 17, Node 22.13.0; `yarn install`; `pod install` (every time: it also copies Skia's frameworks); Maestro; boot the newest plain iPhone on the newest iOS no newer than Xcode's simulator SDK (an iPhone 17 on iOS 27.2); the Release test build; the stand-in API; the flows; upload the report |

| Setting | Value |
|---|---|
| Shards | side by side, `fail-fast: false`, each job building the app and running every n-th flow file by path (`MAESTRO_SHARD=<i>/<n>`, n the matrix's length): Android 5 for every flow and 3 for the smoke set; iOS 3 for every flow and 1 job for the smoke set (`shard: all`: its ~50-min build is most of the job, and macOS runners are 5 at a time). GitHub should append the shard to the job's name: `… (Maestro) (2)`, `… (Maestro) (all)` (expected; not yet seen on a run) |
| Timeout | Android: 90 min a smoke shard, 180 a shard of every flow. iOS: 150 for the smoke set (it took 97½), 240 a shard of every flow |
| Concurrency | per job: `maestro-<platform>-<suite>-<shard>-<ref>`. A newer smoke run cancels an older one; a second full run waits. The platforms never cancel each other, so a manual `both` run has them side by side. (No workflow-level group: in a called workflow `github.workflow` is the caller's, and a group built from it would clash with `check.yml`'s.) |
| Permissions | `contents: read` only |
| Artifacts | one a job, kept 7 days: `maestro-android-1` to `-3` (smoke set) or `-5` (every flow), `maestro-ios` (smoke set), `maestro-ios-1` to `-3` (every flow): the JUnit report, the stand-in's and the build's logs, and screenshots of failed flows |
| Xcode | 27.3 (build 27C47), as locally: Expo SDK 59's generated `ExpoModulesProvider.swift` uses Swift 6.3 module selectors (`ExpoFont::FontLoaderModule`), so it needs Swift 6.3: Xcode 26.4 or newer (26.3 fails on it). 27.3 is on GitHub's `xcode-27` image and is the build the Mac uses. actionlint 1.7.12 doesn't know that label yet, so `.github/actionlint.yaml` lists it. When GitHub drops 27.3 from the image, raise it here and in `build-ios-ipa.yml` together |

## How long a run takes

On GitHub's runners, from pull request runs 49083339778 and 49114092137 (13 December 2026). The
smoke sets are measured; every flow hasn't run on a runner yet, so those times are estimates
(the local times, about 3 times slower, plus the build). Local times are in
[check-sh.md](check-sh.md).

| Run | Time |
|---|---|
| `check.yml` without Maestro | about 15–25 min |
| Android smoke set | measured on one job: about 50 min (setup 1, build 12–18, emulator 1, flows ~33). Now 3 shards: about 25–30 min, *estimate* |
| iOS smoke set | about 95–100 min (setup 6, build 43–50, flows 34, saving caches 4–5): under its 150-min timeout |
| Android, every flow | about 70 min, *estimate*: 5 shards side by side (build ~12–18 min, then 14–15 flows each) |
| iOS, every flow | about 2¼ h, *estimate*: 3 shards side by side (build ~50 min, then 24–25 flows each) |

With a smoke set on, it's the slowest job, so it decides when a pull request's checks finish.

## Cost

| | Public repository (buddy-app today) | Private repository |
|---|---|---|
| Standard runners (`ubuntu-latest`, `xcode-27`) | free, no minute limit | a monthly allowance (GitHub Free: 2,000 min), then billed |
| macOS minutes | free | count about **10×** against the allowance |
| A run started while public | free | — (making it private later doesn't charge earlier runs; wait for runs to finish first) |

If the repository goes private: turn off `MAESTRO_IOS_SMOKE` and `MAESTRO_IOS_FULL_WEEKLY` (an
iOS smoke run counts about 850 minutes), decide on `MAESTRO_ANDROID_FULL_WEEKLY` (about 1,400 a
month: 5 shards of about 70 min), and keep the rest of the Monday run: its security scans are cheap. Details:
[mobile-ui-test-plan.md](mobile-ui-test-plan.md), section 12.4.

## When a job fails

| Job | Where to look |
|---|---|
| Any | the job's log in the run (Actions → the run → the job) |
| Maestro | the job's artifact (`maestro-android-<shard>`, `maestro-ios` for the iOS smoke set, `maestro-ios-<shard>`): `build.log` for a build failure, `report.xml` and the screenshots for a failed flow (`report-first.xml` too when Android flows were run again after Maestro's driver died), `stand-in.log` for what the app asked the stand-in |
| Playwright | `playwright-results-<shard>` (traces, screenshots), `playwright-coverage` |
| Security | `sarif-reports`, and the repository's Security → Code scanning tab |

Reproduce locally with the same group: [check-sh.md](check-sh.md) (for Maestro, with
`MAESTRO_BUILD=release`, as CI builds it).
