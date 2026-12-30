# stg: six pools in three regions, Essentials, with WAF. No replicas for now
# (docs/cognito-auth-plan.md, decision 5).
user_pool_tier = "ESSENTIALS"
mobile_callback_urls = {
  callback_urls = ["com.superpowerapp://auth/callback", "com.superpowerapp://auth/passkey"]
  logout_urls   = ["com.superpowerapp://auth/signout"]
}
# Longer than Atlas's oldest kept snapshot (the default policy keeps monthly ones 12 months).
deletion_ledger_retention_days = 400
log_retention_days             = 365

# WAF in Count mode first: run the sign-in flows, check the WAF log matched none of them,
# test the rate limit once, then set waf_block = true (6.1).
enable_waf = true
waf_block  = false

# Security Hub and Config in every region; Cognito.1 suppressed (Essentials) (compliance.tf, compliance.md 6).
enable_security_hub = true

# The Pre token generation trigger's errors and throttles email OPS_EMAIL (alarms.tf).
enable_alarms = true

# DMARC: mail from the domain that fails DKIM and SPF goes to spam (ses.tf).
dmarc_policy = "quarantine"
