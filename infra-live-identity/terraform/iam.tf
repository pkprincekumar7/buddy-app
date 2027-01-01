# local only: the role the local stack's mode 2 signs its AWS calls with
# (docs/cognito-auth-plan.md 6.3; docker-compose.cognito.yml). The local `users` service and
# moto-setup run on a laptop against the `local` pools in dev's account, so their credentials
# reach the `local` pools, their deletion ledger and their SSM parameters, and nothing of dev's:
# the operator's own profile assumes this role (LOCAL_COGNITO_AWS_PROFILE, with role_arn and
# source_profile in ~/.aws-superpower/config, docs/getting-started.md). Any principal of this
# account may assume it that its own IAM policy allows to; nobody outside the account can.
#
# The Cognito actions are the users task role's (infra-live-backend/terraform/identity.tf),
# plus AdminSetUserPassword for users.seed, which only a local pool allows (APP_ENV=local).

locals {
  local_developer = var.environment == "local"

  local_developer_trust = {
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { AWS = "arn:aws:iam::${local.account_id}:root" }
    }]
  }

  local_developer_policy = {
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "LocalPools"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminDeleteUser",
          "cognito-idp:AdminDisableUser",
          "cognito-idp:AdminEnableUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminSetUserMFAPreference",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminUpdateUserAttributes",
          "cognito-idp:AdminUserGlobalSignOut",
          "cognito-idp:ListUsers",
        ]
        Resource = [for l in sort(tolist(local.locations)) : module.pool[l].user_pool_arn]
      },
      # Writes an entry per deleted account, and lists them (users.app.ledger); Object Lock
      # keeps every entry, so nothing deletes.
      { Sid = "LedgerWrite", Effect = "Allow", Action = "s3:PutObject", Resource = "${aws_s3_bucket.deletion_ledger.arn}/*" },
      { Sid = "LedgerList", Effect = "Allow", Action = "s3:ListBucket", Resource = aws_s3_bucket.deletion_ledger.arn },
      # moto-setup reads the pools' settings (ssm_write.tf), in us-east-1, by path;
      # scripts/mobile-pools.sh one at a time, for a simulator build.
      {
        Sid    = "LocalParameters"
        Effect = "Allow"
        Action = ["ssm:GetParameter", "ssm:GetParametersByPath"]
        Resource = [
          "arn:aws:ssm:us-east-1:${local.account_id}:parameter/${var.app_name}/local/identity",
          "arn:aws:ssm:us-east-1:${local.account_id}:parameter/${var.app_name}/local/identity/*",
        ]
      },
    ]
  }
}

resource "aws_iam_role" "local_developer" {
  count = local.local_developer ? 1 : 0

  name               = "${local.prefix}-developer"
  description        = "The local stack's mode 2: the local pools, their ledger and SSM parameters only (docs/cognito-auth-plan.md 6.3)."
  assume_role_policy = jsonencode(local.local_developer_trust)
}

resource "aws_iam_role_policy" "local_developer" {
  count = local.local_developer ? 1 : 0

  name   = "local-pools"
  role   = aws_iam_role.local_developer[0].id
  policy = jsonencode(local.local_developer_policy)
}
