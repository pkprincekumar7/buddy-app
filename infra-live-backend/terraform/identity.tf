# ---------------------------------------------------------------------------
# Amazon Cognito — what this region's services read from the identity stack
# (docs/cognito-auth-plan.md 6.5)
#
# infra-live-identity writes each location's pool to SSM in us-east-1, and each region's
# pool ARNs and deletion ledger bucket (its ssm_write.tf). A location is live in an
# environment once its region's identity stack is applied there (docs/regions.md): regions
# are added one at a time, so only the live locations' pools are read. This region serves
# the locations routing.json gives it, which must be live (its own identity stack, applied
# first: a missing parameter fails the plan with its name), or, in an environment served
# from one region (served_from), every live location, whose pools are each in their own
# region. Every service trusts every live location's pool, so a token from a location this
# region doesn't serve is verified and then refused with 403 location_not_served
# (common.cognito), not a bare 401; only users' admin calls and ledgers are limited to the
# served locations. terraform-live-all checks the same before the plan (check_identity_live
# in scripts/workflow-inputs.sh), and the postconditions below refuse it here too.
# ---------------------------------------------------------------------------

locals {
  routing = jsondecode(file("${path.module}/../../shared/routing.json"))

  # Location → the region its pool is in.
  pool_region = merge([for r, v in local.routing.regions : { for l in v.locations : l => r }]...)

  identity_prefix = "/${var.app_name}/${var.environment}/identity"

  # The live locations: those whose pool's issuer is in SSM.
  all_locations = toset([
    for l in keys(local.pool_region) : l
    if contains(data.aws_ssm_parameters_by_path.identity.names, "${local.identity_prefix}/${l}/issuer")
  ])

  served_locations = toset(
    contains(keys(lookup(local.routing, "served_from", {})), var.environment)
    ? local.all_locations
    : local.routing.regions[var.aws_region].locations
  )
  pool_regions = toset([for l in local.served_locations : local.pool_region[l]])

  # Every service: location → issuer for every live location, and their app client IDs
  # (common.cognito), so the region check after the token check decides (403
  # location_not_served), not an unknown issuer (401).
  cognito_issuers = { for l in local.all_locations : l => data.aws_ssm_parameter.identity_issuer[l].insecure_value }
  cognito_client_ids = sort(distinct(flatten([
    for l in local.all_locations : values(jsondecode(data.aws_ssm_parameter.identity_client_ids[l].insecure_value))
  ])))

  # users: location → pool ID, and region → ledger bucket.
  user_pool_ids           = { for l in local.served_locations : l => data.aws_ssm_parameter.identity_user_pool_id[l].insecure_value }
  deletion_ledger_buckets = { for r in local.pool_regions : r => data.aws_ssm_parameter.identity_ledger_bucket[r].insecure_value }

  # The inactive-account warning's sender, at the domain identity verifies in SES (ses.tf there).
  mail_from_address = "no-reply@${var.domain_name}"

  # The admin calls users.app.identity makes, on the served locations' pools only. Those a
  # parent makes with their own access token (GetUser, UpdateUserAttributes,
  # VerifyUserAttribute) need no IAM, and AdminSetUserPassword is for the local seed only.
  # AdminSetUserMFAPreference is the settings' email-code switch (phase 3).
  users_cognito_policy = {
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = [
        "cognito-idp:AdminCreateUser",
        "cognito-idp:AdminDeleteUser",
        "cognito-idp:AdminDisableUser",
        "cognito-idp:AdminEnableUser",
        "cognito-idp:AdminGetUser",
        "cognito-idp:AdminSetUserMFAPreference",
        "cognito-idp:AdminUpdateUserAttributes",
        "cognito-idp:AdminUserGlobalSignOut",
        "cognito-idp:ListUsers",
      ]
      # A pool region's pools are the served locations' pools there, so this is only them.
      Resource = sort(distinct(flatten([for r in local.pool_regions : jsondecode(data.aws_ssm_parameter.identity_user_pool_arns[r].insecure_value)])))
    }]
  }

  # Writes an entry per deleted account and lists them after a restore (users.app.ledger).
  # Nothing deletes: Object Lock keeps every entry (infra-live-identity's ledger.tf).
  users_ledger_policy = {
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:PutObject"], Resource = sort(distinct([for b in values(local.deletion_ledger_buckets) : "arn:aws:s3:::${b}/*"])) },
      { Effect = "Allow", Action = ["s3:ListBucket"], Resource = sort(distinct([for b in values(local.deletion_ledger_buckets) : "arn:aws:s3:::${b}"])) },
    ]
  }

  # The inactive-account warning (users.app.mailer), from each pool region's SES identity and
  # only from MAIL_FROM's address. The identity has a default configuration set
  # (infra-live-identity's ses.tf, named "<app>-<environment>-cognito" there), which SES
  # applies to every send from it and checks this permission on too: without it, SES refuses
  # the send.
  users_ses_policy = {
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = ["ses:SendEmail"]
      Resource = sort(concat(
        [for r in local.pool_regions : "arn:aws:ses:${r}:${data.aws_caller_identity.current.account_id}:identity/${var.domain_name}"],
        [for r in local.pool_regions : "arn:aws:ses:${r}:${data.aws_caller_identity.current.account_id}:configuration-set/${var.app_name}-${var.environment}-cognito"],
      ))
      Condition = { StringEquals = { "ses:FromAddress" = local.mail_from_address } }
    }]
  }
}

# Every parameter the identity stacks wrote for this environment (names only; all are plain
# strings): which locations are live.
data "aws_ssm_parameters_by_path" "identity" {
  provider = aws.ssm

  path            = local.identity_prefix
  recursive       = true
  with_decryption = false

  lifecycle {
    # A region serves its own locations (served_from aside), so its identity stack comes first.
    postcondition {
      condition = contains(keys(lookup(local.routing, "served_from", {})), var.environment) || alltrue([
        for l in local.routing.regions[var.aws_region].locations : contains(self.names, "${local.identity_prefix}/${l}/issuer")
      ])
      error_message = "The identity stack isn't applied in ${var.aws_region} for ${var.environment}: its locations' pools aren't in SSM. Apply infra-live-identity in ${var.aws_region} first (docs/regions.md)."
    }
    postcondition {
      condition     = anytrue([for l in keys(local.pool_region) : contains(self.names, "${local.identity_prefix}/${l}/issuer")])
      error_message = "No location is live in ${var.environment}: no identity stack is applied. Apply infra-live-identity in at least one region first (docs/regions.md)."
    }
  }
}

data "aws_ssm_parameter" "identity_issuer" {
  provider = aws.ssm
  for_each = local.all_locations

  name = "${local.identity_prefix}/${each.key}/issuer"
}

data "aws_ssm_parameter" "identity_client_ids" {
  provider = aws.ssm
  for_each = local.all_locations

  name = "${local.identity_prefix}/${each.key}/client_ids"
}

data "aws_ssm_parameter" "identity_user_pool_id" {
  provider = aws.ssm
  for_each = local.served_locations

  name = "${local.identity_prefix}/${each.key}/user_pool_id"
}

data "aws_ssm_parameter" "identity_user_pool_arns" {
  provider = aws.ssm
  for_each = local.pool_regions

  name = "${local.identity_prefix}/${each.key}/user_pool_arns"
}

data "aws_ssm_parameter" "identity_ledger_bucket" {
  provider = aws.ssm
  for_each = local.pool_regions

  name = "${local.identity_prefix}/${each.key}/deletion_ledger_bucket"
}
