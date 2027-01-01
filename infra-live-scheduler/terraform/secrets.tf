# ---------------------------------------------------------------------------
# Secrets Manager — GitHub Personal Access Token
#
# Terraform makes the secret only, never its value, so the token is never in
# Terraform state or a plan (production-readiness review, SEC-01). After each
# apply, terraform-live-scheduler.yml writes the GIT_ACTIONS_PAT environment
# secret into it with scripts/scheduler-pat.sh (put-secret-value, only when it
# differs). The GitHub environment secret stays the source of truth.
#
# The token: fine-grained, this repository only, Actions: Read and write and
# nothing else (SEC-03; see terraform-live-scheduler.yml). Not a classic PAT, whose
# repo + workflow scopes reach every repository the account can.
#
# WARNING: The secret value is a plain string (not JSON) — just the raw
# token. Do NOT wrap it in a JSON object.
# ---------------------------------------------------------------------------

resource "aws_secretsmanager_secret" "github_pat" {
  #checkov:skip=CKV_AWS_149:AWS-managed encryption is sufficient for this threat model; CMK rotation deferred
  #checkov:skip=CKV2_AWS_57:Automatic rotation not applicable — PAT is a GitHub credential rotated via GitHub

  name        = "${var.app_name}/${var.environment}/github-actions-pat"
  description = "GitHub PAT for EventBridge Scheduler (${var.environment}) to trigger GitHub Actions workflows"

  # Force-delete immediately on destroy so the name is free for re-apply.
  recovery_window_in_days = 0

  tags = {
    Name = "${var.app_name}-${var.environment}-github-actions-pat"
  }
}

# The version Terraform used to write (secret_string = var.github_pat) leaves the
# state without being deleted: the token stays the secret's current value until
# scripts/scheduler-pat.sh next writes it. Earlier state versions in the state
# bucket still hold the old token, so rotate it once after this applies.
removed {
  from = aws_secretsmanager_secret_version.github_pat

  lifecycle {
    destroy = false
  }
}
