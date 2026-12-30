#!/usr/bin/env bash
# shellcheck shell=bash
#
# Fills each backend service's Secrets Manager secret on its first apply
# (terraform-live-backend.yml). Terraform creates every
# <app>/<env>/<service>-secrets with REPLACE_ME for each of its keys
# (infra-live-backend/terraform/secrets.tf); this writes the real values from the
# GitHub environment. Only keys still REPLACE_ME are filled, one by one; a key with
# any other value is kept as it is, so values rotated by hand are never overwritten
# (production-readiness review, SEC-05). A secret with nothing to fill isn't written.
#
# Source it:  source scripts/fill-service-secrets.sh
#             fill_service_secrets "$(terraform output -json service_secret_arns)"
#
# Values come from the environment, never from arguments:
#   MONGODB_URIS       JSON object, service → its own MONGODB_URI (one Atlas user each),
#                      used in every region; or region → {service → MONGODB_URI}, for an
#                      environment with one Atlas cluster per region (docs/cognito-auth-plan.md,
#                      phase 5), each region's secrets then getting that region's URIs
#   REGION             the region being applied (falls back to AWS_REGION); read only when
#                      MONGODB_URIS is keyed by region
#   OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY
#                      generating services and shared; an unset one stays REPLACE_ME
# The keys come from the secret itself, so a key added in secrets.tf needs a case
# in value_for and nothing else. Values are never printed.
#
# Needs: aws (credentials for the secrets' region), jq.
# Tests: scripts/fill-service-secrets.test.sh (runs against a fake `aws`).

# mongodb_uris_here → the service → MONGODB_URI object for this region: MONGODB_URIS
# itself when its values are strings, or its entry for REGION (else AWS_REGION) when
# it is keyed by region.
mongodb_uris_by_region() {
  jq -e 'type == "object" and any(.[]; type == "object")' <<<"${MONGODB_URIS:-}" >/dev/null 2>&1
}
mongodb_uris_here() {
  if ! mongodb_uris_by_region; then
    printf '%s' "${MONGODB_URIS:-}"
    return 0
  fi
  local region="${REGION:-${AWS_REGION:-}}"
  if [ -z "$region" ]; then
    echo "ERROR: MONGODB_URIS is keyed by region, but REGION (or AWS_REGION) isn't set." >&2
    return 1
  fi
  jq -ec --arg r "$region" '.[$r] | select(type == "object")' <<<"$MONGODB_URIS" 2>/dev/null \
    || { echo "ERROR: MONGODB_URIS is keyed by region and has no entry for '$region'." >&2; return 1; }
}

# value_for SERVICE KEY → the value to write for KEY in SERVICE's secret, or an
# error naming what's missing.
value_for() {
  local service="$1" key="$2"
  case "$key" in
    MONGODB_URI)
      local uris where=""
      uris=$(mongodb_uris_here) || return 1
      mongodb_uris_by_region && where=" in ${REGION:-${AWS_REGION:-}}"
      jq -er --arg s "$service" '.[$s] | select(type == "string" and length > 0)' <<<"$uris" 2>/dev/null \
        || { echo "ERROR: MONGODB_URIS has no entry for '$service'$where (a JSON object, service → its MONGODB_URI)." >&2; return 1; } ;;
    # May stay REPLACE_ME: each service needs at least one LLM key, which the
    # workflow checks before apply, not every one.
    OPENAI_API_KEY | ANTHROPIC_API_KEY | GEMINI_API_KEY)
      printf '%s' "${!key:-REPLACE_ME}" ;;
    *)
      echo "ERROR: $service's secret has a key this script doesn't know: $key. Add it to value_for in scripts/fill-service-secrets.sh." >&2
      return 1 ;;
  esac
}

# secret_json SERVICE CURRENT_JSON → CURRENT_JSON with each REPLACE_ME key filled;
# every other key, and the key order, as they were. Only the keys being filled need
# a value, so a GitHub secret removed after the first apply doesn't block later ones.
secret_json() {
  local service="$1" out="$2" key value
  while IFS= read -r key; do
    value=$(value_for "$service" "$key") || return 1
    out=$(jq -c --arg k "$key" --arg v "$value" '.[$k] = $v' <<<"$out")
  done < <(jq -r 'to_entries[] | select(.value == "REPLACE_ME") | .key' <<<"$out")
  printf '%s\n' "$out"
}

# fill_service_secrets ARNS_JSON — ARNS_JSON is service → secret ARN (Terraform's
# service_secret_arns output). Every secret with a key to fill is built first;
# nothing is written unless all of them can be, so a missing value leaves no
# secret half-done.
fill_service_secrets() {
  local arns="$1" service arn current body
  local -a to_fill=() bodies=() arns_to_fill=()
  while IFS=$'\t' read -r service arn; do
    current=$(aws secretsmanager get-secret-value --secret-id "$arn" --query SecretString --output text) || {
      echo "ERROR: could not read $service's secret ($arn)." >&2
      return 1
    }
    body=$(secret_json "$service" "$current") || return 1
    if jq -e --argjson new "$body" '. == $new' <<<"$current" >/dev/null; then
      echo "$service: already set — left alone (rotate with put-secret-value, docs/infra-operations.md)."
      continue
    fi
    bodies+=("$body")
    to_fill+=("$service")
    arns_to_fill+=("$arn")
  done < <(jq -r 'to_entries[] | [.key, .value] | @tsv' <<<"$arns")

  local i
  for i in "${!to_fill[@]}"; do
    aws secretsmanager put-secret-value --secret-id "${arns_to_fill[$i]}" --secret-string "${bodies[$i]}" >/dev/null || {
      echo "ERROR: could not write ${to_fill[$i]}'s secret." >&2
      return 1
    }
    echo "${to_fill[$i]}: initialised."
  done
}
