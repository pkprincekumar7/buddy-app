# local: the local stack's pools (docs/cognito-auth-plan.md 6.3, mode 2), in dev's AWS
# account, ap-south-1 only, each with only the local client (localhost URLs).
user_pool_tier = "ESSENTIALS"
# The mobile app's URLs (dev's), on the local client as well, so a simulator build made with
# these pools (scripts/mobile-pools.sh, with environment local) signs in to them (6.3, mode 2).
mobile_callback_urls = {
  callback_urls = ["com.superpowerapp://auth/callback", "com.superpowerapp://auth/passkey"]
  logout_urls   = ["com.superpowerapp://auth/signout"]
}
# dev's Atlas cluster is an M0, with no backups to outlive.
deletion_ledger_retention_days = 1
log_retention_days             = 30

# No WAF in local (6.1).
enable_waf = false

# No Security Hub or Config: local shares dev's account (compliance.tf).
enable_security_hub = false

# No trigger alarms here (alarms.tf); stg and prod email OPS_EMAIL.
enable_alarms = false

# No DMARC record: local-mail.<domain> takes dev's, from _dmarc.<domain> (ses.tf).
dmarc_policy = ""
