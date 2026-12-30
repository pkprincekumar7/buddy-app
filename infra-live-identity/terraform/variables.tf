variable "app_name" {
  description = "Application name — used as a prefix for all resource names"
  type        = string
}

variable "environment" {
  description = "Identity environment: local (the local stack's pools, in dev's AWS account), dev, sbx, stg or prod (docs/cognito-auth-plan.md 6.1)."
  type        = string

  validation {
    condition     = contains(["local", "dev", "sbx", "stg", "prod"], var.environment)
    error_message = "environment must be one of: local, dev, sbx, stg, prod."
  }
}

variable "aws_region" {
  description = "The region whose locations' pools this run manages (shared/routing.json regions). Every environment has all three; local has only ap-south-1."
  type        = string

  validation {
    condition     = contains(keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions), var.aws_region)
    error_message = "aws_region must be one of shared/routing.json's regions: ${join(", ", keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions))}."
  }
  validation {
    condition     = var.environment != "local" || var.aws_region == "ap-south-1"
    error_message = "local has pools in ap-south-1 only (6.3)."
  }
}

variable "repository" {
  description = "The GitHub repository (owner/name) this stack is applied from, for the Repo default tag (L2). The workflow passes github.repository."
  type        = string
  default     = ""
}

variable "domain_name" {
  description = "The environment's domain (DOMAIN_NAME; dev's for local). Managed login is at [<env>-]auth-<location>.<domain_name> (section 2)."
  type        = string
}

variable "subdomain" {
  description = "The app's subdomain prefix (SUBDOMAIN), as infra-live-edge uses it: the web client's URLs are on the app's address."
  type        = string
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone for domain_name, in the environment's own account (HOSTED_ZONE_ID; dev's for local)."
  type        = string
}

variable "acm_certificate_arn_us_east_1" {
  description = "The us-east-1 *.<domain_name> certificate (ACM_CERTIFICATE_ARNS); the managed login domains use it, so no new certificate."
  type        = string
}

variable "dmarc_policy" {
  description = "The DMARC policy (p=) published at _dmarc.<the mail domain> by the environment's ap-south-1 run (ses.tf): none (no action asked of receivers: the record publishes no report address, so nothing is reported) or quarantine; reject once the domain's mail is known to pass. \"\" publishes nothing, for a domain whose DMARC record is kept elsewhere (and local, whose mail subdomain takes dev's)."
  type        = string

  validation {
    condition     = contains(["", "none", "quarantine", "reject"], var.dmarc_policy)
    error_message = "dmarc_policy must be none, quarantine, reject, or \"\" to publish no record."
  }
}

variable "user_pool_tier" {
  description = "Every pool's feature plan: ESSENTIALS, or PLUS in prod (11.2)."
  type        = string
}

variable "threat_protection_mode" {
  description = "Plus threat protection: OFF, AUDIT or ENFORCED. prod starts in AUDIT (compliance.md 6)."
  type        = string
  default     = "OFF"
}

variable "mobile_callback_urls" {
  description = "The mobile client's callback and sign-out URLs (the app's own scheme): auth/callback for sign-in and auth/passkey for managed login's add-a-passkey page. Empty for local, which has only the local client."
  type = object({
    callback_urls = list(string)
    logout_urls   = list(string)
  })
}

variable "local_client_port" {
  description = "local only: the Vite dev server's port for the local client's localhost URLs (6.3, mode 2)."
  type        = number
  default     = 5173
}

variable "google_client_id" {
  description = "The environment's Google OAuth client ID (from the workflow); empty until Google sign-in is turned on in phase 3."
  type        = string
  default     = ""
}

variable "google_client_secret" {
  description = "The Google OAuth client's secret, from the workflow's secret (never tfvars)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "deletion_ledger_retention_days" {
  description = "How long each deletion ledger entry is locked (Object Lock, governance mode): at least as long as the oldest Atlas backup is kept (4.9). 1 where Atlas keeps no backups (M0)."
  type        = number

  validation {
    condition     = var.deletion_ledger_retention_days >= 1 && floor(var.deletion_ledger_retention_days) == var.deletion_ledger_retention_days
    error_message = "deletion_ledger_retention_days must be a whole number of days, at least 1."
  }
}

variable "log_retention_days" {
  description = "Retention of the triggers', the WAF's and the pools' user activity log groups, and of Config's history in the evidence bucket (compliance.tf)."
  type        = number
  default     = 365
}

variable "enable_waf" {
  description = "A regional AWS WAF web ACL on every pool of the region (waf.tf): true in stg and prod, false in local, dev and sbx (6.1)."
  type        = bool
}

variable "waf_block" {
  description = "With enable_waf: false keeps every WAF rule in Count mode, as stg starts and prod does for its first days; true blocks (6.1)."
  type        = bool
  default     = false

  validation {
    condition     = !var.waf_block || var.enable_waf
    error_message = "waf_block needs enable_waf: there's no web ACL to block with."
  }
}

variable "enable_security_hub" {
  description = "AWS Security Hub (the AWS Foundational Security Best Practices standard) and the AWS Config recorder its checks run on, in this region (compliance.tf, docs/compliance.md 6): true in stg and prod, false in local, dev and sbx."
  type        = bool

  validation {
    condition     = !var.enable_security_hub || var.environment != "local"
    error_message = "local shares dev's account, whose Security Hub and Config would be dev's: keep enable_security_hub false there."
  }
}

variable "enable_audit_manager" {
  description = "With enable_security_hub: registers the account with AWS Audit Manager in this region (compliance.tf); the SOC 2 and GDPR assessments are made by hand. true in prod only."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_audit_manager || var.enable_security_hub
    error_message = "enable_audit_manager needs enable_security_hub: Audit Manager's evidence comes from Config and Security Hub."
  }
}

variable "enable_alarms" {
  description = "Email ops_email when the Pre token generation trigger errors or is throttled (alarms.tf, docs/cognito-auth-plan.md section 10): it runs on every token, so either stops sign-ins and refreshes in this region. true in stg and prod, false in local, dev and sbx."
  type        = bool
}

variable "ops_email" {
  description = "Operator email for this region's identity alert topic (the OPS_EMAIL GitHub environment variable, which the workflow passes). Must be set when enable_alarms = true."
  type        = string
  default     = ""

  validation {
    condition     = !var.enable_alarms || length(var.ops_email) > 0
    error_message = "ops_email must be set when enable_alarms = true (the OPS_EMAIL GitHub environment variable)."
  }
}
