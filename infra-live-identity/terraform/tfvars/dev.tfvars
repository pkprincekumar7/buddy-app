# dev: six pools in three regions, Essentials, no WAF (docs/cognito-auth-plan.md 6.1).
user_pool_tier = "ESSENTIALS"
mobile_callback_urls = {
  callback_urls = ["com.superpowerapp://auth/callback", "com.superpowerapp://auth/passkey"]
  logout_urls   = ["com.superpowerapp://auth/signout"]
}
# dev's Atlas cluster is an M0, with no backups to outlive.
deletion_ledger_retention_days = 1
log_retention_days             = 30

# No WAF in dev (6.1).
enable_waf = false

# No Security Hub, Config or Audit Manager in dev (compliance.tf: cost, like GuardDuty).
enable_security_hub = false

# No trigger alarms here (alarms.tf); stg and prod email OPS_EMAIL.
enable_alarms = false

# DMARC p=none: receivers take no action on mail that fails (ses.tf).
dmarc_policy = "none"
