#!/usr/bin/env bash
# Runs the mobile app's Maestro flows on one platform (docs/mobile-ui-test-plan.md, sections 4
# and 12): starts the stand-in API, builds and installs the test build (ENVFILE=.env.e2e),
# then runs the smoke set or the full suite on the booted simulator or emulator.
#
#   bash scripts/maestro.sh android|ios
#
#   MAESTRO_SUITE=full     every flow (default: the smoke set, tag `smoke`)
#   MAESTRO_BUILD=release  a Release test build, the JavaScript bundled in, so no Metro (what CI
#                          runs; default: debug, with Metro)
#   MAESTRO_BUILD_ONLY=1   Android only: build the Release test build's APK and stop, with no
#                          device needed (CI builds it before the emulator starts). The ABI is
#                          MAESTRO_ABI, default this machine's (x86_64 or arm64-v8a)
#   MAESTRO_APP=<path>     install this Release test build (.apk, or a simulator .app) instead of
#                          building one
#   MAESTRO_SKIP_BUILD=1   use the test build already installed (it must be one: a dev build
#                          talks to your own API_URL, not the stand-in)
#   MAESTRO_DEVICE=<id>    the simulator UDID or emulator serial (default: the booted one)
#   MAESTRO_FLOWS=<paths>  only these flows, space-separated, relative to frontend-app/.maestro
#                          (for example flows/auth); MAESTRO_SUITE is then ignored
#   MAESTRO_SHARD=<i>/<n>  run shard i of n (1-based) of the suite: its flow files (every one,
#                          or the smoke set's), sorted by path, are dealt out in turn, so each
#                          area's flows spread across the shards (CI's shards: Android 5 for
#                          every flow and 3 for the smoke set, iOS 3 for every flow)
#   IOS_SIMULATOR=<name>   with no booted simulator, say which to boot (default: iPhone 17)
#   MAESTRO_RETRY_MAX=<n>  CI only (CI=true): the most failed flows run once more (default 5)
#
# Debug builds use Metro for the JavaScript: a Metro already on port 8081 is used, or one is
# started and stopped again. Reports and failure screenshots go to frontend-app/build/maestro/.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$ROOT/frontend-app"
PLATFORM="${1:-}"
SUITE="${MAESTRO_SUITE:-smoke}"
BUILD="${MAESTRO_BUILD:-debug}"
[ -n "${MAESTRO_APP:-}" ] && BUILD=release
PORT="${STAND_IN_PORT:-5299}"
OUT="$APP/build/maestro/$PLATFORM"
APP_ID=com.superpowerapp # the Android package and the iOS bundle ID

fail() { echo "ERROR: $*" >&2; exit 1; }

case "$PLATFORM" in
  android | ios) ;;
  *) fail "usage: scripts/maestro.sh android|ios" ;;
esac
case "$SUITE" in
  smoke | full) ;;
  *) fail "MAESTRO_SUITE must be smoke or full, not '$SUITE'" ;;
esac
case "$BUILD" in
  debug | release) ;;
  *) fail "MAESTRO_BUILD must be debug or release, not '$BUILD'" ;;
esac
SHARD="${MAESTRO_SHARD:-}"
if [ -n "$SHARD" ]; then
  [[ "$SHARD" =~ ^([0-9]+)/([0-9]+)$ ]] || fail "MAESTRO_SHARD must be <i>/<n>, such as 2/3, not '$SHARD'"
  SHARD_I=$((10#${BASH_REMATCH[1]})) SHARD_N=$((10#${BASH_REMATCH[2]}))
  ((SHARD_I >= 1 && SHARD_I <= SHARD_N)) || fail "MAESTRO_SHARD: shard $SHARD_I doesn't exist in $SHARD_N"
  [ -z "${MAESTRO_FLOWS:-}" ] || fail "MAESTRO_SHARD and MAESTRO_FLOWS can't be used together"
fi
[[ "${MAESTRO_RETRY_MAX:-5}" =~ ^[0-9]+$ ]] ||
  fail "MAESTRO_RETRY_MAX must be a whole number, not '${MAESTRO_RETRY_MAX:-}'"
[ "$PORT" = 5299 ] || fail "the test build's API_URL (frontend-app/.env.e2e) is port 5299; STAND_IN_PORT can't differ"

# ── tools ─────────────────────────────────────────────────────────────────────
export PATH="$PATH:$HOME/.maestro/bin"
# No usage analytics leave the machine, and no prompts for Maestro's cloud features.
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true
if [ -n "${ANDROID_HOME:-}" ]; then
  export PATH="$PATH:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator"
fi
command -v maestro >/dev/null ||
  fail "maestro isn't installed: see docs/mobile-ui-test-plan.md, section 3"
command -v node >/dev/null || fail "node isn't installed"

# ── the Android Release test build ────────────────────────────────────────────
# app/build.gradle: E2E=1 (in .env.e2e) lets this build use plain HTTP to the host only, and
# -PsplitAbis makes its APK for the device's ABI (the store build is arm64-v8a only).
android_release_apk() { # abi → builds it, prints the APK's path last
  echo "Building the Release test build for $1 (ENVFILE=.env.e2e); the first build takes 15-25 minutes." >&2
  (cd "$APP/android" && ENVFILE=.env.e2e ./gradlew assembleRelease ${CI:+--no-daemon} \
    -PreactNativeArchitectures="$1" -PsplitAbis="$1") >"$OUT/build.log" 2>&1 ||
    fail "the Android build failed (see $OUT/build.log)"
  echo "$APP/android/app/build/outputs/apk/release/app-$1-release.apk"
}
if [ "${MAESTRO_BUILD_ONLY:-}" = 1 ]; then
  [ "$PLATFORM" = android ] || fail "MAESTRO_BUILD_ONLY is for Android only"
  case "$(uname -m)" in x86_64) abi=x86_64 ;; *) abi=arm64-v8a ;; esac
  mkdir -p "$OUT"
  apk=$(android_release_apk "${MAESTRO_ABI:-$abi}")
  echo "Built $apk"
  exit 0
fi

# ── the device ────────────────────────────────────────────────────────────────
DEVICE="${MAESTRO_DEVICE:-}"
if [ "$PLATFORM" = ios ]; then
  [ "$(uname -s)" = Darwin ] || fail "iOS needs macOS (Xcode and the iOS Simulator)"
  if [ -z "$DEVICE" ]; then
    DEVICE=$(xcrun simctl list devices booted | sed -nE 's/.*\(([0-9A-F-]{36})\) \(Booted\).*/\1/p' | head -n1)
  fi
  [ -n "$DEVICE" ] || fail "no booted iOS simulator. Boot one first:
  xcrun simctl boot \"${IOS_SIMULATOR:-iPhone 17}\" && open -a Simulator"
  SIM_NAME=$(xcrun simctl list devices | grep -F "$DEVICE" | sed -E 's/^[[:space:]]*(.*) \([0-9A-F-]{36}\).*/\1/' | head -n1)
else
  command -v adb >/dev/null ||
    fail "adb isn't on PATH: set ANDROID_HOME (for example ~/Library/Android/sdk)"
  if [ -z "$DEVICE" ]; then
    DEVICE=$(adb devices | awk 'NR > 1 && $2 == "device" { print $1; exit }')
  fi
  [ -n "$DEVICE" ] || fail "no Android emulator running. Start one first:
  emulator -avd <name> &   (emulator -list-avds lists them)"
fi
echo "Maestro: $SUITE${SHARD:+ (shard $SHARD)} on $PLATFORM ($DEVICE), $BUILD build"

# ── the stand-in API ──────────────────────────────────────────────────────────
pids=()
AUTOFILL_WAS="" # the Android autofill service switched off for the run, put back on exit
cleanup() {
  for pid in ${pids[@]+"${pids[@]}"}; do kill "$pid" 2>/dev/null || true; done
  if [ -n "$AUTOFILL_WAS" ]; then
    adb -s "$DEVICE" shell settings put secure autofill_service "$AUTOFILL_WAS" </dev/null \
      >/dev/null 2>&1 || echo "Couldn't turn autofill back on: adb -s $DEVICE shell settings put secure autofill_service $AUTOFILL_WAS"
  fi
}
trap cleanup EXIT

wait_for() { # url, what, seconds
  local i
  for ((i = 0; i < $3; i++)); do
    curl -fsS -o /dev/null "$1" 2>/dev/null && return 0
    sleep 1
  done
  fail "$2 didn't start (see $OUT/$2.log)"
}

mkdir -p "$OUT"
if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/__e2e/health" 2>/dev/null; then
  echo "Using the stand-in API already on port $PORT."
else
  (cd "$ROOT" && exec node --experimental-transform-types --no-warnings \
    --import ./frontend-app/e2e-stand-in/register.mjs \
    frontend-app/e2e-stand-in/server.mts) >"$OUT/stand-in.log" 2>&1 &
  pids+=($!)
  wait_for "http://127.0.0.1:$PORT/__e2e/health" stand-in 20
fi

# ── Metro and the test build ──────────────────────────────────────────────────
if [ "$BUILD" = release ]; then
  : # the JavaScript is in the build
elif curl -fsS "http://127.0.0.1:8081/status" 2>/dev/null | grep -q packager-status:running; then
  echo "Using the Metro already on port 8081."
else
  (cd "$APP" && exec node_modules/.bin/react-native start --port 8081) >"$OUT/metro.log" 2>&1 &
  pids+=($!)
  wait_for "http://127.0.0.1:8081/status" metro 60
fi

# react-native run-ios can build the app, fail to install it and still exit 0: on CI it said
# "The specified device was not found" for the booted simulator, and every flow then failed at
# launchApp (run 50459116260). So after the build this installs the .app the build log names
# itself (replacing whatever copy is there, which may be an older build) and checks it's there.
# The log's line: info Installing "<path>/Superpower.app (coloured, and with no closing quote).
ios_install_built_app() {
  local built
  built=$(sed -E $'s/\033\\[[0-9;]*m//g' "$OUT/build.log" |
    sed -nE 's/.*Installing "([^"]*\.app).*/\1/p' | tail -n1)
  [ -n "$built" ] && [ -d "$built" ] ||
    fail "the iOS build's log names no built .app to install (see $OUT/build.log)"
  xcrun simctl install "$DEVICE" "$built" || fail "couldn't install $built on the simulator"
  xcrun simctl get_app_container "$DEVICE" "$APP_ID" >/dev/null 2>&1 ||
    fail "$APP_ID isn't on the simulator after installing $built"
}

if [ -n "${MAESTRO_APP:-}" ]; then
  [ -e "$MAESTRO_APP" ] || fail "MAESTRO_APP: no such file: $MAESTRO_APP"
  echo "Installing $MAESTRO_APP"
  if [ "$PLATFORM" = ios ]; then
    xcrun simctl install "$DEVICE" "$MAESTRO_APP"
  else
    adb -s "$DEVICE" install -r "$MAESTRO_APP" >/dev/null
  fi
elif [ "${MAESTRO_SKIP_BUILD:-}" = 1 ]; then
  : # the test build already installed
elif [ "$BUILD" = release ]; then
  if [ "$PLATFORM" = ios ]; then
    echo "Building the Release test build (ENVFILE=.env.e2e); the first build takes several minutes."
    (cd "$APP" && ENVFILE=.env.e2e node_modules/.bin/react-native run-ios --mode Release \
      --udid "$DEVICE" --no-packager) >"$OUT/build.log" 2>&1 ||
      fail "the iOS build failed (see $OUT/build.log)${SIM_NAME:+ on $SIM_NAME}"
    ios_install_built_app
  else
    abi=$(adb -s "$DEVICE" shell getprop ro.product.cpu.abi | tr -d '\r')
    apk=$(android_release_apk "$abi")
    adb -s "$DEVICE" install -r "$apk" >/dev/null
  fi
else
  echo "Building the test build (ENVFILE=.env.e2e); the first build takes several minutes."
  if [ "$PLATFORM" = ios ]; then
    (cd "$APP" && ENVFILE=.env.e2e node_modules/.bin/react-native run-ios \
      --udid "$DEVICE" --no-packager) >"$OUT/build.log" 2>&1 ||
      fail "the iOS build failed (see $OUT/build.log)${SIM_NAME:+ on $SIM_NAME}"
    ios_install_built_app
  else
    (cd "$APP" && ENVFILE=.env.e2e node_modules/.bin/react-native run-android \
      --deviceId "$DEVICE" --no-packager --active-arch-only) >"$OUT/build.log" 2>&1 ||
      fail "the Android build failed (see $OUT/build.log)"
  fi
fi
if [ "$PLATFORM" = android ] && [ "$BUILD" = debug ]; then
  adb -s "$DEVICE" reverse tcp:8081 tcp:8081 >/dev/null # Metro; the API goes to 10.0.2.2
fi

# ── Android: autofill off while the flows run ─────────────────────────────────
# An emulator with Google Play services (a local Pixel AVD) fills in forms: its popup over
# Login's email field hides the app from Maestro, which then can't find login-password, and
# every flow that signs in fails there. So the autofill service is switched off for the run
# and put back as it was on exit (cleanup). A device with none set ("null") is left alone.
if [ "$PLATFORM" = android ]; then
  autofill=$(adb -s "$DEVICE" shell settings get secure autofill_service </dev/null 2>/dev/null | tr -d '\r' || true)
  if [ -n "$autofill" ] && [ "$autofill" != null ]; then
    echo "Autofill ($autofill) is off for the run, and back on afterwards."
    AUTOFILL_WAS=$autofill # first, so a run stopped right after the switch still puts it back
    adb -s "$DEVICE" shell settings put secure autofill_service null </dev/null >/dev/null
  fi
fi

# ── CI: other apps' "isn't responding" dialogs ────────────────────────────────
# On a slow CI emulator the Pixel Launcher can hang about a minute after boot, and its dialog
# then covers the app for every flow left in the shard (docs/mobile-ui-test-plan.md, section
# 11). hide_error_dialogs doesn't help: Android reads it only when the device's configuration
# changes, so set after boot it does nothing. So while the flows run this looks every 5 s for
# another app's dialog and stops that app, which closes it (Android starts the launcher
# again). The app's own dialog is left, so a hang of the app still fails its flow, and so is
# Maestro's driver's (dev.mobile.maestro*), whose stop would end every flow left.
close_other_apps_anr() {
  local pkg
  while sleep 5 >/dev/null 2>&1; do
    adb -s "$DEVICE" shell dumpsys window windows </dev/null 2>/dev/null |
      sed -n 's/.*Application Not Responding: \([A-Za-z0-9_.]*\).*/\1/p' | sort -u |
      while IFS= read -r pkg; do
        case "$pkg" in "$APP_ID" | dev.mobile.maestro*) continue ;; esac
        echo "Closing $pkg's \"isn't responding\" dialog: stopping $pkg."
        adb -s "$DEVICE" shell am force-stop "$pkg" </dev/null >/dev/null 2>&1 || true
      done || true
  done
}
if [ "$PLATFORM" = android ] && [ "${CI:-}" = true ]; then
  close_other_apps_anr &
  pids+=($!)
fi

# ── the flows ─────────────────────────────────────────────────────────────────
args=(--device "$DEVICE" test --format junit --output "$OUT/report.xml" --test-output-dir "$OUT")

# The report's flows (testcase file= paths, relative to .maestro) by outcome. "failed": the
# first line is "unnamed" if a failed flow has no file= (it couldn't be run again), else
# "died" if every failure was Maestro's driver on the device dying (DeviceServerDiedException),
# else "other"; then each failed flow. "passed": each flow that passed. "count": how many flows
# the report has; "files": every flow in it. A flow counts as passed only with no <failure> or
# <error> and, where it has one, a status of SUCCESS or WARNING (so a cancelled flow is failed).
report_flows() { # failed|passed|count|files, report
  python3 - "$1" "$2" <<'PY'
import sys
import xml.etree.ElementTree as ET
mode, path = sys.argv[1], sys.argv[2]
other, failed, passed, cases = False, [], [], 0
for case in ET.parse(path).iter("testcase"):
    cases += 1
    flow = case.get("file") or ""
    failure = case.find("failure")
    if failure is None:
        failure = case.find("error")
    status = (case.get("status") or "SUCCESS").upper()
    if failure is None and status in ("SUCCESS", "WARNING"):
        passed.append(flow)
        continue
    failed.append(flow)
    text = "" if failure is None else (failure.get("message") or "") + (failure.text or "")
    if "DeviceServerDiedException" not in text:
        other = True
if mode == "count":
    print(cases)
elif mode == "files":
    print("\n".join(sorted(passed + failed)))
elif mode == "failed":
    print("unnamed" if not all(failed) else "other" if other else "died")
    print("\n".join(f for f in failed if f))
else:
    print("\n".join(f for f in passed if f))
PY
}

# The most flows a CI retry runs again. More failures than this is more likely a real break
# than a slow device, and on iOS (1-3 min a flow) re-running them all could pass the job's
# time limit. Flows that failed only because Maestro's driver died are always retried: that
# fails every flow left in the shard at once (run 50575566509, shard 3).
RETRY_MAX="${MAESTRO_RETRY_MAX:-5}"

# Runs the flows given. On CI, the flows that failed run once more, 30 s later, and the step
# passes if they all pass then. On the slow CI devices a flow can fail with its element on
# screen moments later: the wait ran out first (run 51636025883: REL-02 and TRN-02, iOS). A
# flow that passes only on the retry is named as flaky: a ::warning:: in the run and a line
# in the job summary, so it isn't hidden. Not retried: more than RETRY_MAX failures (unless
# all were the driver dying), or a device that's gone (nothing would run). Only when the
# flows given are flow files (CI's shards) and the report has every one of them: a flow
# Maestro never got to isn't in the report, so retrying only the failed ones could pass the
# step with it never run. The first attempt's report is kept as report-first.xml.
run_flows() {
  local status=0 failed kind retry=() flow flaky=() booted
  # A report left by an earlier run must not be read as this one's (a local CI=true run).
  rm -f "$OUT/report.xml" "$OUT/report-first.xml"
  maestro "${args[@]}" "$@" || status=$?
  if ((status == 0)) || [ "${CI:-}" != true ] || [ ! -f "$OUT/report.xml" ]; then
    return "$status"
  fi
  for flow in "$@"; do
    if [[ "$flow" != *.yaml ]]; then
      echo "Not retrying: the flows were given as $flow, not as flow files."
      return "$status"
    fi
  done
  if [ "$(report_flows count "$OUT/report.xml" 2>/dev/null)" != "$#" ]; then
    echo "Not retrying: the report doesn't have all $# flows (see $OUT/report.xml)."
    return "$status"
  fi
  failed=$(report_flows failed "$OUT/report.xml") || return "$status"
  kind=${failed%%$'\n'*}
  if [ "$kind" = unnamed ]; then
    echo "Not retrying: a failed flow has no file in the report."
    return "$status"
  fi
  while IFS= read -r flow; do
    [ -n "$flow" ] && retry+=("$flow")
  done < <(tail -n +2 <<<"$failed")
  ((${#retry[@]})) || return "$status"
  if [ "$kind" = other ] && ((${#retry[@]} > RETRY_MAX)); then
    echo "${#retry[@]} flows failed, more than $RETRY_MAX (MAESTRO_RETRY_MAX): not retrying."
    return "$status"
  fi
  if [ "$PLATFORM" = android ] && [ "$(adb -s "$DEVICE" get-state 2>/dev/null)" != device ]; then
    echo "The emulator is gone: not retrying."
    return "$status"
  fi
  if [ "$PLATFORM" = ios ]; then
    # Read whole first: with pipefail, grep -q stopping early could fail the pipe.
    booted=$(xcrun simctl list devices booted 2>/dev/null) || booted=
    if ! grep -qF "$DEVICE" <<<"$booted"; then
      echo "The simulator isn't booted any more: not retrying."
      return "$status"
    fi
  fi
  if [ "$kind" = died ]; then
    echo "Maestro's driver on the device died: running its ${#retry[@]} flows once more, in 30 s."
  else
    echo "Failed flows (${#retry[@]}): running them once more, in 30 s."
  fi
  printf '  %s\n' "${retry[@]}"
  sleep 30 # let a busy device settle first
  mv "$OUT/report.xml" "$OUT/report-first.xml"
  status=0
  maestro "${args[@]}" "${retry[@]}" || status=$?
  if ((status == 0)) && [ "$(report_flows files "$OUT/report.xml" 2>/dev/null)" != \
    "$(printf '%s\n' "${retry[@]}" | LC_ALL=C sort)" ]; then
    echo "The retry's report doesn't hold exactly the ${#retry[@]} flows run again (see $OUT/report.xml)."
    status=1
  fi
  if [ -f "$OUT/report.xml" ]; then
    local retried
    retried=$(printf '%s\n' "${retry[@]}")
    while IFS= read -r flow; do
      # Only a flow that was run again: one the report has but wasn't retried isn't flaky.
      [ -n "$flow" ] && grep -qxF -- "$flow" <<<"$retried" && flaky+=("$flow")
    done < <(report_flows passed "$OUT/report.xml")
  fi
  if ((${#flaky[@]})); then
    local title="Flaky Maestro flow" heading="Flaky Maestro flows" why="failed"
    if [ "$kind" = died ]; then
      title="Maestro flow retried after its driver died"
      heading="Maestro flows retried after the driver died" why="failed when Maestro's driver died"
    fi
    for flow in "${flaky[@]}"; do
      echo "::warning title=$title ($PLATFORM)::$flow $why, then passed on the retry (report-first.xml has the first failure)."
    done
    if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
      {
        echo "### $heading ($PLATFORM${SHARD:+, shard $SHARD})"
        echo
        echo "Passed only on the retry; they $why on the first attempt (see report-first.xml):"
        echo
        # shellcheck disable=SC2016 # Markdown code marks, not an expansion
        printf -- '- `%s`\n' "${flaky[@]}"
      } >>"$GITHUB_STEP_SUMMARY"
    fi
  fi
  return "$status"
}
cd "$APP/.maestro"
if [ -n "${MAESTRO_FLOWS:-}" ]; then
  read -r -a flows <<<"$MAESTRO_FLOWS"
  run_flows "${flows[@]}"
elif [ -n "$SHARD" ]; then
  # Every flow config.yaml runs (flows/**), or the smoke set's (tag `smoke` in the header,
  # before `---`), sorted the same way on every machine. Maestro still applies the tag too.
  [ "$SUITE" = smoke ] && args+=(--include-tags smoke)
  flows=()
  i=0
  while IFS= read -r flow; do
    if [ "$SUITE" = smoke ] &&
      ! awk '/^---/ { exit } /^[[:space:]]*-[[:space:]]*smoke[[:space:]]*$/ { found = 1; exit } END { exit !found }' "$flow"; then
      continue
    fi
    if ((i % SHARD_N == SHARD_I - 1)); then flows+=("$flow"); fi
    i=$((i + 1))
  done < <(find flows -name '*.yaml' | LC_ALL=C sort)
  ((${#flows[@]})) || fail "shard $SHARD has no flows"
  echo "Shard $SHARD: ${#flows[@]} flows"
  run_flows "${flows[@]}"
else
  [ "$SUITE" = smoke ] && args+=(--include-tags smoke)
  run_flows .
fi
