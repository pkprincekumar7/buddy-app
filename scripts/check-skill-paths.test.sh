#!/usr/bin/env bash
# SC2015: `cond && ok || fail` is intended — ok/fail only echo and count.
# SC2016: the skill bodies are literal Markdown, backticks included.
# shellcheck disable=SC2015,SC2016
# Tests for scripts/check-skill-paths.py, against a throwaway repo tree.
# Run: bash scripts/check-skill-paths.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CHECK="$HERE/check-skill-paths.py"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL - $1${2:+: $2}"; }

# A repo with one doc, one workflow and one skill with a reference file next to it.
mkdir -p "$TMP/docs" "$TMP/.github/workflows" "$TMP/.claude/skills/demo/references"
echo "# doc" > "$TMP/docs/guide.md"
echo "name: x" > "$TMP/.github/workflows/deploy-live-backend.yml"
echo "# ref" > "$TMP/.claude/skills/demo/references/list.md"

# skill BODY → writes the skill, runs the check, sets OUT and STATUS.
skill() {
  printf '%s\n' "$1" > "$TMP/.claude/skills/demo/SKILL.md"
  STATUS=0
  OUT="$(python3 "$CHECK" --root "$TMP" 2>&1)" || STATUS=$?
}
passes() { skill "$2"; [ "$STATUS" -eq 0 ] && ok "$1" || fail "$1" "$OUT"; }
fails() { skill "$2"; [ "$STATUS" -ne 0 ] && [[ "$OUT" == *"$3"* ]] && ok "$1" || fail "$1" "$OUT"; }

passes "an existing doc path" 'See `docs/guide.md`.'
passes "an existing path with a line number" 'See `docs/guide.md:3`.'
passes "a line range, a list of lines and an anchor" 'See `docs/guide.md:3-9`, `docs/guide.md:3,7-9` and `docs/guide.md#a-heading_2`.'
passes "an existing workflow file and name" 'Run `deploy-live-backend.yml`, i.e. `deploy-live-backend`.'
passes "an existing reference next to the skill" 'Load `references/list.md`.'
passes "a .github path" 'Read `.github/workflows/deploy-live-backend.yml`.'
passes "placeholders and patterns are skipped" 'Edit `docs/<env>.md`, `infra-live-*/x.tf`, `/{app}/{env}/edge/x` and `$HOME/x`.'
passes "commands with spaces are skipped" 'Run `python3 tools/nothing.py --check`.'
passes "unanchored relative paths are skipped" 'Edit `app/main.py` and `tests/`.'
passes "fenced code blocks are skipped" $'```bash\ncat `docs/gone.md`\n```'
passes "non-workflow words are skipped" 'Set `deploy_order` and `restart_one`.'

fails "a missing doc path" 'See `docs/gone.md`.' "no such path: docs/gone.md"
fails "a missing workflow name" 'Run `promote-live-nothing`.' "no such workflow: promote-live-nothing"
fails "a missing workflow file" 'Run `rollback-live-gone.yml`.' "no such workflow or file: rollback-live-gone.yml"
fails "a missing reference next to the skill" 'Load `references/gone.md`.' "next to the skill: references/gone.md"
fails "a missing doc path with an anchor" 'See `docs/gone.md#intro`.' "no such path: docs/gone.md"
fails "a missing doc path with a line range" 'See `docs/gone.md:3-9`.' "no such path: docs/gone.md"
fails "a path in the wrong case, even on a case-insensitive disk" 'See `docs/GUIDE.md`.' "no such path: docs/GUIDE.md"
fails "a reference in the wrong case" 'Load `references/List.md`.' "next to the skill: references/List.md"
fails "a workflow path in the wrong case" 'Read `.github/workflows/Deploy-live-backend.yml`.' "no such path: .github/workflows/Deploy-live-backend.yml"
fails "the error names the file and line" $'Line one.\nSee `docs/gone.md`.' "SKILL.md:2:"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
