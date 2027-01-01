variable "name_prefix" {
  description = "Prefix for the pool's and its clients' names: <app>-<environment>, e.g. superpower-dev. The pool is <name_prefix>-<location>."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]{1,100}$", var.name_prefix))
    error_message = "name_prefix must be lower-case letters, digits and hyphens."
  }
}

variable "location" {
  description = "The location this pool serves (shared/routing.json: in, apac, me, eu, us, br). One pool per location (docs/cognito-auth-plan.md section 2)."
  type        = string

  validation {
    condition     = can(regex("^[a-z]{2,8}$", var.location))
    error_message = "location must be a shared/routing.json location such as in, eu or us."
  }
}

variable "user_pool_tier" {
  description = "The pool's feature plan: ESSENTIALS, or PLUS for threat protection (prod). Lite isn't offered: the Pre token generation trigger's v2 event, which adds the uid claim, needs Essentials or Plus (5.3)."
  type        = string

  validation {
    condition     = contains(["ESSENTIALS", "PLUS"], var.user_pool_tier)
    error_message = "user_pool_tier must be ESSENTIALS or PLUS."
  }
}

variable "domain" {
  description = "The managed login custom domain, [<env>-]auth-<location>.<domain> (section 2). Passkeys are bound to it, so it never changes once users have them."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9-]+\\.)+[a-z]{2,}$", var.domain))
    error_message = "domain must be a lower-case DNS name."
  }
}

variable "certificate_arn" {
  description = "ACM certificate in us-east-1 covering domain (the existing *.<domain> wildcard in ACM_CERTIFICATE_ARNS). Cognito serves custom domains through CloudFront, so it must be in us-east-1."
  type        = string

  validation {
    condition     = can(regex("^arn:aws:acm:us-east-1:[0-9]{12}:certificate/", var.certificate_arn))
    error_message = "certificate_arn must be an ACM certificate in us-east-1."
  }
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone that holds domain (HOSTED_ZONE_ID, the zone the edge already writes to)."
  type        = string
}

variable "ses_source_arn" {
  description = "ARN of the verified SES domain identity in the pool's region that the pool sends from (its policy must let cognito-idp.amazonaws.com send)."
  type        = string
}

variable "from_email_address" {
  description = "The From address on the pool's emails, an address of the SES identity, e.g. Superpower <no-reply@learning-dev.com>."
  type        = string
}

variable "ses_configuration_set" {
  description = "SES configuration set the pool's emails go through."
  type        = string
}

variable "pre_signup_lambda_arn" {
  description = "The region's Pre sign-up function (modules/cognito/functions/pre_signup.py, 4.11)."
  type        = string
}

variable "pre_token_lambda_arn" {
  description = "The region's Pre token generation function (modules/cognito/functions/pre_token.py, 5.3), called with the v2 event."
  type        = string
}

variable "invite_sign_in_url" {
  description = "The link in the invitation email: where the invitee starts signing in (4.2)."
  type        = string

  validation {
    condition     = can(regex("^(https://|http://localhost[:/])", var.invite_sign_in_url))
    error_message = "invite_sign_in_url must be an https URL (http only for localhost, the local pools)."
  }
}

variable "app_clients" {
  description = "The pool's app clients, by name: web (confidential, for the edge token handler), mobile (public) and local (public, localhost URLs, only in the local pools). Authorization code + PKCE only (6.1)."
  type = map(object({
    generate_secret = bool
    callback_urls   = list(string)
    logout_urls     = list(string)
  }))

  validation {
    condition     = length(var.app_clients) > 0 && alltrue([for k in keys(var.app_clients) : contains(["web", "mobile", "local"], k)])
    error_message = "app_clients must name one or more of web, mobile and local."
  }
  validation {
    condition     = alltrue([for k, c in var.app_clients : length(c.callback_urls) > 0 && length(c.logout_urls) > 0])
    error_message = "Every app client needs callback and sign-out URLs."
  }
  validation {
    condition     = alltrue([for k, c in var.app_clients : c.generate_secret == (k == "web")])
    error_message = "Only the web client has a secret: mobile and local are public clients."
  }
  validation {
    condition     = alltrue(flatten([for k, c in var.app_clients : [for u in concat(c.callback_urls, c.logout_urls) : k == "local" || !can(regex("^http://", u))]]))
    error_message = "Only the local client may use http:// URLs (localhost, 6.3 mode 2)."
  }
}

variable "google_client_id" {
  description = "The environment's Google OAuth client ID. Empty: no Google sign-in on this pool (Google is turned on in phase 3)."
  type        = string
  default     = ""
}

variable "google_client_secret" {
  description = "The Google OAuth client's secret, from the workflow's secret (never tfvars). Required when google_client_id is set."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = var.google_client_id == "" || var.google_client_secret != ""
    error_message = "google_client_secret must be set when google_client_id is."
  }
}

variable "first_auth_factors" {
  description = "How users may sign in first: PASSWORD, and from phase 3 WEB_AUTHN (passkeys) and EMAIL_OTP. PASSWORD is always kept."
  type        = list(string)
  default     = ["PASSWORD"]

  validation {
    condition     = contains(var.first_auth_factors, "PASSWORD") && alltrue([for f in var.first_auth_factors : contains(["PASSWORD", "WEB_AUTHN", "EMAIL_OTP"], f)])
    error_message = "first_auth_factors must include PASSWORD, and may add WEB_AUTHN and EMAIL_OTP (no SMS)."
  }
}

variable "mfa_configuration" {
  description = "OFF, OPTIONAL or ON. Decided in docs/cognito-auth-plan.md 13.1 (item 1) and turned on in phase 3; TOTP and email codes, never SMS."
  type        = string
  default     = "OFF"

  validation {
    condition     = contains(["OFF", "OPTIONAL", "ON"], var.mfa_configuration)
    error_message = "mfa_configuration must be OFF, OPTIONAL or ON."
  }
}

variable "threat_protection_mode" {
  description = "Plus threat protection: OFF, AUDIT (logs risk, blocks nothing) or ENFORCED (full-function). Needs user_pool_tier = PLUS."
  type        = string
  default     = "OFF"

  validation {
    condition     = contains(["OFF", "AUDIT", "ENFORCED"], var.threat_protection_mode)
    error_message = "threat_protection_mode must be OFF, AUDIT or ENFORCED."
  }
  validation {
    condition     = var.threat_protection_mode == "OFF" || var.user_pool_tier == "PLUS"
    error_message = "Threat protection needs user_pool_tier = PLUS."
  }
}

variable "log_retention_days" {
  description = "Retention of the pool's user activity log group (Plus, when threat protection is on)."
  type        = number
  default     = 365

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a retention CloudWatch Logs offers (1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288 or 3653)."
  }
}
