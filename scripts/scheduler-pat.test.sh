#!/usr/bin/env bash
# SC2015: `cond && ok || fail` is intended — ok/fail only echo and count.
# shellcheck disable=SC2015
# Tests for scripts/scheduler-pat.sh (SEC-01) against a small stateful fake of the aws CLI's
# Secrets Manager commands: no AWS access. Needs python3.
# Run: bash scripts/scheduler-pat.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export FAKE="$WORK/fake"
mkdir -p "$FAKE/bin" "$WORK/tmp"
export TMPDIR="$WORK/tmp"  # where the script's token file goes, to check it's removed

# -- fake aws: secretsmanager get-secret-value / put-secret-value
# The secret's versions live in $FAKE/versions.json (a list, newest last); every call is
# logged to $FAKE/calls. FAKE_FAIL=<command> makes that command fail.
cat > "$FAKE/bin/aws" <<'EOF'
#!/usr/bin/env python3
import json, os, sys
from pathlib import Path

root = Path(os.environ["FAKE"]); store_file = root / "versions.json"
args = sys.argv[1:]
versions = json.loads(store_file.read_text()) if store_file.exists() else []

def opt(name):
    return args[args.index(name) + 1] if name in args else None

with open(root / "calls", "a") as calls:
    calls.write(" ".join(args) + "\n")
cmd = args[1] if len(args) > 1 else ""
if os.environ.get("FAKE_FAIL") == cmd:
    print("An error occurred (AccessDeniedException): not allowed", file=sys.stderr); sys.exit(254)

if cmd == "get-secret-value":
    if not versions:
        print("An error occurred (ResourceNotFoundException) when calling the GetSecretValue operation: "
              "Secrets Manager can't find the specified secret value for staging label: AWSCURRENT", file=sys.stderr)
        sys.exit(254)
    print(versions[-1]["value"])
elif cmd == "put-secret-value":
    value = opt("--secret-string")
    if not value.startswith("file://"):
        print("fake aws: the token must come from a file", file=sys.stderr); sys.exit(1)
    path = value[len("file://"):]
    versions.append({"value": Path(path).read_text(), "mode": oct(os.stat(path).st_mode & 0o777)})
else:
    print(f"fake aws: unexpected call: {' '.join(args)}", file=sys.stderr); sys.exit(1)
store_file.write_text(json.dumps(versions))
EOF
chmod +x "$FAKE/bin/aws"
export PATH="$FAKE/bin:$PATH"

# shellcheck source=scripts/scheduler-pat.sh
source "$HERE/scheduler-pat.sh"

PASS=0
FAIL=0
ok()   { echo "  ok   $1"; PASS=$((PASS + 1)); }
fail() { echo "  FAIL $1"; FAIL=$((FAIL + 1)); }

reset() { rm -f "$FAKE/versions.json" "$FAKE/calls"; }
count() { python3 -c 'import json,sys; print(len(json.load(open(sys.argv[1]))))' "$FAKE/versions.json" 2>/dev/null || echo 0; }
latest() { python3 -c 'import json,sys; v=json.load(open(sys.argv[1]))[-1]; print(v[sys.argv[2]])' "$FAKE/versions.json" "$1"; }
SECRET=arn:aws:secretsmanager:us-east-1:123456789012:secret:superpower/stg/github-actions-pat-AbCdEf

echo "store_scheduler_pat"

reset
out=$(GIT_ACTIONS_PAT=github_pat_first store_scheduler_pat us-east-1 "$SECRET" 2>&1)
[[ $(count) == 1 && $(latest value) == github_pat_first ]] && ok "a secret with no value gets the token" || fail "first write: $out"
[[ $(latest mode) == 0o600 ]] && ok "the token file is 0600" || fail "mode $(latest mode)"
[[ -z "$(ls -A "$TMPDIR")" ]] && ok "the token file is removed" || fail "left behind: $(ls -A "$TMPDIR")"
grep -q github_pat_first "$FAKE/calls" && fail "the token was passed as an argument" || ok "the token is never an argument"
[[ "$out" != *github_pat_first* ]] && ok "the token is never printed" || fail "printed: $out"

out=$(GIT_ACTIONS_PAT=github_pat_first store_scheduler_pat us-east-1 "$SECRET" 2>&1)
[[ $(count) == 1 && "$out" == *unchanged* ]] && ok "an unchanged token adds no version" || fail "re-run: $(count) versions, $out"

out=$(GIT_ACTIONS_PAT=github_pat_rotated store_scheduler_pat us-east-1 "$SECRET" 2>&1)
[[ $(count) == 2 && $(latest value) == github_pat_rotated ]] && ok "a rotated token is written" || fail "rotation: $out"

reset
status=0; out=$(GIT_ACTIONS_PAT="" store_scheduler_pat us-east-1 "$SECRET" 2>&1) || status=$?
[[ $status -ne 0 && "$out" == *empty* && ! -s "$FAKE/calls" ]] && ok "an empty token fails before any call" || fail "empty: $status $out"

status=0; out=$(GIT_ACTIONS_PAT='{"token":"x"}' store_scheduler_pat us-east-1 "$SECRET" 2>&1) || status=$?
[[ $status -ne 0 && "$out" == *raw* ]] && ok "a JSON object is refused" || fail "json: $status $out"

status=0; out=$(GIT_ACTIONS_PAT=$'github_pat_x\n' store_scheduler_pat us-east-1 "$SECRET" 2>&1) || status=$?
[[ $status -ne 0 && "$out" == *raw* ]] && ok "a token with a line break is refused" || fail "newline: $status $out"

reset
status=0; out=$(FAKE_FAIL=get-secret-value GIT_ACTIONS_PAT=github_pat_first store_scheduler_pat us-east-1 "$SECRET" 2>&1) || status=$?
[[ $status -ne 0 && $(count) == 0 && "$out" == *"could not read"* ]] && ok "a read error fails without writing" || fail "read error: $status $out"

status=0; out=$(FAKE_FAIL=put-secret-value GIT_ACTIONS_PAT=github_pat_first store_scheduler_pat us-east-1 "$SECRET" 2>&1) || status=$?
[[ $status -ne 0 && "$out" == *"could not write"* && -z "$(ls -A "$TMPDIR")" ]] && ok "a write error fails and removes the token file" || fail "write error: $status $out"

echo
echo "$PASS passed, $FAIL failed"
[[ $FAIL -eq 0 ]]
