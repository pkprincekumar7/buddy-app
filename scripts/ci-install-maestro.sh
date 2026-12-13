#!/usr/bin/env bash
# Installs the Maestro CLI in CI (check.yml's maestro-android and maestro-ios jobs): the pinned
# release from GitHub, checked against its SHA-256, onto the job's PATH. Maestro needs Java 17+,
# which the jobs set up first. Locally, see docs/mobile-ui-test-plan.md, section 3.
set -euo pipefail

VERSION="2.13.0"
SHA256="ccc536679ed35e3a84b7e9e5c364f2371204c291fb331fec8c00e3e496dda5ff"
DEST="${RUNNER_TEMP:?RUNNER_TEMP is set in GitHub Actions}"

curl -fsSL --retry 3 -o "$DEST/maestro.zip" \
  "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-$VERSION/maestro.zip"
if command -v sha256sum >/dev/null; then
  echo "$SHA256  $DEST/maestro.zip" | sha256sum -c -
else
  echo "$SHA256  $DEST/maestro.zip" | shasum -a 256 -c -
fi
unzip -q "$DEST/maestro.zip" -d "$DEST"
rm "$DEST/maestro.zip"
echo "$DEST/maestro/bin" >>"$GITHUB_PATH"
"$DEST/maestro/bin/maestro" --version
