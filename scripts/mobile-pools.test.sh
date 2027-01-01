#!/usr/bin/env bash
# SC2015: `cond && ok || fail` is intended — ok/fail only echo and count.
# shellcheck disable=SC2015
# Tests for scripts/mobile-pools.sh against a fake `aws` — no AWS access needed.
# Run: bash scripts/mobile-pools.test.sh
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export FAKE="$WORK/fake"
mkdir -p "$FAKE/bin" "$FAKE/ssm"

# -- fake aws ----------------------------------------------------------------------------
# ssm get-parameter: $FAKE/ssm/<name with / as _> holds a parameter's value; any other name
# is ParameterNotFound. FAKE_SSM_FAILS: access denied for every name.
cat > "$FAKE/bin/aws" <<'FAKE_AWS'
#!/usr/bin/env bash
name=""
while [ $# -gt 0 ]; do [ "$1" = --name ] && name="$2"; shift; done
[ -z "${FAKE_SSM_FAILS:-}" ] || { echo "An error occurred (AccessDeniedException)" >&2; exit 254; }
file="$FAKE/ssm/${name//\//_}"
if [ -f "$file" ]; then cat "$file"; exit 0; fi
echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2
exit 254
FAKE_AWS
chmod +x "$FAKE/bin/aws"
export PATH="$FAKE/bin:$PATH"

export ROUTING="$WORK/routing.json"
cat > "$ROUTING" <<'JSON'
{"regions": {"ap-south-1": {"locations": ["in", "apac"]}, "us-east-1": {"locations": ["us"]}}}
JSON

# shellcheck source=scripts/mobile-pools.sh
source "$HERE/mobile-pools.sh"

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
fail() { FAIL=$((FAIL + 1)); echo "FAIL - $1${2:+: $2}"; }
check() { local name="$1" got="$2" want="$3"; [ "$got" = "$want" ] && ok "$name" || fail "$name" "got '$got', want '$want'"; }
pool() { # LOCATION POOL CLIENT_IDS DOMAIN [ENVIRONMENT]
  local base="_superpower_${5:-dev}_identity_$1"
  printf '%s' "$2" > "$FAKE/ssm/${base}_user_pool_id"
  printf '%s' "$3" > "$FAKE/ssm/${base}_client_ids"
  printf '%s' "$4" > "$FAKE/ssm/${base}_domain"
}
reset() { rm -f "$FAKE"/ssm/*; }
run() { local status=0; OUT=$("$@" 2>"$WORK/err") || status=$?; ERR=$(cat "$WORK/err"); return "$status"; }

# -- every location has a pool ---------------------------------------------------------------
reset
pool in ap-south-1_IN '{"web":"w-in","mobile":"m-in"}' dev-auth-in.example.com
pool apac ap-south-1_AP '{"web":"w-ap","mobile":"m-ap"}' dev-auth-apac.example.com
pool us us-east-1_US '{"web":"w-us","mobile":"m-us"}' dev-auth-us.example.com
run mobile_pools superpower dev && ok "every pool passes" || fail "every pool passes" "$ERR"
check "each location's pool, mobile client and domain" "$OUT" \
  'in,ap-south-1_IN,m-in,dev-auth-in.example.com;apac,ap-south-1_AP,m-ap,dev-auth-apac.example.com;us,us-east-1_US,m-us,dev-auth-us.example.com'
check "nothing said" "$ERR" ""

# -- a region not applied --------------------------------------------------------------------
reset
pool in ap-south-1_IN '{"mobile":"m-in"}' dev-auth-in.example.com
run mobile_pools superpower dev && ok "a missing region passes" || fail "a missing region passes" "$ERR"
check "only the pools there" "$OUT" 'in,ap-south-1_IN,m-in,dev-auth-in.example.com'
[[ "$ERR" == *"::notice title=No user pool::dev has no user pool for apac"* && "$ERR" == *"for us"* ]] \
  && ok "each missing location in a notice" || fail "each missing location in a notice" "$ERR"

# -- no pool at all --------------------------------------------------------------------------
reset
run mobile_pools superpower dev && fail "no pools fails" "$OUT" || ok "no pools fails"
[[ "$ERR" == *"::error::dev has no user pools: apply infra-live-identity"* ]] && ok "says to apply the identity stack" \
  || fail "says to apply the identity stack" "$ERR"
check "nothing on stdout" "$OUT" ""

# -- local: each pool's local client (6.3, mode 2) -------------------------------------------
reset
pool in ap-south-1_IN '{"local":"l-in"}' local-auth-in.example.com local
pool apac ap-south-1_AP '{"local":"l-ap"}' local-auth-apac.example.com local
run mobile_pools superpower local && ok "local's pools pass" || fail "local's pools pass" "$ERR"
check "local: each pool's local client" "$OUT" \
  'in,ap-south-1_IN,l-in,local-auth-in.example.com;apac,ap-south-1_AP,l-ap,local-auth-apac.example.com'
reset
pool in ap-south-1_IN '{"mobile":"m-in"}' local-auth-in.example.com local
run mobile_pools superpower local && fail "local without its local client fails" "$OUT" || ok "local without its local client fails"
[[ "$ERR" == *"/superpower/local/identity/in/client_ids has no local client"* ]] && ok "names the local client" \
  || fail "names the local client" "$ERR"

# -- a pool with no mobile client ------------------------------------------------------------
reset
pool in ap-south-1_IN '{"web":"w-in"}' dev-auth-in.example.com
run mobile_pools superpower dev && fail "no mobile client fails" "$OUT" || ok "no mobile client fails"
[[ "$ERR" == *"/superpower/dev/identity/in/client_ids has no mobile client"* ]] && ok "names the parameter" \
  || fail "names the parameter" "$ERR"

# -- client_ids not JSON ---------------------------------------------------------------------
reset
pool in ap-south-1_IN 'not json' dev-auth-in.example.com
run mobile_pools superpower dev && fail "malformed client_ids fails" "$OUT" || ok "malformed client_ids fails"

# -- a pool without its domain parameter -----------------------------------------------------
reset
pool in ap-south-1_IN '{"mobile":"m-in"}' dev-auth-in.example.com
rm "$FAKE/ssm/_superpower_dev_identity_in_domain"
run mobile_pools superpower dev && fail "a half-written pool fails" "$OUT" || ok "a half-written pool fails"
[[ "$ERR" == *"Cannot read SSM parameter /superpower/dev/identity/in/domain"* ]] && ok "names the missing parameter" \
  || fail "names the missing parameter" "$ERR"

# -- a value that would break the list -------------------------------------------------------
reset
pool in ap-south-1_IN '{"mobile":"m;in"}' dev-auth-in.example.com
run mobile_pools superpower dev && fail "a semicolon in a value fails" "$OUT" || ok "a semicolon in a value fails"
[[ "$ERR" == *"can't go in the list"* ]] && ok "says why" || fail "says why" "$ERR"

# -- access denied ---------------------------------------------------------------------------
reset
pool in ap-south-1_IN '{"mobile":"m-in"}' dev-auth-in.example.com
run env FAKE_SSM_FAILS=1 bash -c "source '$HERE/mobile-pools.sh'; mobile_pools superpower dev" \
  && fail "access denied fails" "$OUT" || ok "access denied fails"
[[ "$ERR" == *"AccessDeniedException"* ]] && ok "access denied is said" || fail "access denied is said" "$ERR"

echo
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
