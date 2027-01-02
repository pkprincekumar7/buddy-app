# One Amazon Cognito user pool for one location (docs/cognito-auth-plan.md section 2, 6.1):
# invite-only, the custom:uid attribute, both triggers, email through the region's SES, the
# managed login custom domain with its DNS record and branding, the app clients and,
# optionally, Google sign-in.
#
# The pool is never destroyed by the environment workflows: deletion protection is on, and
# prevent_destroy (a literal, as Terraform requires) stops even this stack's own destroy.
# Destroying an environment for good lifts both (6.2).

locals {
  pool_name = "${var.name_prefix}-${var.location}"
  google    = var.google_client_id != ""
  # Every client reads the uid; none may write it (5.3). custom:onboarded isn't listed at all:
  # only users sets it, with an admin call (4.8). Email is writable for 4.7, and it's the only
  # one: CreateUserPoolClient refuses email_verified as a write attribute ("Invalid write
  # attributes"), Google or not. Google's mapping of email_verified (the google provider below)
  # is Cognito's own write on a federated sign-in, not the app client's.
  read_attributes  = ["email", "email_verified", "custom:uid"]
  write_attributes = ["email"]
  # Any first factor but the password needs choice-based sign-in (USER_AUTH).
  choice_based = length(setsubtract(var.first_auth_factors, ["PASSWORD"])) > 0
}

resource "aws_cognito_user_pool" "this" {
  name                = local.pool_name
  user_pool_tier      = var.user_pool_tier
  deletion_protection = "ACTIVE"

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  username_configuration {
    case_sensitive = false
  }

  # Invite-only in every environment (4.2, decision 6): only AdminCreateUser makes users.
  admin_create_user_config {
    allow_admin_create_user_only = true

    invite_message_template {
      email_subject = "You're invited to Superpower"
      email_message = "You're invited to Superpower. Sign in at ${var.invite_sign_in_url} with your email address, {username}, and this temporary password: {####} . It expires in 7 days, and you'll choose your own password when you first sign in."
      # Never sent (no SMS configuration), but required: left out, the provider sends "" and
      # CreateUserPool refuses it (at least 6 characters, with {username} and {####}).
      sms_message = "Superpower: sign in as {username} with the temporary password {####}."
    }
  }

  # NIST SP 800-63B-4: 15+ characters and no character-class rules (13.1, decided 2026-12-28).
  password_policy {
    minimum_length                   = 15
    require_lowercase                = false
    require_uppercase                = false
    require_numbers                  = false
    require_symbols                  = false
    password_history_size            = 5
    temporary_password_validity_days = 7
  }

  # buddy-app's permanent user ID (5.3). Immutable: Cognito lets it be set only when the user
  # is created, and custom attributes can't be changed or removed once added.
  schema {
    name                     = "uid"
    attribute_data_type      = "String"
    mutable                  = false
    required                 = false
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 36
      max_length = 36
    }
  }

  # "true" once the first-run step (4.8) is done; the Pre token generation trigger copies it
  # into the access token, and every service but users refuses a token without it
  # (403 onboarding_required). Mutable, because withdrawing the child_data consent clears it,
  # but written only by users through AdminUpdateUserAttributes: no app client may write it.
  # Like every custom attribute, it can't be changed or removed once added.
  schema {
    name                     = "onboarded"
    attribute_data_type      = "String"
    mutable                  = true
    required                 = false
    developer_only_attribute = false

    string_attribute_constraints {
      min_length = 4
      max_length = 5
    }
  }

  # A changed email stays unverified, and the old one in use, until the code is entered (4.7).
  user_attribute_update_settings {
    attributes_require_verification_before_update = ["email"]
  }

  # Password reset goes to the verified email. The phone entry is only there because Cognito
  # refuses email MFA (below) while email is the sole recovery mechanism; no user has a phone
  # number (no client can write one, and SMS is off), so every reset falls through to email.
  # That gives up nothing: a reset by email already lets whoever holds the mailbox set a new
  # password and sign in.
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
    recovery_mechanism {
      name     = "verified_phone_number"
      priority = 2
    }
  }

  email_configuration {
    email_sending_account = "DEVELOPER"
    source_arn            = var.ses_source_arn
    from_email_address    = var.from_email_address
    configuration_set     = var.ses_configuration_set
  }

  lambda_config {
    pre_sign_up = var.pre_signup_lambda_arn

    pre_token_generation_config {
      lambda_arn     = var.pre_token_lambda_arn
      lambda_version = "V2_0"
    }
  }

  sign_in_policy {
    allowed_first_auth_factors = var.first_auth_factors
  }

  # Passkeys are bound to the managed login domain (relying party ID).
  dynamic "web_authn_configuration" {
    for_each = contains(var.first_auth_factors, "WEB_AUTHN") ? [1] : []
    content {
      relying_party_id  = var.domain
      user_verification = "required"
    }
  }

  mfa_configuration = var.mfa_configuration

  dynamic "software_token_mfa_configuration" {
    for_each = var.mfa_configuration == "OFF" ? [] : [1]
    content {
      enabled = true
    }
  }

  dynamic "email_mfa_configuration" {
    for_each = var.mfa_configuration == "OFF" ? [] : [1]
    content {
      subject = "Your Superpower sign-in code"
      message = "Your Superpower sign-in code is {####}"
    }
  }

  dynamic "user_pool_add_ons" {
    for_each = var.user_pool_tier == "PLUS" ? [1] : []
    content {
      advanced_security_mode = var.threat_protection_mode
    }
  }

  tags = {
    Name     = local.pool_name
    Location = var.location
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Plus user activity logs (6.1; compliance.md 6): each sign-in with its risk decision, wherever threat
# protection is on (prod), so its audit-only period's decisions are kept to review before
# ENFORCED. Cognito delivers them as vended logs, under /aws/vendedlogs/. Each line holds the
# user's sub and username, the IP, the device and the risk decision.
resource "aws_cloudwatch_log_group" "activity" {
  for_each = var.threat_protection_mode != "OFF" ? toset(["userAuthEvents"]) : toset([])
  #checkov:skip=CKV_AWS_158:AWS-managed encryption, as the identity stack's other log groups
  name              = "/aws/vendedlogs/cognito/${local.pool_name}/user-activity"
  retention_in_days = var.log_retention_days
}

resource "aws_cognito_log_delivery_configuration" "activity" {
  for_each = aws_cloudwatch_log_group.activity

  user_pool_id = aws_cognito_user_pool.this.id

  log_configurations {
    event_source = each.key
    log_level    = "INFO"

    cloud_watch_logs_configuration {
      log_group_arn = each.value.arn
    }
  }
}

# Managed login (version 2) on the custom domain, on the us-east-1 wildcard certificate.
resource "aws_cognito_user_pool_domain" "this" {
  domain                = var.domain
  certificate_arn       = var.certificate_arn
  user_pool_id          = aws_cognito_user_pool.this.id
  managed_login_version = 2
}

resource "aws_route53_record" "domain" {
  zone_id = var.hosted_zone_id
  name    = var.domain
  type    = "A"

  alias {
    name                   = aws_cognito_user_pool_domain.this.cloudfront_distribution
    zone_id                = aws_cognito_user_pool_domain.this.cloudfront_distribution_zone_id
    evaluate_target_health = false
  }
}

# Google sign-in for invited users only: the Pre sign-up trigger links it to the invited
# account (4.11). Only email and email_verified are mapped, never custom:uid: mapped
# attributes are rewritten on every federated sign-in.
resource "aws_cognito_identity_provider" "google" {
  for_each = local.google ? toset(["Google"]) : toset([])

  user_pool_id  = aws_cognito_user_pool.this.id
  provider_name = "Google"
  provider_type = "Google"

  # The last six are Google's endpoints, which Cognito fills in itself on create. Left out, every
  # plan shows them being removed (and the daily drift check fails), yet an apply can't remove
  # them. They're Google's fixed values, not settings.
  provider_details = {
    client_id                     = var.google_client_id
    client_secret                 = var.google_client_secret
    authorize_scopes              = "openid email"
    attributes_url                = "https://people.googleapis.com/v1/people/me?personFields="
    attributes_url_add_attributes = "true"
    authorize_url                 = "https://accounts.google.com/o/oauth2/v2/auth"
    oidc_issuer                   = "https://accounts.google.com"
    token_request_method          = "POST"
    token_url                     = "https://www.googleapis.com/oauth2/v4/token"
  }

  attribute_mapping = {
    username       = "sub"
    email          = "email"
    email_verified = "email_verified"
  }
}

resource "aws_cognito_user_pool_client" "this" {
  for_each = var.app_clients

  name         = "${local.pool_name}-${each.key}"
  user_pool_id = aws_cognito_user_pool.this.id

  generate_secret = each.value.generate_secret

  # Authorization code + PKCE through managed login only (5.1).
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "aws.cognito.signin.user.admin"]
  callback_urls                        = each.value.callback_urls
  logout_urls                          = each.value.logout_urls
  supported_identity_providers         = concat(["COGNITO"], local.google ? ["Google"] : [])
  # Never ALLOW_REFRESH_TOKEN_AUTH: refresh token rotation (below) refuses it; refreshes go
  # through GetTokensFromRefreshToken and the token endpoint, which need no flow here. Listed
  # explicitly because, left unset, Cognito adds ALLOW_REFRESH_TOKEN_AUTH by default. SRP alone
  # never sends the password. With passkeys or emailed codes as first factors, choice-based
  # sign-in (ALLOW_USER_AUTH), which managed login then uses, and with it
  # ALLOW_USER_PASSWORD_AUTH: choice-based sign-in offers the password only when the client
  # allows that flow, not SRP (tried on the local pools, 2027-01-02: with ALLOW_USER_AUTH and
  # SRP only, InitiateAuth answered "No available challenges for the user" for a user with a
  # password and no passkey; that this flow fixes it is to confirm on the next local apply).
  # The password then goes to Cognito itself over TLS, not by SRP, still under the pool's
  # lockout, the WAF's sign-in rate limit (waf.tf) and, in prod, threat protection.
  explicit_auth_flows = local.choice_based ? ["ALLOW_USER_AUTH", "ALLOW_USER_PASSWORD_AUTH", "ALLOW_USER_SRP_AUTH"] : ["ALLOW_USER_SRP_AUTH"]

  access_token_validity  = 5
  id_token_validity      = 5
  refresh_token_validity = 30

  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  refresh_token_rotation {
    feature                    = "ENABLED"
    retry_grace_period_seconds = 10
  }

  enable_token_revocation       = true
  prevent_user_existence_errors = "ENABLED"

  read_attributes  = local.read_attributes
  write_attributes = local.write_attributes

  depends_on = [aws_cognito_identity_provider.google]
}

# Managed login version 2 shows a page only for a client with a style: Cognito's own until
# the branding is designed.
resource "aws_cognito_managed_login_branding" "this" {
  for_each = var.app_clients

  user_pool_id                = aws_cognito_user_pool.this.id
  client_id                   = aws_cognito_user_pool_client.this[each.key].id
  use_cognito_provided_values = true
}
