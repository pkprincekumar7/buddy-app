#!/usr/bin/env bash
# shellcheck shell=bash
#
# Input checks for the reusable deploy and Terraform workflows (SEC-07).
# Source it:  source scripts/workflow-inputs.sh
#
# A workflow_call input is free text, unlike workflow_dispatch's choices, so
# each reusable workflow checks its inputs in a first job with no
# `environment:` — before any environment's secrets are loaded. The steps that
# use them read them from env:, quoted, never as ${{ }} inside a script.
#
# The region allow-list is shared/routing.json's `regions` (the same list the
# backend and frontends route with): the one place a region is added (TF-01). The
# workflows take regions as free text and turn them into a checked JSON array
# (regions_json) in their validate job, so there's no list of every combination to keep.
#
# It also holds two checks that read more than the inputs: prod applies only what stg
# applied first (check_stg_first), and a single-stack destroy keeps the destroy order
# (check_destroy_order). A prod destroy also needs a typed confirmation
# (check_destroy_confirmation).
#
# Tests: scripts/workflow-inputs.test.sh

WORKFLOW_INPUTS_ROUTING="${WORKFLOW_INPUTS_ROUTING:-$(dirname "${BASH_SOURCE[0]}")/../shared/routing.json}"

# allowed_regions → the supported AWS regions, one per line.
allowed_regions() {
  jq -r '.regions | keys[]' "$WORKFLOW_INPUTS_ROUTING"
}

# check_environment VALUE → error unless dev, sbx, stg or prod.
check_environment() {
  [[ "$1" =~ ^(dev|sbx|stg|prod)$ ]] && return 0
  echo "::error::environment must be dev, sbx, stg or prod, not '$1'."
  return 1
}

# check_identity_environment VALUE → check_environment, plus `local`: the identity stack's
# extra environment, the local stack's user pools in dev's AWS account
# (infra-live-identity, docs/cognito-auth-plan.md 6.3).
check_identity_environment() {
  [[ "$1" =~ ^(local|dev|sbx|stg|prod)$ ]] && return 0
  echo "::error::environment must be local, dev, sbx, stg or prod, not '$1'."
  return 1
}

# check_identity_action VALUE → error unless plan, apply or drift. The identity stack is
# never destroyed by a workflow: its pools hold every account, and their passwords can't
# be restored (docs/cognito-auth-plan.md 6.2).
check_identity_action() {
  [[ "$1" =~ ^(plan|apply|drift)$ ]] && return 0
  echo "::error::the identity stack's action must be plan, apply or drift, not '$1': it's never destroyed by a workflow (docs/cognito-auth-plan.md 6.2)."
  return 1
}

# check_identity_regions ENVIRONMENT REGIONS_JSON → `local` runs in ap-south-1 only (its
# pools are the in location's); every other environment takes any checked regions.
check_identity_regions() {
  [[ "$1" != "local" || "$2" == '["ap-south-1"]' ]] && return 0
  echo "::error::local's identity stack is in ap-south-1 only, not $2."
  return 1
}

# check_deploy_environment VALUE → check_environment, and refuse prod: prod gets
# only what promote-live-backend/-frontend bring from stg, never a fresh build
# (production-readiness review, CI-03).
check_deploy_environment() {
  check_environment "$1" || return 1
  [[ "$1" != "prod" ]] && return 0
  echo "::error::prod isn't deployed directly: promote the release from stg with promote-live-backend and promote-live-frontend."
  return 1
}

# check_optional_sha VALUE → error unless empty or a 40-character commit SHA.
check_optional_sha() {
  [[ -z "$1" || "$1" =~ ^[0-9a-f]{40}$ ]] && return 0
  echo "::error::git_sha must be empty (the release before the current one) or a 40-character commit SHA, not '$1'."
  return 1
}

# check_action VALUE → error unless plan, apply, plan-destroy, destroy or drift (the
# read-only refresh-only check terraform-drift-env.yml runs, scripts/drift.sh).
check_action() {
  [[ "$1" =~ ^(plan|apply|plan-destroy|destroy|drift)$ ]] && return 0
  echo "::error::action must be plan, apply, plan-destroy, destroy or drift, not '$1'."
  return 1
}

# check_destroy_confirmation ACTION ENVIRONMENT CONFIRM → a prod destroy runs only when
# CONFIRM is exactly "destroy prod". Nothing else refuses one, and it takes the live site
# down and hard-deletes its service secrets. Every other action and environment passes,
# so the nightly schedule (dev, sbx, stg) and plan-destroy need no confirmation.
check_destroy_confirmation() {
  [[ "$1" == "destroy" && "$2" == "prod" ]] || return 0
  [[ "$3" == "destroy prod" ]] && return 0
  echo "::error::a prod destroy takes the live site down and deletes its secrets: type 'destroy prod' in the confirm input to run it."
  return 1
}

# check_region VALUE → error unless VALUE is one of allowed_regions.
check_region() {
  if allowed_regions | grep -qxF -- "$1"; then
    return 0
  fi
  echo "::error::'$1' is not a supported region ($(allowed_regions | paste -sd, -))."
  return 1
}

# check_regions JSON → error unless JSON is a non-empty array of distinct
# supported regions, e.g. ["ap-south-1","eu-west-1"].
check_regions() {
  local region
  if ! jq -e 'type == "array" and length > 0 and all(.[]; type == "string") and (unique | length) == length' <<<"$1" >/dev/null 2>&1; then
    echo "::error::regions must be a JSON array of distinct region names, e.g. [\"ap-south-1\"], not '$1'."
    return 1
  fi
  while IFS= read -r region; do
    check_region "$region" || return 1
  done < <(jq -r '.[]' <<<"$1")
}

# regions_json VALUE → VALUE as a checked JSON array of regions (TF-01). VALUE is what a
# person types, a comma-separated list ("ap-south-1, eu-west-1"), or what a caller passes,
# already a JSON array ('["ap-south-1"]', as terraform-live-all and the scheduler do).
# Prints the array on stdout; refuses anything check_regions refuses.
regions_json() {
  local value="$1" json
  if [[ "$value" == \[* ]]; then
    json="$value"
  else
    json=$(jq -cn --arg v "$value" '$v | split(",") | map(gsub("^\\s+|\\s+$"; "")) | map(select(length > 0))')
  fi
  check_regions "$json" || return 1
  jq -c . <<<"$json"
}

# identity_pool_regions → every region that can hold an identity stack (routing.json's
# regions), as a sorted JSON array: the ones terraform-live-all asks SSM about.
identity_pool_regions() {
  jq -c '.regions | keys' "$WORKFLOW_INPUTS_ROUTING"
}

# live_locations APPLIED → the locations whose pools are live, as a sorted JSON array: those
# of the regions in APPLIED (a JSON array of the regions whose identity stack is applied).
# The edge and backend read only these pools (their identity.tf, docs/regions.md).
live_locations() {
  jq -c --argjson a "$1" '[.regions as $r | $a[] | $r[.].locations[]?] | sort' "$WORKFLOW_INPUTS_ROUTING"
}

# check_identity_live ENVIRONMENT BACKEND APPLIED → error unless a full stack can run on the
# identity stacks applied so far (BACKEND and APPLIED are JSON arrays of regions): at least
# one region is applied, and, outside the environments routing.json's served_from serves
# from one region, every backend region is too (it serves its own locations). The same
# rules as the postconditions in infra-live-{edge,backend}/terraform/identity.tf.
check_identity_live() {
  local environment="$1" backend="$2" applied="$3" missing
  if [ "$(jq 'length' <<<"$applied")" -eq 0 ]; then
    echo "::error::no region's identity stack is applied in ${environment}: run terraform-live-identity (apply) in at least one region first (docs/regions.md)."
    return 1
  fi
  if jq -e --arg e "$environment" '.served_from // {} | has($e)' "$WORKFLOW_INPUTS_ROUTING" >/dev/null; then
    return 0
  fi
  missing=$(jq -rn --argjson b "$backend" --argjson a "$applied" '$b - $a | join(", ")')
  [ -z "$missing" ] && return 0
  echo "::error::the identity stack isn't applied in ${environment} for the backend region(s) ${missing}: run terraform-live-identity (apply) there first (docs/regions.md)."
  return 1
}

# check_location VALUE → error unless VALUE is one of routing.json's locations (in, apac,
# me, eu, us, br: each region's `locations`), the pool a user is invited into.
check_location() {
  jq -e --arg l "$1" '[.regions[].locations[]] | index($l)' "$WORKFLOW_INPUTS_ROUTING" >/dev/null && return 0
  echo "::error::location must be one of $(jq -r '[.regions[].locations[]] | join(", ")' "$WORKFLOW_INPUTS_ROUTING"), not '$1'."
  return 1
}

# serving_region ENVIRONMENT LOCATION → the region whose backend serves LOCATION in
# ENVIRONMENT: routing.json's served_from for that environment (stg and prod:
# ap-south-1), else the region that holds the location. LOCATION is checked first.
serving_region() {
  check_location "$2" || return 1
  jq -r --arg e "$1" --arg l "$2" \
    '.served_from[$e] // (.regions | to_entries[] | select(.value.locations | index($l)) | .key)' \
    "$WORKFLOW_INPUTS_ROUTING"
}

# check_invite_email VALUE → error unless VALUE looks like one email address: no spaces or
# control characters, one @, a dot in the domain, at most 254 characters. users.invite
# checks it again. The error never repeats the value: an invitee's email stays out of a
# public repository's logs (invite-user.yml).
check_invite_email() {
  local re='^[^@[:space:][:cntrl:]]+@[^@[:space:][:cntrl:]]+\.[^@[:space:][:cntrl:]]+$'
  [[ ${#1} -le 254 && "$1" =~ $re ]] && return 0
  echo "::error::the email input isn't one email address (it isn't repeated here)."
  return 1
}

# check_bootstrap_region VALUE REGIONS_JSON → error unless VALUE is "auto" or
# one of REGIONS_JSON (which check_regions has already checked).
check_bootstrap_region() {
  [[ "$1" == "auto" ]] && return 0
  if jq -e --arg r "$1" 'index($r) != null' <<<"$2" >/dev/null 2>&1; then
    return 0
  fi
  echo "::error::bootstrap_region must be 'auto' or one of $2, not '$1'."
  return 1
}

# prod applies only what stg applied first: the same commit, through the same stack
# (backend, edge or frontend), either on its own or in a full-stack run. Checked against
# this repo's successful workflow runs for the commit, by their titles (each workflow's
# run-name), so no AWS access to stg is needed.

# stg_apply_titles STACK → the run-title prefixes that mean "STACK was applied to stg".
stg_apply_titles() {
  case "$1" in
    backend)  echo "Terraform Live Backend (apply, stg," ;;
    edge)     echo "Terraform Live Edge (apply, stg," ;;
    frontend) echo "Terraform Live Frontend (apply, stg)" ;;
    # Only its own workflow applies identity: the full stack never does.
    identity) echo "Terraform Live Identity (apply, stg,"; return 0 ;;
    *) echo "::error::unknown stack '$1'." >&2; return 1 ;;
  esac
  echo "Full Stack (apply, stg,"
}

# stg_applied_in RUNS_JSON STACK → success if RUNS_JSON (the runs API's answer for one
# commit, successful runs only) has a run that applied STACK to stg.
stg_applied_in() {
  local titles
  titles="$(stg_apply_titles "$2")" || return 1
  jq -e --arg titles "$titles" '
    ($titles | split("\n")) as $prefixes
    | [.workflow_runs[]? | select(.conclusion == "success") | .display_title
       | select(. as $t | any($prefixes[]; . as $p | $t | startswith($p)))]
    | length > 0' <<<"$1" >/dev/null
}

# check_stg_first STACK ACTION ENVIRONMENT SHA → for a prod apply, error unless stg
# applied STACK at SHA in a successful run. Anything else passes. Needs gh with GH_TOKEN
# (actions: read) and GITHUB_REPOSITORY.
check_stg_first() {
  local stack="$1" action="$2" environment="$3" sha="$4" runs
  [[ "$environment" == "prod" && "$action" == "apply" ]] || return 0
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::'$sha' isn't a commit SHA."; return 1; }
  runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs?head_sha=${sha}&status=success&per_page=100")" || {
    echo "::error::Couldn't list this commit's runs to check that stg applied it first."
    return 1
  }
  stg_applied_in "$runs" "$stack" && return 0
  local how="terraform-live-$stack or terraform-live-all"
  [[ "$stack" == "identity" ]] && how="terraform-live-identity"
  echo "::error::prod applies only what stg applied first: no successful stg apply of the $stack stack at ${sha:0:12}. Apply this commit to stg ($how), then prod."
  return 1
}

# Destroy order: frontend, then edge, then backend (terraform-live-all's D1 → D2 → D3).
# A single-stack destroy run out of that order would leave the later stack unable to
# plan or destroy (edge reads each backend region's ALB name, frontend reads edge's
# distribution), so a destroy checks, from the other stack's state file, that nothing
# still uses this one.

# state_has_resources STATE_JSON → success if the state still holds a managed resource.
state_has_resources() {
  jq -e '[.resources[]? | select(.mode == "managed")] | length > 0' <<<"$1" >/dev/null
}

# edge_routes_to STATE_JSON REGION → success if the edge state still reads REGION's
# ALB name, i.e. the edge still routes /api/* there. Keep the data source's type and
# name in step with infra-live-edge/terraform/ssm_read.tf: a rename makes this pass.
edge_routes_to() {
  jq -e --arg region "$2" '
    [.resources[]? | select(.mode == "data" and .type == "aws_ssm_parameter" and .name == "alb_internal_fqdn")
     | .instances[]? | .index_key] | any(.[]; . == $region)' <<<"$1" >/dev/null
}

# read_state BUCKET KEY → the state file's JSON, or {} when there's no state file. A
# file that isn't JSON fails, so the checks above can't pass on one by mistake.
read_state() {
  local count
  count="$(aws s3api list-objects-v2 --region us-east-1 --bucket "$1" --prefix "$2" \
    --query "length(Contents[?Key=='$2'] || \`[]\`)" --output text)" || return 1
  if [[ "$count" == "0" ]]; then echo '{}'; return 0; fi
  aws s3 cp --region us-east-1 "s3://$1/$2" - --quiet | jq -c .
}

# check_destroy_order STACK ACTION BUCKET APP ENVIRONMENT [REGION] → for a destroy,
# error while the stack destroyed before this one still uses it. Anything else passes.
check_destroy_order() {
  local stack="$1" action="$2" bucket="$3" app="$4" env="$5" region="${6:-}" state
  [[ "$action" == "destroy" ]] || return 0
  local prefix="terraform-state-files/${app}/${env}"
  case "$stack" in
    frontend) return 0 ;;
    edge)
      state="$(read_state "$bucket" "$prefix/frontend/us-east-1/terraform.tfstate")" || {
        echo "::error::Couldn't read the frontend stack's state to check the destroy order."; return 1; }
      state_has_resources "$state" || return 0
      echo "::error::infra-live-frontend is still applied for $env, and it uses this edge stack's distribution. Destroy it first (terraform-live-frontend destroy), or run terraform-live-all destroy."
      return 1 ;;
    backend)
      [[ -n "$region" ]] || { echo "::error::check_destroy_order backend needs a region."; return 1; }
      state="$(read_state "$bucket" "$prefix/edge/us-east-1/terraform.tfstate")" || {
        echo "::error::Couldn't read the edge stack's state to check the destroy order."; return 1; }
      edge_routes_to "$state" "$region" || return 0
      echo "::error::infra-live-edge still routes to $region for $env. Destroy the edge stack first (after the frontend), apply it without $region in backend_regions, or run terraform-live-all destroy."
      return 1 ;;
    *) echo "::error::unknown stack '$stack'."; return 1 ;;
  esac
}
