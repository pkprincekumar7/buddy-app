#!/usr/bin/env bash
# shellcheck shell=bash
#
# The mobile app's user pools, built into each release (docs/cognito-auth-plan.md, decision
# 13.1 item 3: built in): for every location in shared/routing.json, the identity stack's
# SSM parameters (infra-live-identity/terraform/ssm_write.tf) give its pool ID, its app
# clients' IDs and its managed-login domain. The app reads the result as USER_POOLS
# (frontend-app/src/lib/env.ts, parsePools): `location,user_pool_id,client_id,domain`, one
# entry per pool joined by `;`, the client being the pool's `mobile` one (the `local`
# environment's pools have only their `local` client, which takes the app's URLs too, so a
# simulator build can sign in to them: docs/cognito-auth-plan.md 6.3, mode 2). No quotes or
# braces, so react-native-config's Gradle and Xcode steps carry it unescaped; a value with
# `,` or `;` in it (none of these can have one) fails rather than corrupt the list.
#
# A location with no pool in this environment (its region's identity stack not applied) is
# left out, with a notice: the app then says "That region isn't available" for its countries.
# No pool at all fails, as does a parameter that can't be read for any other reason than not
# being there, or a pool with no mobile client. None of the values is a secret (each is in
# every token, or public).
#
# Source it, with AWS credentials (us-east-1 holds every stack's parameters):
#   source scripts/mobile-pools.sh
#   mobile_pools APP ENVIRONMENT          # the list on stdout
# $ROUTING overrides shared/routing.json (tests). Needs: aws, jq.
# Tests: scripts/mobile-pools.test.sh (a fake aws).
ROUTING="${ROUTING:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/shared/routing.json}"

# _mobile_pool_param NAME: the value on stdout; exit 2 when it doesn't exist, 1 on any
# other error (said on stderr).
_mobile_pool_param() {
  local out
  if out=$(aws ssm get-parameter --region us-east-1 --name "$1" \
    --query "Parameter.Value" --output text 2>&1); then
    printf '%s' "$out"
    return 0
  fi
  if [[ "$out" == *ParameterNotFound* ]]; then return 2; fi
  echo "::error::Cannot read SSM parameter $1: $out" >&2
  return 1
}

# _mobile_pool_required NAME: as _mobile_pool_param, a missing one an error too (a pool whose
# other parameters are there).
_mobile_pool_required() {
  local rc=0
  _mobile_pool_param "$1" || rc=$?
  if [[ "$rc" -eq 2 ]]; then
    echo "::error::Cannot read SSM parameter $1: it doesn't exist, though the pool's ID does" >&2
  fi
  return "$rc"
}

mobile_pools() {
  local app="$1" env="$2" locations location base pool client_ids client domain rc
  local pools=() value kind=mobile
  [[ "$env" == local ]] && kind=local
  locations=$(jq -r '.regions[].locations[]' "$ROUTING") || return 1
  [[ -n "$locations" ]] || { echo "::error::No locations in $ROUTING" >&2; return 1; }
  for location in $locations; do
    base="/${app}/${env}/identity/${location}"
    rc=0
    pool=$(_mobile_pool_param "$base/user_pool_id") || rc=$?
    if [[ "$rc" -eq 2 ]]; then
      echo "::notice title=No user pool::${env} has no user pool for ${location} (its region's identity stack isn't applied): the app built now can't sign in there." >&2
      continue
    fi
    [[ "$rc" -eq 0 ]] || return 1
    client_ids=$(_mobile_pool_required "$base/client_ids") || return 1
    domain=$(_mobile_pool_required "$base/domain") || return 1
    if ! client=$(jq -er --arg kind "$kind" '.[$kind] // empty' <<<"$client_ids" 2>/dev/null); then
      echo "::error::${base}/client_ids has no ${kind} client" >&2
      return 1
    fi
    for value in "$location" "$pool" "$client" "$domain"; do
      if [[ -z "$value" || "$value" == *[,\;[:space:]]* ]]; then
        echo "::error::${base}: '${value}' can't go in the list (empty, or a comma, semicolon or space)" >&2
        return 1
      fi
    done
    pools+=("${location},${pool},${client},${domain}")
  done
  if [[ ${#pools[@]} -eq 0 ]]; then
    echo "::error::${env} has no user pools: apply infra-live-identity for it first (docs/cognito-auth-plan.md 6.5)." >&2
    return 1
  fi
  local IFS=';'
  printf '%s\n' "${pools[*]}"
}
