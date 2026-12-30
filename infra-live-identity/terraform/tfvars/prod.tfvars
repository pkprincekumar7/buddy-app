# prod: six pools in three regions on Plus, threat protection starting in audit-only mode
# (compliance.md 6), with WAF. No replicas for now (docs/cognito-auth-plan.md, decision 5).
user_pool_tier         = "PLUS"
threat_protection_mode = "AUDIT"
mobile_callback_urls = {
  callback_urls = ["com.superpowerapp://auth/callback", "com.superpowerapp://auth/passkey"]
  logout_urls   = ["com.superpowerapp://auth/signout"]
}
# Longer than Atlas's oldest kept snapshot (the default policy keeps monthly ones 12 months).
deletion_ledger_retention_days = 400
log_retention_days             = 365

# WAF in Count mode for prod's first days, then waf_block = true once its log is clean (6.1).
enable_waf = true
waf_block  = false

# Security Hub, Config and Audit Manager in every region; Cognito.1 suppressed while threat
# protection isn't ENFORCED (compliance.tf, compliance.md 6).
enable_security_hub  = true
enable_audit_manager = true

# The Pre token generation trigger's errors and throttles email OPS_EMAIL (alarms.tf).
enable_alarms = true

# DMARC: mail from the domain that fails DKIM and SPF goes to spam; reject once it's known to pass (ses.tf).
dmarc_policy = "quarantine"
