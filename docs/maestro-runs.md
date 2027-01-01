# Running the Maestro flows: locally like CI, and on CI

How to run every Maestro flow (all 73) on a local Android emulator set up like CI's, and how
to start the full runs on CI for Android and iOS. The flows, the stand-in API and
`scripts/maestro.sh` are described in [mobile-ui-test-plan.md](mobile-ui-test-plan.md); the
CI workflow in [ci-cd.md](ci-cd.md) and [check-yml.md](check-yml.md).

Nothing in the repository changes for any of this: only the emulator on your Mac and the
command you run.

## 1. Android, locally, set up like CI

One emulator runs all 73 flows in a row (no shards). Use this to chase a CI failure.

### What matches CI and what doesn't

| | CI (`maestro.yml`) | Locally (`ci_like`) |
|---|---|---|
| Android version | API 35, `google_apis` | the same |
| Device | Pixel 7, 4 cores, 4 GB RAM, 6 GB disk | the same |
| Graphics | software (`-gpu swiftshader_indirect`) | the same |
| Animations | off, so reduced motion is on | off, set with `adb` |
| Build | Release test build | the same (`MAESTRO_BUILD=release`) |
| Dialog watcher and retry of failed flows | on (`CI=true`) | on (`CI=true`) |
| Shards | 5 | none: every flow on one emulator |
| CPU | x86_64 | ARM (`arm64-v8a`): Apple Silicon can't run x86_64 images |
| Speed | shared GitHub runner | your Mac, usually faster |

So a local pass doesn't rule out a CI failure from the CPU type or a slow runner, but every
other setting is the same.

### Once: create the emulator

`sdkmanager` and `avdmanager` come with Android's command-line tools, which Android Studio
doesn't install by default. If `~/Library/Android/sdk/cmdline-tools/latest/bin` doesn't exist,
install them from Android Studio → Settings → Languages & Frameworks → Android SDK → SDK Tools →
**Android SDK Command-line Tools (latest)**. Then put them on PATH for this terminal:

```bash
export PATH="$HOME/Library/Android/sdk/cmdline-tools/latest/bin:$HOME/Library/Android/sdk/emulator:$HOME/Library/Android/sdk/platform-tools:$PATH"
```

The same line makes `emulator` and `adb` available in the steps below; add it to `~/.zshrc`
to keep it. Then download the API 35 system image (about 1.5 GB) into
`~/Library/Android/sdk/system-images/android-35/google_apis/arm64-v8a/`, kept for later runs:

```bash
sdkmanager "system-images;android-35;google_apis;arm64-v8a"
```

```bash
echo no | avdmanager create avd -n ci_like -k "system-images;android-35;google_apis;arm64-v8a" -d pixel_7
```

```bash
printf 'hw.cpu.ncore=4\nhw.ramSize=4096\ndisk.dataPartition.size=6G\n' >> ~/.android/avd/ci_like.avd/config.ini
```

Running `sdkmanager` again downloads nothing if the image is there. Disk: about 1.5 GB for
the image, and up to 6 GB for the emulator's own disk.

### Each run

1. Start the emulator with CI's options, in its own terminal:

   ```bash
   emulator -avd ci_like -no-window -gpu swiftshader_indirect -no-snapshot -noaudio -no-boot-anim
   ```

2. In a second terminal, wait for it to finish booting:

   ```bash
   adb wait-for-device shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'
   ```

3. Turn animations off (needed on every start: `-no-snapshot` boots fresh):

   ```bash
   for s in window_animation_scale transition_animation_scale animator_duration_scale; do adb shell settings put global $s 0; done
   ```

4. Run every flow on the Release build, with CI's extras on:

   ```bash
   cd ~/Documents/Study/Extra/Application_Code/buddy-app && CI=true MAESTRO_BUILD=release MAESTRO_SUITE=full bash scripts/maestro.sh android
   ```

5. Stop the emulator:

   ```bash
   adb emu kill
   ```

Notes:

- Close any other emulator first (for example `Pixel_10`), or add
  `MAESTRO_DEVICE=emulator-5554` to step 4: with two devices the script may pick the other.
- `CI=true` also builds with Gradle's `--no-daemon`, as CI does, so the build is a little
  slower. Leave it out for a quicker build without the dialog watcher and the retry.
- To run one CI shard's flows only, add `MAESTRO_SHARD=<i>/5` to step 4.
- To reuse a Release test build already installed, add `MAESTRO_SKIP_BUILD=1`.
- Results go to `frontend-app/build/maestro/android/`: `report.xml` (and `report-first.xml`
  if failed flows were run again), and screenshots of failed flows.

### Time

| | Before (`Pixel_10`, debug build, animations on) | `ci_like` (this section) | CI, 5 shards (run 50580333133) |
|---|---|---|---|
| Build and boot | quick build; Metro bundles on the first launch | ~7–12 min, once | ~13–16 min on each shard at once |
| Flows | ~105–110 min | ~45–65 min (estimate) | 10m 38s – 13m 12s a shard, 58m 43s in all |
| Start to finish | ~110 min | ~55–75 min | ~28 min |

Animations off is what saves most of the time: Maestro no longer waits for moving screens to
settle. The local run takes 2–2½ times CI's because the flows run in a row, not in parallel.

### To remove it later

```bash
avdmanager delete avd -n ci_like
```

```bash
sdkmanager --uninstall "system-images;android-35;google_apis;arm64-v8a"
```

## 2. Android, locally, closer to a real phone

To see the app as users do, rather than as CI does: your own `Pixel_10` (API 37, GPU, Google
Play services), animations on, the Release build, no `CI=true`:

```bash
cd ~/Documents/Study/Extra/Application_Code/buddy-app && MAESTRO_BUILD=release MAESTRO_SUITE=full bash scripts/maestro.sh android
```

`scripts/maestro.sh` switches the emulator's autofill service off for the run and back on at
the end: with Google Play services, its popup over the sign-in form's email field hides the app
from Maestro, and every flow that signs in fails at `login-password`. It names the service as
it starts. A run that can't put it back (`kill -9`, the emulator closed) leaves it off, even
across reboots: turn it on again with `adb shell settings put secure autofill_service
<that service>`.

About 90–105 min. With animations on, the app shows its full motion (the orb, the warp's
streaks, the bubbles' glow), which CI's reduced motion hides. Still not covered: Android
versions older than 15 (the app's `minSdkVersion` is 24, Android 7.0), slower phones, and
phone makers' changes. A real phone over USB comes closest, but it can't reach the stand-in at
`10.0.2.2` (an emulator-only address), so that needs setting up first.

## 3. iOS, locally

Close to CI: both build with Xcode 27.3. CI boots an iPhone 17 on iOS 27.2; the Mac's is on iOS 26.3. Two
things differ: the build, and CI's Reduce Motion, which step 1 turns on as CI does.

1. Shut every simulator down, then boot the iPhone 17: the script runs on whichever one is
   booted (or the one `MAESTRO_DEVICE` names), and stops if none is.

   ```bash
   xcrun simctl shutdown all && xcrun simctl boot "iPhone 17" && open -a Simulator
   ```

   Then turn Reduce Motion on, as CI does (it stays on for that simulator until you turn it
   off again: the same command with `false`, or Settings → Accessibility → Motion):

   ```bash
   xcrun simctl spawn booted defaults write com.apple.Accessibility ReduceMotionEnabled -bool true
   ```

2. Run every flow on the Release build:

   ```bash
   cd ~/Documents/Study/Extra/Application_Code/buddy-app && MAESTRO_BUILD=release MAESTRO_SUITE=full bash scripts/maestro.sh ios
   ```

About 80–90 min (the last full run, a debug build on 2026-12-13, took about 75 min; a
Release build takes longer to build). Add `MAESTRO_SHARD=<i>/3` for one CI shard.

## 4. On CI

Start a run from Actions → **Maestro** → **Run workflow**:

| Run | Branch | platform | suite | Title |
|---|---|---|---|---|
| Android, every flow | `main` | `android` (the default) | `full` | Maestro (android, full, manual) |
| iOS, every flow | `main` | `ios` | `full` | Maestro (ios, full, manual) |
| The smoke set | `main` | `android` or `ios` | `smoke` | Maestro (…, smoke, manual) |

One platform a run: for both, start an Android run and an iOS run; they go side by side. With
`shards` set to a number, the title shows it, for example Maestro (ios, full, 1 shard, manual).

Before starting: the code to test is merged to `main`, and no other Maestro run is in
progress.

### Android full

- 5 shards on Linux runners at once, about 14–15 flows each. A run by hand can pick 1–5 shards
  (the `shards` input; iOS too), each option with its approximate minutes.
- About 23–34 min a shard (50580333133: all 73 passed, the run about 28–30 min; 51113259835:
  27–34 min). Limit: 180 min.
- On CI only: the dialog watcher closes another app's "isn't responding" dialog (it did in 3 of
  the 5 shards of that run), and failed flows run once more (see Retry of failed flows).
- Free while the repository is public; in a private one the 5 shards count about 125 Linux
  minutes a run.

### iOS full

- 3 shards on macOS runners at once, 24–25 flows each.
- Each shard builds the app (about 50 min; 77 in run 51636025883), then runs its flows. The
  first run (50586964726) took 99–151 min a shard, with Reduce Motion still off; 70 of 73
  passed. With it on (50614258329), 75–85 min a shard and 1–2 min a flow; 70 of 73 passed.
  Limit: 300 min (GitHub's maximum is 360).
- The simulator's Reduce Motion is turned on after it boots, as the Android job turns
  animations off: the app's decorative loops stay still and the warp shows only its veil.
- Failed flows run once more, as on Android (see Retry of failed flows).
- macOS runners can be slow to start, and the run takes 3 of the 5 macOS runners at a time.
- Free while the repository is public; in a private one macOS minutes count about 10 times
  Linux's (about 2,250–2,550 counted minutes for one full iOS run: 3 shards of 75–85 min).

### Retry of failed flows

On CI (`CI=true`), on both platforms, `scripts/maestro.sh` runs the flows that failed once
more, 30 s later, and the step passes if they all pass then. On the slow CI devices a flow
can fail with its element on screen moments later (run 51636025883, iOS: REL-02 and TRN-02).

- A flow that passes only on the retry is named as flaky: a warning in the run and a
  "Flaky Maestro flows" list in the job summary. Look into it rather than leave it.
- The first attempt's report is kept as `report-first.xml`, beside the retry's `report.xml`.
- Not retried: more than 5 failed flows (`MAESTRO_RETRY_MAX`), as that's more likely a real
  break and re-running them all on iOS could pass the job's time limit; or a device that's
  gone. Flows that failed only because Maestro's driver died are retried however many.
- Also not retried, so the step can't pass with a flow never run: flows given as folders or
  `.` rather than flow files (a local `CI=true` run without `MAESTRO_SHARD`), a report
  missing some of the flows (Maestro stopped before reaching them), or a failed flow with no
  file in the report. A retry whose report is missing flows fails the step.
- Waits: a `scrollUntilVisible` has at least 60 s (Maestro's default, 20 s, was about 3 swipes on the
  iOS simulator) and an `extendedWaitUntil` at least 30 s, unless it's short on purpose
  (ALL-03's loader, before the 6 s slow reply; KID-03's optional pause). A longer limit only
  costs time when the flow would fail anyway.

### After a run

Each shard uploads `maestro-android-<shard>` or `maestro-ios-<shard>` (`-1` for a single job):
`build.log` for a build failure, `report.xml` and the screenshots for a failed flow, `stand-in.log` for what the app asked the stand-in. After an Android failure, the job
log also shows the runner's memory and any out-of-memory kills, and the artifact has the
emulator's crash reports (`emulator-crash/`).

### What can still fail on a run that passed before

Android:

- The emulator dying (`device 'emulator-5554' not found`): the cause was never found. The warp
  under reduced motion and the Energy game (no flow opens it now) were where it happened.
- Maestro's driver dying twice: the retry is a single one.
- A flow failing on both attempts, or more than 5 failing (no retry then).
- A slow runner running a step's wait out.
- The app's own "isn't responding" dialog (left on purpose), or an emulator or image update.

iOS:

- Maestro's driver on the simulator dying twice: the retry is a single one.
- A flow failing on both attempts, or more than 5 failing (no retry then).
- A slow macOS runner, or the long Xcode build.
- A runner image update changing the iPhone or iOS version CI picks, and so the screen size.

If a run fails, the shard's artifact shows which of these it was
([mobile-ui-test-plan.md](mobile-ui-test-plan.md), section 11, lists the ones seen so far).
