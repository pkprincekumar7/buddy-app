variable "app_name" {
  description = "Application name used for resource naming and tagging"
  type        = string
}

variable "environment" {
  description = "Deployment environment (dev, sbx, stg, prod)"
  type        = string

  validation {
    condition     = contains(["dev", "sbx", "stg", "prod"], var.environment)
    error_message = "environment must be one of: dev, sbx, stg, prod."
  }
}

variable "domain_name" {
  description = "Root domain name (e.g. learning-dev.com)"
  type        = string
}

variable "subdomain" {
  description = "Public subdomain prefix (e.g. 'superpower' → superpower.learning-dev.com in prod, superpower-dev.learning-dev.com in dev)"
  type        = string
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone ID for the domain"
  type        = string
}

variable "acm_certificate_arn_us_east_1" {
  description = "ACM certificate ARN in us-east-1 covering the public frontend domain (CloudFront requires certs in us-east-1)"
  type        = string
}

variable "backend_regions" {
  description = "AWS regions with a deployed backend (ALB) — this is the single source of truth for every region-aware resource in this module: the jwt_validator Lambda@Edge (see lambda_edge.tf) uses it to route each /api/* request by the token's location claim with no default region, and response_headers.tf uses it to allow each region's uploads bucket in the CSP. Each entry must already be applied via infra-live-backend (its SSM alb_internal_fqdn parameter must exist, and its uploads bucket name must be present in uploads_bucket_names below) before being added here. Unless bootstrap_region below names a region, the FIRST entry is the bootstrap region (login, Google sign-in, health, hint-less register). Required — no default, so a run that doesn't pass it (TF_VAR_backend_regions from terraform-live-edge.yml's backend_regions input) fails instead of silently assuming a region."
  type        = list(string)

  validation {
    condition     = length(var.backend_regions) > 0
    error_message = "backend_regions must not be empty — the API would have no origin to route to."
  }

  validation {
    condition     = alltrue([for r in var.backend_regions : contains(keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions), r)])
    error_message = "backend_regions may only contain shared/routing.json's regions: ${join(", ", keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions))}."
  }

  # An environment in routing.json's served_from has that one backend region (DEC-01 A).
  validation {
    condition = (
      lookup(lookup(jsondecode(file("${path.module}/../../shared/routing.json")), "served_from", {}), var.environment, null) == null
      || (length(var.backend_regions) == 1 && var.backend_regions[0] == lookup(lookup(jsondecode(file("${path.module}/../../shared/routing.json")), "served_from", {}), var.environment, ""))
    )
    error_message = "${var.environment} is served from one region only (shared/routing.json served_from, DEC-01): backend_regions must be just that region."
  }
}

# The region that serves the jwt_validator Lambda@Edge's PUBLIC_PATHS
# (register, login, google, health, and refresh/logout when no
# location-bearing session is found) — every one of those requests genuinely
# lands on this region's ALB (the alb-backend origin in cloudfront.tf),
# unlike authenticated /api/* traffic, which is always re-routed by location.
#
# Chosen at apply time. "auto" (the default) keeps the original behaviour:
# whichever region is first in backend_regions. Naming a region pins it, so
# changing the backend_regions selection can't silently move every login
# worldwide to another region. Any region works — the Atlas cluster is
# reachable from every backend region via its Mongo URI.
variable "bootstrap_region" {
  description = "AWS region whose ALB serves the bootstrap (unauthenticated) API paths: login, Google sign-in, health, and hint-less register/refresh/logout. \"auto\" (default) uses the first entry of backend_regions; otherwise it must be one of backend_regions. Set via terraform-live-edge.yml's bootstrap_region input (TF_VAR_bootstrap_region)."
  type        = string
  default     = "auto"

  validation {
    condition     = var.bootstrap_region == "auto" || contains(var.backend_regions, var.bootstrap_region)
    error_message = "bootstrap_region must be \"auto\" or one of backend_regions — its ALB is the origin for login, Google sign-in and health."
  }
}

# -- S3 -----------------------------------------------------------------------
variable "spa_bucket_name" {
  description = "Pre-existing S3 frontend assets bucket name (us-east-1)"
  type        = string
}

variable "assets_bucket_name" {
  description = "Pre-existing S3 backend bucket name (us-east-1) — holds static assets under app-assets/"
  type        = string
}

variable "uploads_bucket_names" {
  description = "Pre-existing S3 uploads bucket name per region, keyed by AWS region (e.g. { \"ap-south-1\" = \"...\", \"eu-west-1\" = \"...\" }) — each holds user-generated content under uploads/, private and reached only through API-issued S3 presigned URLs (EDGE-05). Used here for the CSP's connect-src. Must contain an entry for every region in backend_regions."
  type        = map(string)

  validation {
    condition     = alltrue([for r in var.backend_regions : contains(keys(var.uploads_bucket_names), r)])
    error_message = "uploads_bucket_names must have an entry for every region in backend_regions."
  }
}

# -- CloudFront ---------------------------------------------------------------
# -- JWT ----------------------------------------------------------------------
variable "jwt_public_keys" {
  description = "Map of JWT key ID → RSA public key PEM (SubjectPublicKeyInfo / PKCS#8). Normally one entry. During key rotation, include both the outgoing and incoming key so CloudFront accepts tokens signed by either. A token whose kid isn't a key here is rejected (no default key). The backend reads the same JWT_PUBLIC_KEYS variable. See docs/jwt-keys.md."
  type        = map(string)

  validation {
    condition     = length(var.jwt_public_keys) > 0
    error_message = "jwt_public_keys must contain at least one kid → PEM entry."
  }

  validation {
    condition     = alltrue([for pem in values(var.jwt_public_keys) : can(regex("-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\\s]+-----END PUBLIC KEY-----", pem))])
    error_message = "Every jwt_public_keys value must be a PEM public key (-----BEGIN PUBLIC KEY----- ... -----END PUBLIC KEY-----). See docs/jwt-keys.md."
  }
}

# -- Origin verify --------------------------------------------------------------

variable "origin_verify_secret" {
  description = "Shared secret sent as the X-Origin-Verify custom header on every CloudFront→ALB origin request (see the alb-backend origin in cloudfront.tf; the jwt_validator Lambda@Edge copies it from there when it re-routes, so it is never in the function code). Must equal infra-live-backend's origin_verify_secret; both are set from the same ORIGIN_VERIFY_SECRET GitHub Environment Secret."
  type        = string
  sensitive   = true
}

variable "origin_verify_secret_next" {
  description = "Incoming X-Origin-Verify value during a rotation, from the optional ORIGIN_VERIFY_SECRET_NEXT GitHub Environment Secret. When set, CloudFront sends it instead of origin_verify_secret. Apply infra-live-backend in EVERY backend region with the same value first, so each ALB already accepts it. Empty (the default) outside a rotation. See docs/infra-operations.md \"Rotating the origin-verify secret\"."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}

variable "cloudfront_price_class" {
  description = "CloudFront price class controlling which edge locations serve traffic. PriceClass_100 = US/EU only; PriceClass_200 = US/EU/Asia/ME/Africa; PriceClass_All = all edge locations."
  type        = string

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.cloudfront_price_class)
    error_message = "cloudfront_price_class must be one of: PriceClass_100, PriceClass_200, PriceClass_All."
  }
}

# -- Security -----------------------------------------------------------------

variable "enable_guardduty" {
  description = "Enable GuardDuty in us-east-1, created and destroyed with the environment (its own AWS account). Skipped on dev/sbx to avoid ~$22/mo cost. Environments sharing an account: only one may set it (docs/environments.md, 5)."
  type        = bool
  default     = true
}

variable "enable_cloudtrail" {
  description = "Enable CloudTrail in us-east-1 (global service events). Requires global_logging_bucket_name to be set."
  type        = bool
  default     = true
}

# -- WAF ----------------------------------------------------------------------

variable "enable_waf" {
  description = "Enable WAF WebACL on CloudFront. Skipped on dev/sbx to avoid ~$10/mo (WebACL + 5 rules, prorated hourly) + per-request charges."
  type        = bool
  default     = true
}

# -- WAF logging --------------------------------------------------------------

variable "enable_waf_logging" {
  description = "Enable WAF full logs via Kinesis Firehose → global S3 bucket. Prod only. Requires enable_waf = true."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_waf_logging || var.enable_waf
    error_message = "enable_waf_logging requires enable_waf = true."
  }
}

variable "waf_log_retention_days" {
  description = "Days WAF log objects (waf-logs/, waf-logs-errors/) stay in the global logging bucket before S3 deletes them (SEC-02)."
  type        = number
  default     = 90

  validation {
    condition     = var.waf_log_retention_days >= 1 && floor(var.waf_log_retention_days) == var.waf_log_retention_days
    error_message = "waf_log_retention_days must be a whole number of days, 1 or more."
  }
}

variable "global_logging_bucket_name" {
  description = "Pre-existing S3 bucket in us-east-1 for CloudTrail, WAF and CloudFront access logs. Set from the GLOBAL_LOGGING_BUCKET_NAME GitHub environment variable. Must be non-empty when enable_cloudtrail, enable_waf_logging or enable_cloudfront_logging is true."
  type        = string
  default     = ""

  validation {
    condition     = (!var.enable_cloudtrail && !var.enable_waf_logging && !var.enable_cloudfront_logging) || length(var.global_logging_bucket_name) > 0
    error_message = "global_logging_bucket_name must be set when enable_cloudtrail, enable_waf_logging or enable_cloudfront_logging is true."
  }
}

variable "enable_cloudfront_logging" {
  description = "CloudFront standard logging (v2): every viewer request as JSON to global_logging_bucket_name under cloudfront-logs/ (cloudfront_logging.tf, production-readiness review OBS-01 fix 2). No delivery charge; S3 storage only. prod: true; dev/sbx/stg: false."
  type        = bool
  default     = false
}

variable "cloudfront_log_retention_days" {
  description = "Days CloudFront access log objects (cloudfront-logs/) stay in the global logging bucket before S3 deletes them."
  type        = number
  default     = 90

  validation {
    condition     = var.cloudfront_log_retention_days >= 1 && floor(var.cloudfront_log_retention_days) == var.cloudfront_log_retention_days
    error_message = "cloudfront_log_retention_days must be a whole number of days, 1 or more."
  }
}

variable "log_retention_days" {
  description = "Retention the daily sweeper (log_retention.tf) gives Lambda@Edge and API canary log groups that have none, and its own log's. The same as the backend's log_retention_days: 7 = dev/sbx, 30 = stg, 90 = prod."
  type        = number

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a retention CloudWatch Logs accepts (1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, …)."
  }
}

# -- Alarms (OBS-01) ----------------------------------------------------------

variable "enable_alarms" {
  description = "Create the edge alarms (CloudFront 5xx rate) and their SNS topic in us-east-1. true on stg and prod."
  type        = bool
  default     = false
}

variable "ops_email" {
  description = "Operator email for the edge alarm topic (the backend stack's OPS_EMAIL). Must be set when enable_alarms = true."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_alarms || length(var.ops_email) > 0
    error_message = "ops_email must be set when enable_alarms = true (the OPS_EMAIL GitHub environment variable)."
  }
}

variable "alarm_push_device_arns" {
  description = "AWS Console Mobile App devices that get a push for every alarm going into ALARM, in us-east-1 and each backend region (alarms.tf, AWS User Notifications, no charge). Each is the ARN the app's device shows once push notifications are on in it (arn:aws:consolemobileapp:…). From the optional ALARM_PUSH_DEVICE_ARNS GitHub environment variable, a JSON list; empty (the default) creates nothing. Needs enable_alarms."
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for a in var.alarm_push_device_arns : can(regex("^arn:aws:consolemobileapp:[a-z0-9-]+:[0-9]{12}:device/.+$", a))])
    error_message = "alarm_push_device_arns entries must be Console Mobile App device ARNs (arn:aws:consolemobileapp:<region>:<account>:device/<id>)."
  }
}

variable "repository" {
  description = "The GitHub repository (owner/name) this stack is applied from, for the Repo default tag (L2). The workflows pass github.repository."
  type        = string
  default     = ""
}
