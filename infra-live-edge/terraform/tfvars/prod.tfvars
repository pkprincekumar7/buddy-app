# environment and backend_regions are supplied via workflow inputs (TF_VAR_*)
# app_name, domain_name, subdomain, hosted_zone_id, acm_certificate_arn_us_east_1,
# spa_bucket_name, assets_bucket_name are supplied via GitHub environment variables
# (TF_VAR_*; acm_certificate_arn_us_east_1 is ACM_CERTIFICATE_ARNS's us-east-1 entry)
# Note: this module has no aws_region variable — all resources are fixed to us-east-1.

# All edge locations, including South America — prod serves a genuinely
# global audience; sbx/dev/stg stay on PriceClass_100 for cost.
cloudfront_price_class = "PriceClass_All"

# Security — GuardDuty and CloudTrail always on for prod
# global_logging_bucket_name comes from the GLOBAL_LOGGING_BUCKET_NAME GitHub
# environment variable — do not set here
enable_guardduty  = true
enable_cloudtrail = true

# WAF — enabled on prod, with full logging (prod only)
enable_waf         = true
enable_waf_logging = true

# Edge alarms (OBS-01): CloudFront 5xx rate, emailed to OPS_EMAIL.
enable_alarms = true

# Retention for the Lambda@Edge and API canary log groups AWS creates with none
# (log_retention.tf, OBS-01 fix 7): the same as the backend's log_retention_days.
log_retention_days = 365

# CloudFront access logs (OBS-01 fix 2) to the global logging bucket, cloudfront-logs/,
# deleted after cloudfront_log_retention_days.
enable_cloudfront_logging = true

# prod keeps every log a year: CERT-In wants 180 days, India's DPDP Rules a year
# (docs/compliance.md C-30). WAF and CloudFront logs are in us-east-1, outside India (C-30).
cloudfront_log_retention_days = 365
waf_log_retention_days        = 365
