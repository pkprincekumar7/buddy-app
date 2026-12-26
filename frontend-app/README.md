# Superpower — React Native Frontend

React Native 0.89.1 / Expo 59 mobile app (Android & iOS), with Reanimated 4.8.

> **Working directory convention:** Every terminal command in this file assumes your current directory is the repo root (`buddy-app/`). If you just cloned the repo, run `cd buddy-app` first and stay there.

## Architecture at a glance

The app is a phone-width port of the web app in `frontend/` — same pages, flows, copy and colors.
`frontend-app/CLAUDE.md` is the full guide; in short:

- `src/screens/<Page>.tsx` mirrors `frontend/src/pages/<Page>.tsx`; routes are the web page names
  (`src/navigation/index.tsx`), and `src/lib/router.tsx` provides react-router's API
  (`useNavigate('/GrowthAreas/:id')`, `useParams`, …) on top of React Navigation.
- The data, prompt and hook files in `src/lib/**` and `src/hooks/**` are copies of the web's,
  with only platform edits; some files are the app's own (`router.tsx`, `toast.tsx`,
  `scrollLock.ts`…).
- Colors are generated from the web's `frontend/src/index.css`:
  `cd frontend-app && yarn theme:sync` rewrites `src/theme/tokens.generated.js`, which feeds both
  `tailwind.config.js` (NativeWind classes with the web's names) and `src/theme/index.ts`
  (`color`, `rgb()`, `hsl()`, `css()` helpers). Never hardcode a color in a component.
- Fonts are the web's Orbitron/Rajdhani files (`assets/fonts`), loaded in `App.tsx`.
- `/standards-review frontend-app` audits code against those rules, from
  `.claude/skills/standards-review/references/frontend-app-checklist.md`. That checklist names
  files here in full (`frontend-app/src/…`), so renaming one means updating it too; the skill
  path check (`./check.sh scripts`) fails until you do.

---

## Table of Contents

- [Prerequisites](#prerequisites)
- [First-Time Setup](#first-time-setup)
- [Windows Setup](#windows-setup)
- [Android](#android)
  - [One-Time Setup](#one-time-setup-android)
  - [Daily Workflow](#daily-workflow-android)
  - [When to Rebuild](#when-to-rebuild-android)
  - [Build a Debug APK](#build-a-debug-apk)
  - [Build a Release APK](#build-a-release-apk)
- [iOS](#ios)
  - [One-Time Setup](#one-time-setup-ios)
  - [Daily Workflow](#daily-workflow-ios)
  - [When to Rebuild](#when-to-rebuild-ios)
  - [Build an IPA](#build-an-ipa)
- [CI / CD (GitHub Actions)](#ci--cd-github-actions)
  - [Overview](#overview)
  - [GitHub Environment Setup](#github-environment-setup)
  - [Shared Variables](#shared-variables-both-android-and-ios)
  - [Android-Specific Secrets](#android-specific-secrets)
  - [Apple Developer Account](#apple-developer-account)
  - [iOS-Specific Settings](#ios-specific-settings)
  - [Running a Build](#running-a-build)
  - [Retrieving Build Artifacts](#retrieving-build-artifacts)
  - [AWS OIDC Setup](#aws-oidc-setup-one-time-per-aws-account)
- [Testing](#testing)
- [Environment Variables](#environment-variables)
- [Google Sign-In Setup](#google-sign-in-setup)
- [Troubleshooting](#troubleshooting)
  - [`INSTALL_FAILED_INSUFFICIENT_STORAGE`](#install_failed_insufficient_storage)

---

## Prerequisites

| Tool           | Required version            | Check command         |
| -------------- | --------------------------- | --------------------- |
| Node.js        | 22.13.0 or higher           | `node --version`      |
| npm            | 9 or higher                 | `npm --version`       |
| yarn           | 1.22 or higher              | `yarn --version`      |
| Java JDK       | 17 (LTS)                    | `java -version`       |
| Homebrew       | any (macOS only)            | `brew --version`      |
| Android Studio | Hedgehog (2023.1) or newer  | —                     |
| Xcode          | 26.4 or newer (macOS only)  | `xcodebuild -version` |
| CocoaPods      | 1.16.x (macOS only, see `ios/Podfile.lock`) | `pod --version`  |

---

## First-Time Setup

Run once after cloning the repo (from inside `buddy-app/`):

If you don't have yarn installed, install it first:

```bash
npm install -g yarn
```

Then install project dependencies:

```bash
cd frontend-app
yarn install
```

Create the `.env` file at `frontend-app/.env` (`cp frontend-app/.env.example frontend-app/.env`, then fill it in):

```
API_URL=http://localhost:8088
GOOGLE_CLIENT_ID=
IOS_CLIENT_ID=
# CDN_BASE_URL: leave unset in dev (it falls back to the web Vite dev server on port 5173)
```

> `8088` is the local gateway (`docker compose up -d --build` from the repo root, or `docker compose --env-file .env --env-file .env.test up -d --build` for the local stand-ins: see [Manual and test modes](../docs/getting-started.md#manual-and-test-modes)), which routes each `/api/*` path to its service.
> **Android emulator:** `localhost` works after running `adb reverse tcp:8081 tcp:8081 && adb reverse tcp:8088 tcp:8088` once per emulator boot (see Daily Workflow below).
> **iOS simulator:** `localhost:8088` works directly — no tunnel needed; the simulator shares the Mac's network stack.
> **Physical device (Android or iOS):** Replace `localhost` with your Mac's LAN IP e.g. `http://192.168.1.10:8088` and rebuild.

---

## Windows Setup

> iOS builds are **not possible on Windows** — Xcode and CocoaPods are macOS-only. Android development works fully on Windows.

yarn works on Windows. All commands in this README work in **PowerShell** or **Git Bash** (recommended).

### Prerequisites (Windows)

| Tool           | Install                                                                |
| -------------- | ---------------------------------------------------------------------- |
| Node.js 22.13+ | [nodejs.org](https://nodejs.org) or `winget install OpenJS.NodeJS.LTS` |
| yarn           | `npm install -g yarn`                                                  |
| Java JDK 17    | `winget install EclipseAdoptium.Temurin.17.JDK`                        |
| Android Studio | [developer.android.com/studio](https://developer.android.com/studio)   |
| Git            | `winget install Git.Git`                                               |

### Windows-Specific Environment Variables

Add to your **System Environment Variables** (Search → "Edit the system environment variables" → Environment Variables):

```
ANDROID_HOME   = C:\Users\<YourUser>\AppData\Local\Android\Sdk
```

Add to **Path**:

```
%ANDROID_HOME%\platform-tools
%ANDROID_HOME%\emulator
C:\Program Files\Eclipse Adoptium\jdk-17\bin   (adjust to your JDK install path)
```

Reload your terminal after saving. Verify:

```powershell
adb --version
java -version   # must print 17.x.x
```

### Run on Windows

The same commands work on Windows:

```powershell
# Install dependencies
cd frontend-app
yarn install

# Start Metro (Terminal 1)
yarn start

# ADB tunnels + build (Terminal 2 — emulator must be running)
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8088 tcp:8088
yarn android
```

> **Note:** If `adb` is not recognised, the `ANDROID_HOME\platform-tools` entry is missing from Path. Re-check the environment variable setup above.

---

## Android

### One-Time Setup (Android)

#### Step 1 — Install Android Studio

```bash
brew install --cask android-studio
```

Or download from https://developer.android.com/studio

#### Step 2 — Configure SDK and NDK

Open Android Studio → **Tools → SDK Manager** and install:

**SDK Platforms tab:**

- Android API Level 37 (the app compiles against it; it targets 36)

**SDK Tools tab** (enable _Show Package Details_ to see version numbers):

- Android SDK Build-Tools **37.x**
- NDK (Side by side) → **28.2.13676358** (exact version required)
- Android Emulator
- Android SDK Platform-Tools

#### Step 3 — Set Shell Environment Variables

Add to `~/.zshrc` (or `~/.bash_profile`):

```bash
export ANDROID_HOME=$HOME/Library/Android/sdk
export PATH=$PATH:$ANDROID_HOME/emulator
export PATH=$PATH:$ANDROID_HOME/platform-tools
```

**Java 17 is required by Gradle.** If you have multiple JDKs installed (common when Java 8 was installed earlier), pin `JAVA_HOME` explicitly:

```bash
# Find all installed JDKs
/usr/libexec/java_home -V

# Pin to Java 17 — use the path printed for your Java 17 install, e.g.:
export JAVA_HOME=/Library/Java/JavaVirtualMachines/amazon-corretto-17.jdk/Contents/Home
```

Add the `JAVA_HOME` line to `~/.zshrc` so it persists across sessions.

Reload and verify:

```bash
source ~/.zshrc
adb --version
java -version   # must print 17.x.x — if it prints 1.8 the JAVA_HOME export is missing
```

#### Step 4 — Create a Virtual Device

Android Studio → **Device Manager → Create Virtual Device**.

1. Select hardware: choose **Pixel 7** → Next
2. Select system image: choose **API 34 (Android 14)** — click **Download** next to it if not already installed (~1.5 GB), wait for it to finish, then select it → Next
3. Finish the wizard — the new virtual device appears in Device Manager

Recommended: **Pixel 7, API 34 with Google Play** system image (required for Google Sign-In on the emulator).

> This app has heavy native modules (Skia, Reanimated). ABI splits are configured so the debug APK is ~60 MB (arm64-v8a only). First build takes 10–20 minutes; subsequent builds take 1–3 minutes.

#### Step 5 — First Build and Install

Start the emulator in Android Studio first, then open **two terminals**:

```bash
# Terminal 1 — ADB tunnels + Metro
cd frontend-app
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8088 tcp:8088
yarn start

# Terminal 2 — build, install, and launch the app
cd frontend-app
yarn android
```

`yarn android` compiles the APK with Gradle, installs it on the running emulator, and launches the app automatically. First build takes 10–20 minutes; subsequent builds take 1–3 minutes.

---

### Daily Workflow (Android)

Every time you come back to work, follow these steps in order:

**Step 1 — Start the backend**

```bash
docker compose up -d --build   # from the repo root: manual mode (Atlas, real S3); see docs/getting-started.md
```

For the local stand-ins (the `mongo` container and Moto) instead:

```bash
docker compose --env-file .env --env-file .env.test up -d --build
```

**Step 2 — Start the Android emulator**

Open Android Studio → Device Manager → click the play button on your virtual device. Wait for it to fully boot to the home screen.

**Step 3 — Set up the ADB reverse tunnel**

```bash
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8088 tcp:8088
```

This makes `localhost:8081` (Metro) and `localhost:8088` (the API gateway) inside the emulator point to your Mac. **Run both once every time the emulator starts** — without `8081` the app shows a blank screen; without `8088` API calls fail with "Network request failed".

**Step 4 — Start Metro**

```bash
cd frontend-app
yarn start
```

**Step 5 — Launch the app**

If this is your first time back after the initial build, the app is already installed — just tap its icon or run:

```bash
adb shell am start -n com.superpowerapp/.MainActivity
```

If you need to rebuild (e.g. after a native change or new device), run `yarn android` from `frontend-app/` instead. The app connects to Metro automatically and loads.

**Step 6 — Make changes**

Edit any `.ts` / `.tsx` file and save. Metro hot-reloads instantly — no rebuild needed for JS changes. If a change doesn't appear, press `r` in the Metro terminal.

---

### When to Rebuild (Android)

| What changed                   | Action required                            |
| ------------------------------ | ------------------------------------------ |
| `.ts` / `.tsx` / `.js` file    | Nothing — Metro hot-reloads on save        |
| Change not appearing           | Press `r` in the Metro terminal            |
| Still not appearing after `r`  | `yarn start --reset-cache` then press `r`  |
| New JS-only package            | `yarn add <package>` → press `r`           |
| New native package             | `yarn add <package>` → rebuild (see below) |
| `.env` file changed            | Rebuild (see below)                        |
| `android/build.gradle` changed | Rebuild (see below)                        |

**Rebuild command** (use this whenever a rebuild is needed):

```bash
cd frontend-app
yarn android
```

`yarn android` builds, installs, and launches the app in one step. Make sure Metro (`yarn start`) is already running in a separate terminal.

**Manual rebuild (use when troubleshooting build errors or after native module issues):**

```bash
cd frontend-app/android
rm -rf app/build
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

> **Why `rm -rf app/build` and not `./gradlew clean`?** > `./gradlew clean` wipes build artifacts from all modules including `react-native-reanimated`. This causes a CMake prefab error on the next build. Deleting only `app/build` keeps library artifacts intact and avoids this issue.

**If you get a CMake / prefab ordering error:**

```bash
cd frontend-app/android
./gradlew :react-native-reanimated:assembleDebug
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

**Nuclear reset (last resort):**

```bash
cd frontend-app/android
rm -rf app/build ~/.gradle/caches
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

---

### Build a Debug APK

A debug APK can be shared and installed on any Android device with _Install from Unknown Sources_ enabled.

```bash
cd frontend-app/android
./gradlew assembleDebug
```

APK location:

```
frontend-app/android/app/build/outputs/apk/debug/app-arm64-v8a-debug.apk   ← Apple Silicon Mac emulator + any physical ARM64 Android device
```

It builds only arm64-v8a. For an Intel Mac's x86_64 emulator, build that one instead:
`./gradlew assembleDebug -PsplitAbis=x86_64`, which gives `app-x86_64-debug.apk`.

Install on a connected device or emulator:

```bash
cd frontend-app/android

# Apple Silicon Mac (M1/M2/M3/M4) — emulator OR physical Android device
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk

# Intel Mac — emulator only (after assembleDebug -PsplitAbis=x86_64)
adb install -r app/build/outputs/apk/debug/app-x86_64-debug.apk
```

> **Using a physical device?** Update `.env` to use your Mac's LAN IP (`http://192.168.x.x:8088`) instead of `localhost`, then rebuild the APK. No `adb reverse` is needed for physical devices.

---

### Build a Release APK

Required for Play Store submission. Needs a signed keystore.

#### Step 1 — Generate a release keystore (one time only)

```bash
keytool -genkeypair -v \
  -keystore frontend-app/android/app/superpower-release.keystore \
  -alias superpower \
  -keyalg RSA -keysize 2048 \
  -validity 10000
```

Keep the keystore file and passwords safe — required for every future release.

#### Step 2 — Add credentials to `android/gradle.properties`

```properties
SUPERPOWER_RELEASE_STORE_FILE=superpower-release.keystore
SUPERPOWER_RELEASE_KEY_ALIAS=superpower
SUPERPOWER_RELEASE_STORE_PASSWORD=your_store_password
SUPERPOWER_RELEASE_KEY_PASSWORD=your_key_password
```

#### Step 3 — Update signing config in `android/app/build.gradle`

```groovy
signingConfigs {
    release {
        storeFile file(SUPERPOWER_RELEASE_STORE_FILE)
        storePassword SUPERPOWER_RELEASE_STORE_PASSWORD
        keyAlias SUPERPOWER_RELEASE_KEY_ALIAS
        keyPassword SUPERPOWER_RELEASE_KEY_PASSWORD
    }
}
buildTypes {
    release {
        signingConfig signingConfigs.release
        minifyEnabled enableProguardInReleaseBuilds
        shrinkResources enableProguardInReleaseBuilds
        proguardFiles getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"
    }
}
```

#### Step 4 — Build

```bash
cd frontend-app/android
./gradlew assembleRelease
```

Output:

```
frontend-app/android/app/build/outputs/apk/release/app-arm64-v8a-release.apk
```

---

## iOS

> iOS builds require macOS 13 (Ventura) or newer.

### One-Time Setup (iOS)

#### Step 1 — Install Xcode

Install Xcode 26.4 or newer from the Mac App Store (CI uses 27.3; 26.3 and older can't build Expo SDK 59's Swift 6.3 module selectors), then:

```bash
sudo xcodebuild -license accept
xcode-select --install
```

#### Step 2 — Install an iOS Simulator

After installing Xcode, you need to download at least one iOS simulator runtime — Xcode does **not** include one by default.

**Xcode 26+:**

```
Xcode → Settings (⌘,) → Platforms → click + → iOS → Download
```

**Xcode 14 and below:**

```
Xcode → Preferences (⌘,) → Components → download iOS simulator
```

Download the newest iOS runtime your Xcode offers (iOS 27.x with Xcode 27.3, ~7 GB). Wait for the download to complete before running the app.

Verify a simulator is available:

```bash
xcrun simctl list devices available
```

You should see entries like `iPhone 17 (... Booted)` or similar. If the list is empty, the simulator runtime did not finish downloading — go back to Xcode and wait.

> **Tip:** If you don't see a `+` button in Xcode → Settings → Platforms, go to **Xcode → Settings → Accounts** and sign in with your Apple ID first, then come back to Platforms.

#### Step 3 — Install CocoaPods and Ruby

The macOS system Ruby is too old. Use `rbenv`:

```bash
brew install rbenv ruby-build
echo 'export PATH="$HOME/.rbenv/bin:$PATH"' >> ~/.zshrc
echo 'eval "$(rbenv init - zsh)"' >> ~/.zshrc
source ~/.zshrc
rbenv install 3.3.0
rbenv global 3.3.0
gem install cocoapods
```

Verify:

```bash
ruby --version   # must print 3.3.0 — if it prints an older version, the PATH export is missing
pod --version    # should print 1.16.x
```

> **If `ruby --version` still shows the old version after reloading**, the rbenv shims are not first in your PATH. Confirm both lines are in `~/.zshrc` and run `source ~/.zshrc` again.

#### Step 4 — Install iOS Dependencies (CocoaPods)

Pod installation is handled automatically when you run `yarn ios`. You do **not** need to run `pod install` manually — calling it directly is deprecated in React Native.

If you ever need to install pods without running the full build (e.g. after adding a native package):

```bash
cd frontend-app
npx pod-install
```

> First pod install takes 5–15 minutes — compiles native modules (Skia, Reanimated, Notifee).

Always open the **workspace**, never the project file. To open it in Xcode:

```bash
open frontend-app/ios/Superpower.xcworkspace
```

> Do not try to execute the `.xcworkspace` file directly in the terminal — use the `open` command above.

#### Step 5 — First Run

Open two terminals (both from `buddy-app/`):

```bash
# Terminal 1 — keep running
cd frontend-app
yarn start

# Terminal 2 — builds, installs pods, and launches the app
cd frontend-app
yarn ios
```

> First run takes 10–20 minutes — compiles native modules. Subsequent runs take 1–3 minutes.

To target a specific simulator:

```bash
yarn ios --simulator="iPhone 17"
```

List available simulators if unsure of the name:

```bash
xcrun simctl list devices available
```

---

### Daily Workflow (iOS)

**Step 1 — Start the backend**

```bash
docker compose up -d --build   # from the repo root: manual mode (Atlas, real S3); see docs/getting-started.md
```

For the local stand-ins (the `mongo` container and Moto) instead:

```bash
docker compose --env-file .env --env-file .env.test up -d --build
```

**Step 2 — Start Metro (Terminal 1)**

```bash
cd frontend-app
yarn start
```

**Step 3 — Launch the app (Terminal 2)**

```bash
cd frontend-app
yarn ios
```

Or open a specific simulator:

```bash
cd frontend-app
yarn ios --simulator="iPhone 17"
```

**Step 4 — Make changes**

Edit any `.ts` / `.tsx` file and save. Metro hot-reloads instantly. Press `r` in the Metro terminal if a change doesn't appear.

---

### When to Rebuild (iOS)

| What changed                | Action required                                                    |
| --------------------------- | ------------------------------------------------------------------ |
| `.ts` / `.tsx` / `.js` file | Nothing — Metro hot-reloads on save                                |
| Change not appearing        | Press `r` in the Metro terminal                                    |
| New JS-only package         | `yarn add <package>` → press `r`                                   |
| New native package          | `yarn add <package>` → `yarn ios` (handles pod install internally) |
| `ios/Podfile` changed       | `yarn ios` (handles pod install internally)                        |
| `.env` file changed         | `yarn ios` (full rebuild)                                          |

**Full clean rebuild (after config or native changes):**

```bash
cd frontend-app/ios
pod deintegrate && pod install
cd ..
yarn ios
```

**Nuclear clean (clears Xcode DerivedData):**

```bash
rm -rf ~/Library/Developer/Xcode/DerivedData
cd frontend-app/ios
pod deintegrate && pod install
cd ..
yarn ios
```

---

### Build an IPA

Requires an **Apple Developer account** ($99/year).

#### Via Xcode (recommended)

1. Open `frontend-app/ios/Superpower.xcworkspace`
2. Set scheme to **Superpower**, destination to **Any iOS Device (arm64)**
3. **Product → Archive**
4. In the Organizer → **Distribute App**
   - **Ad Hoc** — install directly on registered test devices
   - **TestFlight** — Apple's beta testing platform
5. Follow the wizard — Xcode signs and exports the `.ipa`

#### Via command line

```bash
# Bundle JS
cd frontend-app
npx react-native bundle \
  --entry-file index.js --platform ios --dev false \
  --bundle-output ios/main.jsbundle --assets-dest ios

# Archive
xcodebuild -workspace ios/Superpower.xcworkspace -scheme Superpower \
  -sdk iphoneos -configuration Release \
  -archivePath build/Superpower.xcarchive archive

# Export IPA
xcodebuild -exportArchive \
  -archivePath build/Superpower.xcarchive \
  -exportOptionsPlist ios/ExportOptions.plist \
  -exportPath build/ipa
```

`ios/ExportOptions.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>      <string>ad-hoc</string>
  <key>teamID</key>      <string>YOUR_APPLE_TEAM_ID</string>
  <key>destination</key> <string>export</string>
</dict>
</plist>
```

---

## CI / CD (GitHub Actions)

### Overview

Two workflow files build and publish the mobile app to S3:

| Workflow          | File                                      | Runner                  | Output |
| ----------------- | ----------------------------------------- | ----------------------- | ------ |
| Build Android APK | `.github/workflows/build-android-apk.yml` | `ubuntu-latest`         | `.apk` |
| Build iOS IPA     | `.github/workflows/build-ios-ipa.yml`     | `xcode-27` (Xcode 27.3) | `.ipa` |

Both are triggered manually from **GitHub → Actions → select workflow → Run workflow**, and require choosing an environment (`dev`, `sbx`, `stg`, or `prod`). The built artifact is uploaded both as a **GitHub Actions artifact** (retained 14 days) and pushed to the **S3 backend bucket**. A `prod` run is refused unless it's started from the default branch (`main`), since the Android one replaces the APK parents download; CI status isn't checked. The release APK is arm64-v8a only (Play requires 64-bit).

The `new-environment` Claude skill (`.claude/skills/`) names both files. If you rename one, update
the skill in the same change: `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI)
fails until you do.

---

### GitHub Environment Setup

Before running either workflow, configure variables (and, for iOS, secrets) in each GitHub environment. Go to **GitHub repository → Settings → Environments → select environment → Add variable** (or **Add secret**).

Environments used: `dev`, `sbx`, `stg`, `prod`. Each environment needs its own copy of the values below.

---

### Shared Variables (both Android and iOS)

Add these as **variables** (the workflows read `vars.*`; none is a credential) to **every** environment that will run CI builds.

| Variable             | Description                                     | Example                                               |
| -------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| `SUBDOMAIN`          | CloudFront subdomain prefix                     | `superpower`                                          |
| `DOMAIN_NAME`        | Root domain                                     | `learning-dev.com`                                    |
| `GOOGLE_CLIENT_ID`   | Web OAuth 2.0 Client ID (same value as `.env`)  | `491922250866-xxx.apps.googleusercontent.com`         |
| `ROLE_ARN`           | AWS IAM role ARN for GitHub OIDC authentication | `arn:aws:iam::123456789012:role/github-superpower-ci` |
| `ASSETS_BUCKET_NAME` | S3 bucket where APK / IPA files are uploaded    | `superpower-assets-dev`                               |

**How the API URL is derived at build time:**

```
prod  →  https://{SUBDOMAIN}.{DOMAIN_NAME}              e.g. https://superpower.learning-dev.com
other →  https://{SUBDOMAIN}-{env}.{DOMAIN_NAME}        e.g. https://superpower-dev.learning-dev.com
```

This value is written into `frontend-app/.env` as both `API_URL` and `CDN_BASE_URL` at the start of every workflow run. The iOS workflow additionally writes `IOS_CLIENT_ID`, which it requires (for Google Sign-In on iOS, once it's turned on there; see [Google Sign-In Setup](#google-sign-in-setup)).

---

### Android-Specific Secrets

The current release build uses the **debug keystore** for signing (suitable for direct device installation and testing). **No additional secrets are needed** beyond the shared set above.

For Play Store submission in the future, replace the debug keystore with a production keystore and add these secrets:

| Secret                      | Description                                       |
| --------------------------- | ------------------------------------------------- |
| `ANDROID_KEYSTORE_BASE64`   | Base64-encoded `.jks` release keystore            |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore store password                           |
| `ANDROID_KEY_ALIAS`         | Key alias inside the keystore (e.g. `superpower`) |
| `ANDROID_KEY_PASSWORD`      | Key password                                      |

These are the names the comment in `build-android-apk.yml` (above "Build release APK") uses.

See [Build a Release APK](#build-a-release-apk) for keystore generation instructions.

---

### Apple Developer Account

#### Free account vs. paid program

Apple offers two tiers. The CI/CD workflow requires the **paid program**.

| Capability                                                                               | Free Apple ID | Paid ($99 / year) |
| ---------------------------------------------------------------------------------------- | ------------- | ----------------- |
| Run app on **your own device** via Xcode                                                 | ✅            | ✅                |
| Provisioning profile expires after **7 days** (app stops launching; reinstall via Xcode) | ⚠️            | No expiry         |
| Max **3 apps** on your device at once                                                    | ⚠️            | Unlimited         |
| **Distribution certificate** (required by CI)                                            | ❌            | ✅                |
| **Ad Hoc provisioning profile** (required by CI)                                         | ❌            | ✅                |
| **TestFlight** beta distribution                                                         | ❌            | ✅                |
| **App Store** submission                                                                 | ❌            | ✅                |
| Push notifications, CloudKit, etc.                                                       | ❌            | ✅                |

The `build-ios-ipa.yml` workflow creates an Ad Hoc `.ipa` and requires both a **Distribution certificate** and an **Ad Hoc provisioning profile** — both are locked behind the paid program.

#### How to enroll

1. Go to [developer.apple.com/programs/enroll](https://developer.apple.com/programs/enroll)
2. Sign in with the **company Apple ID** (not a personal one — the account owns all certificates and profiles)
3. Choose **Organization** enrollment if building under a company name (requires a D-U-N-S number); choose **Individual** for a solo developer
4. Pay the $99 / year fee
5. Wait for approval (usually instant for Individual; 2–5 days for Organization)

> One enrollment covers all apps built under that team. The **Team ID** shown after enrollment is the team the provisioning profile belongs to; the build reads it from the profile (`IOS_APPLE_TEAM_ID` in GitHub is an optional check).

#### Testing on a real device without the paid program

If you want to test on a physical iPhone during local development before enrolling:

1. Connect the iPhone to your Mac via USB
2. Open `frontend-app/ios/Superpower.xcworkspace` in Xcode
3. Select your device in the scheme toolbar (top left)
4. **Signing & Capabilities** → set Team to your free Apple ID
5. Click **Run** — Xcode signs and installs directly
6. The provisioning profile is valid for **7 days** — after that the app stops launching and Xcode reinstalls it automatically on the next run

This is fine for development testing on your own device. CI builds and distributing to other testers both require the paid account.

---

### iOS-Specific Settings

iOS builds need one extra **variable** and three extra **secrets** in each GitHub environment, on top of the shared set. The client ID isn't a credential (it ships inside the app), so it's a variable, like `GOOGLE_CLIENT_ID`. The signing Team ID is read from the provisioning profile, so `IOS_APPLE_TEAM_ID` is optional: set it only if you want the build to check the profile belongs to that team. The steps below show how to get each one.

| Name                              | Kind     | Description                                                              |
| --------------------------------- | -------- | ------------------------------------------------------------------------ |
| `IOS_CLIENT_ID`                   | variable | Google iOS OAuth 2.0 Client ID (same value as `IOS_CLIENT_ID` in `.env`) |
| `IOS_APPLE_TEAM_ID` (optional)    | variable | 10-character Apple Developer Team ID; checked against the profile's      |
| `IOS_CERTIFICATE_P12_BASE64`      | secret   | Base64-encoded Apple Distribution certificate (`.p12`)                   |
| `IOS_CERTIFICATE_PASSWORD`        | secret   | Password chosen when exporting the `.p12`                                |
| `IOS_PROVISIONING_PROFILE_BASE64` | secret   | Base64-encoded Ad Hoc provisioning profile (`.mobileprovision`)          |

#### Step 1 — Find your Apple Team ID

1. Go to [developer.apple.com](https://developer.apple.com) → **Account**
2. Under **Membership Details**, copy the **Team ID** (10 characters, e.g. `ABCD1234EF`)
3. Optional: add it as the `IOS_APPLE_TEAM_ID` **variable** in each GitHub environment. The build reads the Team ID from the provisioning profile (Step 4); with this set, it also checks the profile is this team's

#### Step 2 — Create and export a Distribution certificate

1. Go to [developer.apple.com](https://developer.apple.com) → **Certificates, IDs & Profiles → Certificates → +**
2. Select **Apple Distribution** → Continue
3. Follow the CSR instructions (Keychain Access → Certificate Assistant → Request a Certificate from a Certificate Authority)
4. Upload the `.certSigningRequest` file → Download the resulting `.cer`
5. Double-click the `.cer` to add it to **Keychain Access**
6. In Keychain Access → **My Certificates** → right-click the certificate entry → **Export** → save as `.p12` with a strong password
7. Base64-encode it and copy to clipboard:
   ```bash
   # macOS — result is copied to clipboard
   base64 -i /path/to/certificate.p12 | pbcopy
   ```
8. Paste the clipboard value as `IOS_CERTIFICATE_P12_BASE64`. Add the export password as `IOS_CERTIFICATE_PASSWORD`.

#### Step 3 — Register test devices (Ad Hoc only)

Ad Hoc distribution requires each test device's UDID to be registered:

1. **Devices → +** in the Apple Developer portal
2. Enter the device name and UDID
   - On iPhone/iPad: **Settings → General → VPN & Device Management → [device name]** — or connect to Mac and run `system_profiler SPUSBDataType | grep -A 5 "iPhone"`

#### Step 4 — Create an Ad Hoc provisioning profile

1. Go to **Profiles → +** → select **Ad Hoc** under Distribution → Continue
2. Select the App ID for this app (`com.superpowerapp`) → Continue
3. Select the **Distribution certificate** created in Step 2 → Continue
4. Select the **registered test devices** from Step 3 → Continue
5. Name the profile (e.g. `Superpower Ad Hoc Dev`) → **Generate** → Download
6. Base64-encode it and copy to clipboard:
   ```bash
   # macOS — result is copied to clipboard
   base64 -i /path/to/SuperpowerAdHocDev.mobileprovision | pbcopy
   ```
7. Paste as `IOS_PROVISIONING_PROFILE_BASE64`

> **Bundle ID note:** The app's bundle ID is `com.superpowerapp` (iOS and Android). The provisioning profile must be issued for exactly that ID, and it's also the `provisioningProfiles` key inside `build-ios-ipa.yml` — if the ID ever changes, update both.

---

### Running a Build

1. Go to the **GitHub repository → Actions** tab
2. Select **Build Android APK** or **Build iOS IPA** from the left sidebar
3. Click **Run workflow** → choose environment (`dev`, `sbx`, `stg`, or `prod`) → **Run workflow**

Approximate build times:

| Platform | Cached run | Cold run (no cache) |
| -------- | ---------- | ------------------- |
| Android  | ~8 min     | ~20 min             |
| iOS      | ~15 min    | ~50 min             |

---

### Retrieving Build Artifacts

**GitHub artifact** (retained for 14 days):

Go to the completed workflow run → scroll to the **Artifacts** section at the bottom of the page → download the zip.

Artifact name format:

```
superpower-android-{env}-{git-sha}
superpower-ios-{env}-{git-sha}
```

**S3** (timestamped; Android keeps the newest 5 APKs, `APKS_KEPT` in `build-android-apk.yml`, and `latest.json` points to the newest; iOS keeps every IPA):

```
s3://{ASSETS_BUCKET_NAME}/app-assets/applications/android/app-release-YYYY-MM-DD-HH-MM-SS.apk
s3://{ASSETS_BUCKET_NAME}/app-assets/applications/ios/Superpower-YYYY-MM-DD-HH-MM-SS.ipa
```

List and download from S3:

```bash
# List all Android builds in the dev bucket
aws s3 ls s3://superpower-assets-dev/app-assets/applications/android/

# Download a specific Android build
aws s3 cp s3://superpower-assets-dev/app-assets/applications/android/app-release-2026-05-28-10-30-00.apk ./

# List all iOS builds in the dev bucket
aws s3 ls s3://superpower-assets-dev/app-assets/applications/ios/

# Download a specific iOS build
aws s3 cp s3://superpower-assets-dev/app-assets/applications/ios/Superpower-2026-05-28-10-30-00.ipa ./
```

---

### AWS OIDC Setup (one-time, per AWS account)

The `ROLE_ARN` variable names an IAM role configured for GitHub OIDC. This is a one-time setup per AWS account. If it hasn't been done yet:

**1 — Add the GitHub OIDC provider in IAM**

- AWS Console → **IAM → Identity providers → Add provider**
- Provider type: **OpenID Connect**
- Provider URL: `https://token.actions.githubusercontent.com`
- Audience: `sts.amazonaws.com`

**2 — Create an IAM role**

Create a role with the following trust policy (replace `YOUR_ORG` and `buddy-app`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws:iam::{ACCOUNT_ID}:oidc-provider/token.actions.githubusercontent.com"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringLike": {
          "token.actions.githubusercontent.com:sub": "repo:YOUR_ORG/buddy-app:*"
        },
        "StringEquals": {
          "token.actions.githubusercontent.com:aud": "sts.amazonaws.com"
        }
      }
    }
  ]
}
```

**3 — Attach a permissions policy**

The role needs at minimum (the Android run also lists the APKs and deletes all but the newest 5):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::{ASSETS_BUCKET_NAME}/app-assets/applications/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::{ASSETS_BUCKET_NAME}",
      "Condition": { "StringLike": { "s3:prefix": "app-assets/applications/android/*" } }
    }
  ]
}
```

**4 — Add the Role ARN as a variable**

Copy the Role ARN (format: `arn:aws:iam::123456789012:role/role-name`) and add it as the `ROLE_ARN` **variable** in each GitHub environment (the workflows read `vars.ROLE_ARN`).

---

## Testing

From `frontend-app/`: `yarn test` (Jest), `yarn test:coverage` (with the coverage floor, as CI),
`yarn lint`, `yarn typecheck`. The device flows (Maestro, on a simulator or emulator, against a
stand-in API) run from the repo root with `./check.sh maestro-android` / `maestro-ios`. Every
command, setting and the CI setup: [TESTING.md](TESTING.md).

---

## Environment Variables

Managed by `react-native-config`. File location: `frontend-app/.env`

| Variable           | Description                               | Local dev value           |
| ------------------ | ----------------------------------------- | ------------------------- |
| `API_URL`          | API base URL (the local gateway)          | `http://localhost:8088`   |
| `CDN_BASE_URL`     | CDN base URL for static assets            | unset (Vite dev server, port 5173) |
| `GOOGLE_CLIENT_ID` | Google Web OAuth 2.0 Client ID            | from Google Cloud Console |
| `IOS_CLIENT_ID`    | Google iOS OAuth 2.0 Client ID (iOS only) | from Google Cloud Console |
| `E2E`              | Maestro test build only (`.env.e2e`, via `ENVFILE=.env.e2e`) | unset |
| `POLL_TIMEOUT_MS`  | Maestro test build only: a shorter generation deadline (default 5 minutes) | unset |

**Important rules:**

- Changing `.env` always requires a **native rebuild** (`yarn android` for Android, `yarn ios` for iOS)
- `yarn start --reset-cache` alone is **not** enough after a `.env` change
- For Android emulator, always run `adb reverse tcp:8081 tcp:8081 && adb reverse tcp:8088 tcp:8088` after starting the emulator — `8081` is Metro (blank screen without it), `8088` is the API gateway
- For a real physical device (Android or iOS), replace `localhost` with your Mac's LAN IP: `http://192.168.x.x:8088`

---

## Google Sign-In Setup

Google Sign-In works on **Android** via `@react-native-google-signin/google-signin`. On iOS the button is hidden in every build for now (`GOOGLE_SUPPORTED` in `src/screens/Login.tsx`), so the iOS steps below (3 and 5) only prepare for turning it on there; `build-ios-ipa.yml` already requires `IOS_CLIENT_ID`. The JS code is already wired up. The steps below are a one-time registration in Google Cloud Console.

### How it works

- The app is configured with a **Web OAuth Client ID** (`GOOGLE_CLIENT_ID` in `.env`), used by both platforms so the backend can verify the `idToken` server-side.
- **Android** additionally requires an **Android OAuth Client ID** registered for each signing certificate's SHA-1 fingerprint. Google uses this to authorise the APK at runtime — you do not reference it in code.
- **iOS** additionally requires an **iOS OAuth Client ID** (`IOS_CLIENT_ID` in `.env`) registered for the app's Bundle ID. This is passed as `iosClientId` in `GoogleSignin.configure()` at app startup. There's no built-in fallback ID: without `IOS_CLIENT_ID`, `App.tsx` skips `configure()` on iOS. The Sign-In button is hidden on iOS either way, so nothing there calls sign-in yet.
- On sign-in, the native sheet returns an `idToken` which is sent to the backend's `/api/v1/auth/google` endpoint for verification.

---

### Step 1 — Get the SHA-1 fingerprint of your keystore (Android only)

**Debug keystore** (for emulator and debug APKs):

```bash
cd frontend-app/android
keytool -list -v \
  -keystore app/debug.keystore \
  -alias androiddebugkey \
  -storepass android \
  -keypass android \
  | grep SHA1
```

Example output:

```
SHA1: AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD
```

**Release keystore** (for release APKs — run after generating your release keystore):

```bash
cd frontend-app/android
keytool -list -v \
  -keystore app/superpower-release.keystore \
  -alias superpower \
  | grep SHA1
```

---

### Step 2 — Create an Android OAuth Client ID in Google Cloud Console

Do this once for the debug keystore, and again later for the release keystore.

1. Go to [console.cloud.google.com](https://console.cloud.google.com) → **APIs & Services → Credentials**
2. Click **Create Credentials → OAuth Client ID**
3. Set **Application type** to **Android**
4. Fill in:
   - **Package name:** `com.superpowerapp`
   - **SHA-1 certificate fingerprint:** paste the SHA1 from Step 1
5. Click **Create**

> You do not need to note down the Android Client ID — Google validates the APK's signature automatically at runtime.

---

### Step 3 — Create an iOS OAuth Client ID in Google Cloud Console

iOS needs its own Client ID registered against the app's Bundle ID. The button is hidden on iOS for now, so this prepares for turning it on there (and `build-ios-ipa.yml` requires the value).

1. Go to [console.cloud.google.com](https://console.cloud.google.com) → **APIs & Services → Credentials**
2. Click **Create Credentials → OAuth Client ID**
3. Set **Application type** to **iOS**
4. Fill in **Bundle ID**: `com.superpowerapp`
   > To confirm: open `frontend-app/ios/Superpower.xcworkspace` in Xcode → select the Superpower target → **General** tab → **Bundle Identifier**
5. Click **Create** and **copy the Client ID** (you will need it in Step 5)

---

### Step 4 — Set the Web Client ID in `.env`

The `GOOGLE_CLIENT_ID` must be the **Web OAuth 2.0 Client ID** — not the Android or iOS one. Find it in Google Cloud Console → **APIs & Services → Credentials** — it has type "Web application".

```env
GOOGLE_CLIENT_ID=491922250866-xxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com
```

---

### Step 5 — Set the iOS Client ID in `.env`

Add the iOS Client ID you copied in Step 3:

```env
IOS_CLIENT_ID=491922250866-xxxxxxxxxxxxxxxxxxxx.apps.googleusercontent.com
```

> `GOOGLE_CLIENT_ID` and `IOS_CLIENT_ID` are different values. `GOOGLE_CLIENT_ID` is for backend token verification; `IOS_CLIENT_ID` is for the native iOS sign-in sheet only, once it's turned on there.

---

### Step 6 — Rebuild the app

Because `@react-native-google-signin/google-signin` is a native module and `.env` changed, a full rebuild is required. A Metro reload (`r`) is not enough.

**Android:**

```bash
cd frontend-app
yarn android
```

**iOS:**

```bash
cd frontend-app
yarn ios
```

---

### Step 7 — Set up the ADB tunnel (Android emulator only)

The Google sign-in sheet makes a network call back through the app. Make sure the ADB reverse tunnel is active:

```bash
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8088 tcp:8088
```

---

### Troubleshooting Google Sign-In

| Symptom                                              | Likely cause                                                      | Fix                                                                                                                             |
| ---------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in sheet does not appear                        | Native module not linked                                          | Full rebuild (Step 6)                                                                                                           |
| `DEVELOPER_ERROR` / error code 10 (Android)          | SHA-1 not registered, wrong package name, or wrong Client ID type | Re-check Steps 1–2 and 4; ensure SHA-1 is registered for the **debug** keystore and `GOOGLE_CLIENT_ID` is the **Web** client ID |
| `SIGN_IN_CANCELLED`                                  | User dismissed the sheet                                          | No action needed                                                                                                                |
| `PLAY_SERVICES_NOT_AVAILABLE`                        | Emulator image has no Play Services                               | Use a Play Store system image in Android Studio (e.g. Pixel 7 API 34 with Google Play)                                          |
| "Google sign-in is not configured on the server"     | Backend `GOOGLE_CLIENT_ID` not set                                | Set `GOOGLE_CLIENT_ID` in the backend environment and redeploy                                                                  |
| Sign-in works locally but fails on release APK       | Release keystore SHA-1 not registered                             | Register the release keystore SHA-1 (Steps 1 + 2), then rebuild                                                                 |

---

## Troubleshooting

### Network request failed / Login failed

**Symptoms:** "Network request failed", "Login failed", any API call fails silently.

**Most likely cause:** The ADB reverse tunnel is not set up, or the backend is not running.

```bash
# 1. Confirm the stack is running (the gateway, then shared's health through it)
curl http://localhost:8088/gateway/health
curl http://localhost:8088/api/health

# 2. Set up the ADB reverse tunnels (run once every time the emulator starts)
#    8081 → Metro bundler (without this the app shows a blank screen)
#    8088 → the API gateway (without this ALL network calls — including login — will fail)
adb reverse tcp:8081 tcp:8081
adb reverse tcp:8088 tcp:8088

# 3. If .env was recently changed, rebuild the app
cd frontend-app
yarn android
```

### App shows a blank white screen

Metro is not connected. Make sure `yarn start` is running inside `frontend-app/`, then press `r` in that terminal to force-reload.

### Changes not appearing after save

**Step 1 — Press `r`** in the Metro terminal to trigger a JS reload.

**Step 2 — If `r` doesn't help**, stop Metro and restart it with the cache cleared:

```bash
cd frontend-app
yarn start --reset-cache
```

Once Metro finishes starting, **press `r` again** in that terminal (or shake the emulator → Reload) to load the freshly built bundle.

> This is the fix when UI or style changes to `.tsx` files are not showing up even after a normal reload.

### Metro port 8081 already in use

Another Metro instance is still running. Kill it and restart:

```bash
kill -9 $(lsof -ti :8081)
cd frontend-app
yarn start
```

### APK install hangs at 99% for several minutes

The ADB connection to the emulator stalled. Kill and restart:

```bash
kill -9 $(lsof -ti :5037)   # kill ADB server
adb start-server
adb devices                  # confirm emulator shows as "device" not "offline"
cd frontend-app/android
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

If the emulator shows `offline`, cold boot it: Android Studio → Device Manager → ▼ → Cold Boot Now.

### `INSTALL_FAILED_NO_MATCHING_ABIS`

You are installing the wrong ABI variant for your CPU. On Apple Silicon Mac (M1/M2/M3/M4) always use the arm64-v8a APK:

```bash
cd frontend-app/android
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

On Intel Mac with the default x86_64 emulator (build it with `./gradlew assembleDebug -PsplitAbis=x86_64`):

```bash
cd frontend-app/android
adb install -r app/build/outputs/apk/debug/app-x86_64-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

### `INSTALL_FAILED_INSUFFICIENT_STORAGE`

The emulator's `/data` partition is full. Android needs free space beyond the APK size to extract and install — even if the raw APK fits, it may fail when updating an existing install.

**Quick fix — uninstall the old build first, then reinstall:**

```bash
adb uninstall com.superpowerapp
cd frontend-app/android
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

Uninstalling the previous version typically frees enough space for the new build.

**If the issue keeps coming back — increase the emulator's storage:**

1. Open Android Studio → **Device Manager**
2. Click the **pencil (edit)** icon next to your AVD
3. Click **Show Advanced Settings**
4. Under **Memory and Storage**, increase **Internal Storage** (e.g. from 6 GB to 12 GB)
5. Click **Finish** — the AVD will cold-boot on next launch with the larger partition

**Alternative — wipe the emulator's data (loses all installed apps and app data):**

Android Studio → Device Manager → click the **▼** arrow next to your AVD → **Wipe Data**.

---

### `NDK did not have a source.properties file`

NDK folder exists but was never properly downloaded. Delete it first:

```bash
rm -rf ~/Library/Android/sdk/ndk/28.2.13676358
```

Then reinstall via Android Studio → **Tools → SDK Manager → SDK Tools tab** → enable _Show Package Details_ → **NDK (Side by side) → 28.2.13676358** → Apply.

### CMake prefab ordering error after a clean

Do not use `./gradlew clean`. Use this instead:

```bash
cd frontend-app/android
rm -rf app/build
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

If the error persists, force reanimated to build first:

```bash
cd frontend-app/android
./gradlew :react-native-reanimated:assembleDebug
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

### `react-native-worklets library not found`

Reinstall the packages (`react-native-worklets` is pinned in `package.json`, 0.14.2):

```bash
cd frontend-app
yarn install
```

Then rebuild the APK (native package change requires a full rebuild):

```bash
cd frontend-app/android
rm -rf app/build
./gradlew assembleDebug
adb install -r app/build/outputs/apk/debug/app-arm64-v8a-debug.apk
adb shell am start -n com.superpowerapp/.MainActivity
```

### `Gradle requires JVM 17 or later`

Your shell is defaulting to an older Java version. Check what is installed and pin `JAVA_HOME` to Java 17:

```bash
# List all installed JDKs
/usr/libexec/java_home -V

# Set JAVA_HOME for this session (replace path with the one printed for your Java 17 install)
export JAVA_HOME=/Library/Java/JavaVirtualMachines/amazon-corretto-17.jdk/Contents/Home

# Verify
java -version   # must print 17.x.x

# Make it permanent
echo 'export JAVA_HOME=/Library/Java/JavaVirtualMachines/amazon-corretto-17.jdk/Contents/Home' >> ~/.zshrc
source ~/.zshrc
```

If Java 17 is not installed at all, install it via Homebrew:

```bash
brew install --cask temurin@17
```

Then set `JAVA_HOME` to `/Library/Java/JavaVirtualMachines/temurin-17.jdk/Contents/Home`.

---

### `adb: command not found`

`ANDROID_HOME` is not set. Add to `~/.zshrc` and reload:

```bash
export ANDROID_HOME=$HOME/Library/Android/sdk
export PATH=$PATH:$ANDROID_HOME/emulator
export PATH=$PATH:$ANDROID_HOME/platform-tools
source ~/.zshrc
```

### `rbenv: cannot rehash` / `ruby --version` shows wrong version

**Symptom 1 — `rbenv: cannot rehash: /Users/.../.rbenv/shims/.rbenv-shim exists`**

A previous `rbenv rehash` run was interrupted and left a stale lock file. Delete it:

```bash
rm ~/.rbenv/shims/.rbenv-shim
rbenv rehash
```

**Symptom 2 — `ruby --version` still shows the old version after `rbenv global 3.3.0`**

The rbenv shims directory is not first in your PATH. Confirm both of these lines are in `~/.zshrc`:

```bash
export PATH="$HOME/.rbenv/bin:$PATH"
eval "$(rbenv init - zsh)"
```

Then reload and verify:

```bash
source ~/.zshrc
ruby --version   # must print 3.3.0
```

---

### iOS pod issues

```bash
cd frontend-app/ios
pod deintegrate && pod install
cd ..
yarn ios
```

> Calling `pod install` directly is deprecated. After `pod deintegrate && pod install`, use `yarn ios` (or `npx react-native run-ios`) to build — not `pod install` alone.
