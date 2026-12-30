# `check.sh`: running CI's checks locally

[`check.sh`](../check.sh), at the repository root, runs the checks CI runs, on your machine, in
one command. This page is the reference for its options, groups and variables. What CI runs,
and when, is in [check-yml.md](check-yml.md). The tools each check needs, and the footnotes on
them, are in [code-quality.md](code-quality.md#local-checks-checksh).

Every check runs even if an earlier one fails, and the run ends with a summary of what passed and
what failed. It exits 1 if any check failed, 2 for an unknown option or group, and 130 on Ctrl-C.
A setup failure stops the run straight away (exit 1). Setup (the Python venvs, `npm ci`,
`yarn install`) runs first, once, and only for what the chosen groups need.

## Options

| Command | What it does |
|---|---|
| `./check.sh` | every group, one after another, **except** `e2e`, `maestro-android` and `maestro-ios` (see Groups) |
| `./check.sh <group> [<group>…]` | only those groups, for example `./check.sh app scripts`. A group that is named runs even if it's normally left out |
| `./check.sh --parallel` (`-p`) | every chosen group at once, each into `.check-logs/<group>.log` (gitignored, replaced each run; with only one group, it runs in the foreground, with no log). Each group is reported as it finishes, then the usual summary. Ctrl-C stops them all |
| `./check.sh --list` (`-l`) | the groups and what each runs, then stops |
| `./check.sh --help` (`-h`) | the usage, then stops |
| an unknown option or group | stops with exit code 2 |

## Groups

| Group | Runs | In a plain `./check.sh` |
|---|---|---|
| `backend-lint` | ruff, ruff format, mypy (tools, common, each service), the service tree check, import-linter, common's installs | yes |
| `frontend` | API clients in sync, eslint, prettier, typecheck, build, bundle size (≤ 1.4 MB), Vitest | yes |
| `app` | frontend-app: eslint, prettier, typecheck, Jest and its coverage floor | yes |
| `backend-test` | pytest with the coverage gates, for common, tools and each service (needs the compose `mongo` and `valkey`) | yes |
| `playwright` | the web app's browser tests and their coverage floor | yes |
| `scripts` | the edge functions' tests, every `scripts/*.test.sh`, the scheduler dispatcher, the Cognito triggers (`modules/cognito/functions/`), the service lists, the Claude skills' paths, shellcheck, actionlint (every workflow), the routing and gateway sync checks | yes |
| `security` | bandit, pip-audit, npm and yarn audit, retire.js, gitleaks, semgrep, hadolint, checkov, zizmor, trivy fs and config, the frontends' SBOMs | yes |
| `images` | each service image built, then trivy, its SBOM and dockle (needs Docker running) | yes |
| `api` | each service's OpenAPI spec up to date, spectral | yes |
| `terraform` | fmt, validate, terraform test (and per environment), tflint | yes |
| `e2e` | the end-to-end journeys against the local stack in test mode; makes real LLM calls | **no**: name it, or `RUN_E2E=1` |
| `maestro-android` | the mobile app's Maestro flows on a booted Android emulator | **no**: name it, or `RUN_MAESTRO_ANDROID=1` |
| `maestro-ios` | the mobile app's Maestro flows on a booted iOS simulator (macOS only) | **no**: name it, or `RUN_MAESTRO_IOS=1` |

- **Order.** Lint before tests, as in CI. The Maestro groups always run last and one after the
  other, Android first, even with `--parallel`: they share the stand-in API's port (5299).
- **What groups share.** Nothing they write. They share the CPU, memory and Docker: `playwright`,
  `images` and `terraform` are the heavy ones, so run those side by side only on a machine with
  room. In parallel, `images` keeps its own Trivy cache (below), since two Trivy processes on one
  cache wait on its lock.
- **Setup per group.** The backend venv always (it's quick, and lists the services); the
  security venv and the retire.js database only for `security`; Trivy's database, downloaded again
  once it is 6 hours old, for `security` and `images`; `yarn install` (frontend-app)
  for `app`, `security` and the Maestro groups; `npm ci` (frontend) for `frontend`,
  `playwright`, `security` and `api`. So `./check.sh terraform scripts` never reinstalls
  `node_modules`.

## Variables

Set in front of the command: `NAME=value ./check.sh …`.

### What runs

| Variable | Effect |
|---|---|
| `RUN_E2E=1` | adds `e2e` to a plain `./check.sh` |
| `RUN_MAESTRO_ANDROID=1` | adds `maestro-android` to a plain `./check.sh` |
| `RUN_MAESTRO_IOS=1` | adds `maestro-ios` to a plain `./check.sh` |
| `MAESTRO_SUITE=full` | the Maestro groups run every flow (73). The default, `smoke`, runs the smoke set (15 flows, tag `smoke`) |

### Where the checks find things

| Variable | Effect |
|---|---|
| `MONGODB_TEST_URI` | the throwaway Mongo replica set for `backend-test`. Unset, the compose `mongo` container is used, on the port compose published (`MONGO_PORT` in `.env`). With neither, the live tests skip and the coverage gates fail |
| `REDIS_URL` | the same for Valkey (the compose `valkey`, `VALKEY_PORT`) |
| `TRIVY_CACHE_DIR` | Trivy's cache for `security`, and for `images` without `--parallel` (default Trivy's own, `~/Library/Caches/trivy` on macOS). Its vulnerability database is downloaded again once it is 6 hours old. A relative path is taken from the repository root |
| `TRIVY_IMAGES_CACHE_DIR` | Trivy's cache for `images` with `--parallel` (default `~/.cache/trivy-check-images`), its database copied from `TRIVY_CACHE_DIR`'s. A relative path is taken from the repository root |
| `TRIVY_SKIP_DB_UPDATE=true` | leaves Trivy's databases as they are: no 6-hour refresh (and Trivy skips its own update) |

Never point `MONGODB_TEST_URI` or `REDIS_URL` at a real cluster: the tests write and delete.

### Passed on to the Maestro groups

The Maestro groups run [`scripts/maestro.sh`](../scripts/maestro.sh), which reads these. They
work the same with `./check.sh maestro-*` and with `scripts/maestro.sh android|ios` directly.

| Variable | Effect |
|---|---|
| `MAESTRO_BUILD=release` | the Release test build, JavaScript bundled in, no Metro (what CI uses). Default `debug`, with Metro |
| `MAESTRO_APP=<path>` | installs this ready-built `.apk` or simulator `.app` instead of building (implies `release`) |
| `MAESTRO_SKIP_BUILD=1` | uses the test build already installed (it must be one, built with `.env.e2e`) |
| `MAESTRO_BUILD_ONLY=1` | Android only: builds the Release test build's APK and stops, with no flows |
| `MAESTRO_ABI=x86_64` / `arm64-v8a` | the APK's ABI for `MAESTRO_BUILD_ONLY` (default: this machine's) |
| `MAESTRO_DEVICE=<id>` | the simulator UDID or emulator serial (default: the booted one) |
| `MAESTRO_FLOWS="<paths>"` | only these flows, space-separated, relative to `frontend-app/.maestro` (for example `flows/release flows/auth`); `MAESTRO_SUITE` is then ignored |
| `MAESTRO_SHARD=<i>/<n>` | only shard i of n of the suite (every flow, or the smoke set's files): every n-th flow file by path, as CI splits them (Android 5 for every flow and 3 for the smoke set, iOS 3 for every flow); not with `MAESTRO_FLOWS` |
| `IOS_SIMULATOR=<name>` | the simulator named in the "boot one first" message when none is booted (default `iPhone 17`); the script doesn't boot it itself |

A Maestro group **fails**, rather than skipping, when no emulator or simulator is booted; the
message gives the command to start one. Reports, logs and screenshots go to
`frontend-app/build/maestro/<platform>/` (gitignored).

These are local variables. CI's Maestro runs are switched by repository variables
(`MAESTRO_ANDROID_SMOKE` and the others, [check-yml.md](check-yml.md#the-maestro-variables)),
which `check.sh` doesn't read.

## Common commands

| To run | Command |
|---|---|
| Everything CI checks, except e2e and the devices | `./check.sh` |
| The same, faster | `./check.sh --parallel` |
| One area | `./check.sh app` (or `frontend`, `backend-lint`, …) |
| The backend tests | `docker compose up -d mongo valkey`, then `./check.sh backend-test` |
| The Claude skills' paths, after editing a skill or renaming a file it names | `./check.sh scripts`, or just that check: `python3 scripts/check-skill-paths.py` |
| The end-to-end journeys | `docker compose --env-file .env --env-file .env.test up -d --build`, then `./check.sh e2e` |
| The Android smoke set | `./check.sh maestro-android` |
| The iOS smoke set | `./check.sh maestro-ios` |
| Every flow, both platforms | `MAESTRO_SUITE=full ./check.sh maestro-android maestro-ios` |
| Everything, plus the Android smoke set | `RUN_MAESTRO_ANDROID=1 ./check.sh` |
| Everything, plus every flow on both platforms | `RUN_MAESTRO_ANDROID=1 RUN_MAESTRO_IOS=1 MAESTRO_SUITE=full ./check.sh` |
| A few flows on iOS, as CI builds it | `MAESTRO_BUILD=release MAESTRO_FLOWS="flows/release flows/auth" ./check.sh maestro-ios` |
| The Android Release test build, then its flows | `MAESTRO_BUILD_ONLY=1 ./check.sh maestro-android`, then `MAESTRO_APP=frontend-app/android/app/build/outputs/apk/release/app-arm64-v8a-release.apk ./check.sh maestro-android` |

## How long it takes

Measured on an Apple-silicon Mac, 2026-12-13, with warm caches, unless marked as an estimate.

| Run | Time |
|---|---|
| `./check.sh`, with mongo and valkey running | **about 30 min** (25 min with the backend tests skipped, plus 6.5 min for `backend-test`) |
| `./check.sh backend-test` | 6.5 min |
| Trivy's vulnerability database, when it is over 6 hours old (`security`, `images`) | adds about 1–1.5 min, for the download (~1.8 GB unpacked) |
| A first run, or after dependency changes | about 45–60 min, *estimate*: the venvs, `npm ci`, `yarn install`, Playwright's Chromium (~290 MB), Trivy's databases and the 9 service images built without Docker's layer cache, so it depends on the network |
| `./check.sh --parallel` | about 15–20 min, *estimate, not timed*: the slowest groups (`playwright`, `images`, `terraform`) set it, and they compete for CPU and Docker |
| The smoke set, Release test build | iOS ~14 min, Android ~18 min (the build included) |
| Every flow (`MAESTRO_SUITE=full`) | iOS ~75 min, Android ~85–110 min |

A plain `./check.sh` leaves out the Maestro groups and `e2e`; each one switched on adds its own
time. Start the databases first (`docker compose up -d mongo valkey`): without them the backend
tests skip and their coverage checks fail.

## What `check.sh` doesn't run

- **CodeQL and dependency review**: they need GitHub's own infrastructure; CI only.
- **Nuclei (DAST)**: written into the script but commented out, as active scanning isn't
  permitted on company laptops; CI still runs it.
- **The device groups and e2e**, unless named or switched on (see Groups and Variables).

More on the tools each check needs: [code-quality.md](code-quality.md#local-checks-checksh).
More on the Maestro groups: [mobile-ui-test-plan.md](mobile-ui-test-plan.md), section 12.2, and
[frontend-app/TESTING.md](../frontend-app/TESTING.md).
