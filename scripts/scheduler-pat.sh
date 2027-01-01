#!/usr/bin/env bash
# shellcheck shell=bash
#
# Writes the scheduler's GitHub token into its Secrets Manager secret, outside Terraform, so
# the token is never in Terraform state or a plan (production-readiness review, SEC-01).
# infra-live-scheduler/terraform/secrets.tf makes the secret with no value; the Lambda
# dispatcher reads its current version (GITHUB_PAT_SECRET_ARN).
#
# Source it, with the token in GIT_ACTIONS_PAT (never an argument):
#   source scripts/scheduler-pat.sh
#   store_scheduler_pat REGION SECRET_ID      # after every scheduler apply
#
# It writes a new version only when the secret has none or holds a different value, so an
# apply with an unchanged token adds no version. The token goes to Secrets Manager through a
# 0600 temp file, never an argument or the log.
#
# Needs: aws (credentials for REGION).
# Tests: scripts/scheduler-pat.test.sh (runs against a fake `aws`).

# _current_pat REGION SECRET_ID → the secret's current value. Status 1 when it has none yet
# (a secret made by the apply that just ran); any other error is status 2, so a throttle or
# a missing permission never passes for "nothing stored".
_current_pat() {
  local out
  if out=$(aws secretsmanager get-secret-value --region "$1" --secret-id "$2" \
    --query SecretString --output text 2>&1); then
    printf '%s' "$out"
    return 0
  fi
  if [[ "$out" == *ResourceNotFoundException* ]]; then
    return 1
  fi
  # The error text, not the value: a failed call has no value in it.
  echo "ERROR: could not read $2: $out" >&2
  return 2
}

store_scheduler_pat() {
  local region="$1" secret_id="$2" current status=0 dir
  if [[ -z "${GIT_ACTIONS_PAT:-}" ]]; then
    echo "ERROR: GIT_ACTIONS_PAT is empty: set the environment secret." >&2
    return 1
  fi
  if [[ "$GIT_ACTIONS_PAT" =~ [[:space:]] || "$GIT_ACTIONS_PAT" == "{"* ]]; then
    echo "ERROR: GIT_ACTIONS_PAT must be the raw token: no spaces or line breaks, not a JSON object." >&2
    return 1
  fi

  current=$(_current_pat "$region" "$secret_id") || status=$?
  if [[ $status -eq 2 ]]; then
    return 1
  fi
  if [[ $status -eq 0 && "$current" == "$GIT_ACTIONS_PAT" ]]; then
    echo "The GitHub token in $secret_id is unchanged."
    return 0
  fi

  dir=$(mktemp -d)
  chmod 700 "$dir"
  (umask 077 && printf '%s' "$GIT_ACTIONS_PAT" > "$dir/pat")
  status=0
  aws secretsmanager put-secret-value --region "$region" --secret-id "$secret_id" \
    --secret-string "file://$dir/pat" >/dev/null || status=$?
  rm -rf "$dir"
  if [[ $status -ne 0 ]]; then
    echo "ERROR: could not write the GitHub token to $secret_id." >&2
    return 1
  fi
  echo "Wrote the GitHub token to $secret_id."
}
