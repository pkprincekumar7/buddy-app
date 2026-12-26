# Running the mobile app's tests

Two kinds: **Jest** (logic and single screens, natives mocked, in Node) and the **Maestro
flows** (the built app on an iOS simulator or Android emulator, against a stand-in API). Neither
needs the backend, a database, an account or the LLM, and neither writes anything real. How the
device tests are built and why: [docs/mobile-ui-test-plan.md](../docs/mobile-ui-test-plan.md);
every flow and its state: [.maestro/FLOWS.md](.maestro/FLOWS.md).

`/standards-review frontend-app` checks tests too, from
`.claude/skills/standards-review/references/frontend-app-checklist.md`. A change to the flows
updates `.maestro/FLOWS.md` in the same change, and a renamed testID or label that a flow finds by
is a finding unless the flows changed too. The checklist names `.maestro/`, `.maestro/FLOWS.md`,
`src/__tests__/` and `src/__tests__/loop.test.ts` by path, so moving or renaming one fails the
skill path check (`./check.sh scripts`, and in CI) until the checklist is updated.

## Jest

Run from `frontend-app/`:

| What | Command |
|---|---|
| Every test, with the coverage floor, as CI | `CI=true yarn test:coverage --ci` |
| One test file | `yarn test src/__tests__/connectItems.test.ts` |
| Tests by name | `yarn test -t "Connect"` |
| Re-run on every save | `yarn test --watch` |
| Typecheck, lint, format check | `node_modules/.bin/tsc --noEmit`, `yarn lint`, `node_modules/.bin/prettier --check "src/**/*.{ts,tsx}"` |

## Maestro flows

### Before the first run

- Maestro 2.13.0 (the plan's section 3), Java 17, Xcode with an iPhone simulator, the Android
  SDK with an emulator.
- iOS: `cd ios && LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 pod install` (again after any reinstall
  of `node_modules`: it also copies Skia's frameworks into it).
- **Boot a device first**: `xcrun simctl boot "iPhone 17" && open -a Simulator`, or
  `emulator -avd <name> &` (`emulator -list-avds` lists them). With none, the run fails and
  says how.

### Commands

From the repository root. `scripts/maestro.sh` starts the stand-in API (port 5299), builds and
installs the test build (`ENVFILE=.env.e2e`) and runs the flows; `./check.sh` runs the same.

| What | Command | Time |
|---|---|---|
| Android, the smoke set (15 flows) | `./check.sh maestro-android` | ~13 min |
| Android, every flow (73) | `MAESTRO_SUITE=full ./check.sh maestro-android` | ~110 min |
| iOS, the smoke set | `./check.sh maestro-ios` | ~12 min |
| iOS, every flow | `MAESTRO_SUITE=full ./check.sh maestro-ios` | ~75 min |
| Both, one after the other | `./check.sh maestro-android maestro-ios` | |
| A complete `./check.sh` plus a platform's flows | `RUN_MAESTRO_ANDROID=1 ./check.sh` (or `RUN_MAESTRO_IOS=1`) | |
| One folder or flow, while fixing it | `MAESTRO_FLOWS="flows/auth" bash scripts/maestro.sh ios` | |
| As CI: the Release test build, no Metro | `MAESTRO_BUILD=release bash scripts/maestro.sh android` | +7 min build |

Times are on an Apple silicon Mac, the build already done once (a first Android build takes
~15 min, iOS ~4 min).

`scripts/maestro.sh` settings (environment variables):

| Variable | Does |
|---|---|
| `MAESTRO_SUITE=full` | every flow (default: the smoke set, tag `smoke`) |
| `MAESTRO_FLOWS="…"` | only these flows or folders, relative to `.maestro` |
| `MAESTRO_SKIP_BUILD=1` | use the test build already installed (JavaScript-only changes: Metro reloads them; stand-in changes need no build at all) |
| `MAESTRO_BUILD=release` | the Release test build, JavaScript bundled in, no Metro |
| `MAESTRO_BUILD_ONLY=1` | Android: build the Release APK and stop (`MAESTRO_ABI`, default this machine's) |
| `MAESTRO_APP=<path>` | install this Release test build (`.apk`, or a simulator `.app`) |
| `MAESTRO_DEVICE=<id>` | the simulator UDID or emulator serial (default: the booted one) |

### As CI: reduced motion

CI runs the flows with the app's decorative animations off: Android with animations disabled,
iOS with Reduce Motion on. `scripts/maestro.sh` changes neither, so a local run animates (and is
slower) unless you set them first, on the booted device, before the app starts (it reads the
setting once at launch):

```bash
xcrun simctl spawn booted defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
```

```bash
for s in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global "$s" 0; done
```

Afterwards, `-bool false` on iOS and `1` on Android put them back.

The test build shares the app's bundle ID, so it replaces your own build on that device:
`yarn ios` or `yarn android` builds yours again afterwards.

### When a flow fails

- The report and logs are in `build/maestro/<platform>/`: `report.xml`, `stand-in.log`,
  `build.log`, `metro.log`, and a folder per run with each failed flow's screenshot and the
  steps it took.
- `stand-in.log` lists every request the app made; a request no stub answered fails the flow
  (`finish.yaml`) and is listed there.
- A flow that fails once and passes on a retry is a bug to fix, not to retry (plan, section 7).
  Section 11 of the plan lists the pitfalls already met and what fixed each.

## CI

`check.yml` runs Jest in `frontend-app-test`. The device flows are in `maestro.yml`:
`check.yml` calls it for each platform's smoke set when `MAESTRO_ANDROID_SMOKE` /
`MAESTRO_IOS_SMOKE` is `true`, it runs every flow on 1 shard on Mondays when
`MAESTRO_ANDROID_FULL_WEEKLY` / `MAESTRO_IOS_FULL_WEEKLY` is `true` (one run per platform), and
Actions → Maestro → Run workflow runs it by hand (one platform a run, Android and every flow by
default). Each job's report, logs and screenshots are its artifact: `maestro-android-<shard>`
or `maestro-ios-<shard>` (`-1` for a single job). See [docs/check-yml.md](../docs/check-yml.md), [docs/check-sh.md](../docs/check-sh.md) and
[the plan, section 12.3](../docs/mobile-ui-test-plan.md).
