# The long-lived identity stack (docs/cognito-auth-plan.md 6.1, 6.2): one run per environment
# and region, with a user pool for each of the region's locations, the region's two triggers,
# SES, the deletion ledger, and the SSM hand-off to the full stack. Applied before the full
# stack (6.5) and never destroyed by the environment workflows or the scheduler.

data "aws_caller_identity" "current" {}

locals {
  routing   = jsondecode(file("${path.module}/../../shared/routing.json"))
  locations = toset(local.routing.regions[var.aws_region].locations)

  prefix     = "${var.app_name}-${var.environment}"
  account_id = data.aws_caller_identity.current.account_id

  # Managed login: auth-<location>.<domain> in prod, <env>-auth-<location>.<domain> elsewhere.
  auth_domains = { for l in local.locations : l => var.environment == "prod" ? "auth-${l}.${var.domain_name}" : "${var.environment}-auth-${l}.${var.domain_name}" }

  # The app's address, as infra-live-edge builds it (main.tf, fqdn).
  app_url = var.environment == "prod" ? "https://${var.subdomain}.${var.domain_name}" : "https://${var.subdomain}-${var.environment}.${var.domain_name}"

  # local's pools have only the local client (localhost, and the mobile app's URLs so a
  # simulator build signs in to them too: 6.3, mode 2); every other pool has web and mobile.
  # Each client's second callback URL is where managed login's add-a-passkey page returns to
  # (phase 3: the apps' settings link to it): the web app's settings page, and the mobile
  # app's passkey URL in mobile_callback_urls.
  local_url = "http://localhost:${var.local_client_port}"
  app_clients = var.environment == "local" ? {
    local = {
      generate_secret = false
      callback_urls   = concat(["${local.local_url}/auth/callback", "${local.local_url}/AccountSettings"], var.mobile_callback_urls.callback_urls)
      logout_urls     = concat(["${local.local_url}/"], var.mobile_callback_urls.logout_urls)
    }
    } : {
    web    = { generate_secret = true, callback_urls = ["${local.app_url}/auth/callback", "${local.app_url}/AccountSettings"], logout_urls = ["${local.app_url}/"] }
    mobile = { generate_secret = false, callback_urls = var.mobile_callback_urls.callback_urls, logout_urls = var.mobile_callback_urls.logout_urls }
  }
  # The invitation email's link (4.1, 4.2): the sign-in screen, told which pool the account is
  # in, so a first sign-in from it opens on the right location (frontend/src/pages/Login.tsx).
  invite_sign_in_urls = {
    for l in local.locations : l => "${var.environment == "local" ? local.local_url : local.app_url}/Login?location=${l}"
  }

  # SES sends from the environment's domain; local verifies its own subdomain, since dev's
  # identity stack already verifies <domain> in ap-south-1 in the same account (6.3).
  mail_domain = var.environment == "local" ? "local-mail.${var.domain_name}" : var.domain_name
}

module "pool" {
  source   = "../../modules/cognito"
  for_each = local.locations

  name_prefix            = local.prefix
  location               = each.key
  user_pool_tier         = var.user_pool_tier
  threat_protection_mode = var.threat_protection_mode
  domain                 = local.auth_domains[each.key]
  certificate_arn        = var.acm_certificate_arn_us_east_1
  hosted_zone_id         = var.hosted_zone_id
  ses_source_arn         = aws_sesv2_email_identity.mail.arn
  from_email_address     = "Superpower <no-reply@${local.mail_domain}>"
  ses_configuration_set  = aws_sesv2_configuration_set.mail.configuration_set_name
  pre_signup_lambda_arn  = aws_lambda_function.pre_signup.arn
  pre_token_lambda_arn   = aws_lambda_function.pre_token.arn
  invite_sign_in_url     = local.invite_sign_in_urls[each.key]
  app_clients            = local.app_clients
  google_client_id       = var.google_client_id
  google_client_secret   = var.google_client_secret
  log_retention_days     = var.log_retention_days

  # Phase 3 (docs/cognito-auth-plan.md 13.1, decided 2026-12-29): MFA optional, each user
  # choosing it (the apps offer email codes; TOTP is on in the pool but not offered yet), and
  # sign-in with a password or a passkey. No emailed code as a first factor (revised
  # 2027-01-02): with it, managed login sent a code after the email and never asked for the
  # password. The email code stays as MFA, for those who turn it on.
  mfa_configuration  = "OPTIONAL"
  first_auth_factors = ["PASSWORD", "WEB_AUTHN"]

  # The pool sends through SES only once the identity's DKIM records exist and its policy
  # lets Cognito send.
  depends_on = [aws_route53_record.dkim, aws_sesv2_email_identity_policy.cognito]
}
