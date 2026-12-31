# stg with its own tfvars (tfvars/stg.tfvars), every other input as the terraform-live-identity
# workflow passes it, in each of the environment's regions. Mock providers: no credentials,
# nothing is created. Run from infra-live-identity/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/stg.tftest.hcl -var-file=tfvars/stg.tfvars

mock_provider "aws" {
  source          = "./tests/envs/mocks"
  override_during = plan
}
mock_provider "aws" {
  alias           = "us_east_1"
  source          = "./tests/envs/mocks"
  override_during = plan
}

variables {
  app_name                      = "superpower"
  environment                   = "stg"
  repository                    = "owner/buddy-app"
  domain_name                   = "learning-dev.com"
  subdomain                     = "superpower"
  hosted_zone_id                = "Z0000000000000"
  acm_certificate_arn_us_east_1 = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  ops_email                     = "ops@example.com"
}

run "stg_ap_south_1_plans" {
  command = plan

  assert {
    condition     = [for r in aws_route53_record.dmarc : join(",", r.records)] == ["v=DMARC1; p=quarantine"]
    error_message = "stg's ap-south-1 run publishes DMARC p=quarantine (ses.tf)."
  }

  assert {
    condition     = join(",", keys(aws_cloudwatch_metric_alarm.pre_token)) == "errors,throttles" && length(aws_sns_topic_subscription.identity_ops_email) == 1
    error_message = "stg emails OPS_EMAIL on the Pre token generation trigger's errors and throttles (alarms.tf)."
  }

  variables {
    aws_region = "ap-south-1"
  }

  assert {
    condition     = join(",", keys(module.pool)) == join(",", sort(jsondecode(file("../../shared/routing.json")).regions["ap-south-1"].locations))
    error_message = "One pool per location of ap-south-1."
  }
  assert {
    condition     = var.user_pool_tier == "ESSENTIALS" && var.threat_protection_mode == "OFF"
    error_message = "stg's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 400
    error_message = "stg's ledger entries are locked 400 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "stg's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "stg's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 1 && length(aws_wafv2_web_acl_association.pools) == length(module.pool) && !var.waf_block
    error_message = "stg's pools have the region's web ACL, in Count mode until its log is checked (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_standards_subscription.fsbp) == 1 && length(aws_config_configuration_recorder_status.main) == 1 && length(aws_securityhub_automation_rule.cognito_1) == 1 && startswith(aws_securityhub_automation_rule.cognito_1[0].description, "Non-production, Essentials") && length(aws_securityhub_automation_rule.cognito_3) == 1
    error_message = "stg has Security Hub (FSBP) and Config, Cognito.1 suppressed as Essentials by design and Cognito.3 as an accepted deviation (compliance.md 6)."
  }
}

run "stg_eu_west_1_plans" {
  command = plan

  assert {
    condition     = join(",", keys(aws_cloudwatch_metric_alarm.pre_token)) == "errors,throttles" && length(aws_sns_topic_subscription.identity_ops_email) == 1
    error_message = "stg emails OPS_EMAIL on the Pre token generation trigger's errors and throttles (alarms.tf)."
  }

  variables {
    aws_region = "eu-west-1"
  }

  assert {
    condition     = join(",", keys(module.pool)) == join(",", sort(jsondecode(file("../../shared/routing.json")).regions["eu-west-1"].locations))
    error_message = "One pool per location of eu-west-1."
  }
  assert {
    condition     = var.user_pool_tier == "ESSENTIALS" && var.threat_protection_mode == "OFF"
    error_message = "stg's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 400
    error_message = "stg's ledger entries are locked 400 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "stg's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "stg's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 1 && length(aws_wafv2_web_acl_association.pools) == length(module.pool) && !var.waf_block
    error_message = "stg's pools have the region's web ACL, in Count mode until its log is checked (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_standards_subscription.fsbp) == 1 && length(aws_config_configuration_recorder_status.main) == 1 && length(aws_securityhub_automation_rule.cognito_1) == 1 && startswith(aws_securityhub_automation_rule.cognito_1[0].description, "Non-production, Essentials") && length(aws_securityhub_automation_rule.cognito_3) == 1
    error_message = "stg has Security Hub (FSBP) and Config, Cognito.1 suppressed as Essentials by design and Cognito.3 as an accepted deviation (compliance.md 6)."
  }
}

run "stg_us_east_1_plans" {
  command = plan

  assert {
    condition     = join(",", keys(aws_cloudwatch_metric_alarm.pre_token)) == "errors,throttles" && length(aws_sns_topic_subscription.identity_ops_email) == 1
    error_message = "stg emails OPS_EMAIL on the Pre token generation trigger's errors and throttles (alarms.tf)."
  }

  variables {
    aws_region = "us-east-1"
  }

  assert {
    condition     = join(",", keys(module.pool)) == join(",", sort(jsondecode(file("../../shared/routing.json")).regions["us-east-1"].locations))
    error_message = "One pool per location of us-east-1."
  }
  assert {
    condition     = var.user_pool_tier == "ESSENTIALS" && var.threat_protection_mode == "OFF"
    error_message = "stg's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 400
    error_message = "stg's ledger entries are locked 400 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "stg's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "stg's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 1 && length(aws_wafv2_web_acl_association.pools) == length(module.pool) && !var.waf_block
    error_message = "stg's pools have the region's web ACL, in Count mode until its log is checked (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_standards_subscription.fsbp) == 1 && length(aws_config_configuration_recorder_status.main) == 1 && length(aws_securityhub_automation_rule.cognito_1) == 1 && startswith(aws_securityhub_automation_rule.cognito_1[0].description, "Non-production, Essentials") && length(aws_securityhub_automation_rule.cognito_3) == 1
    error_message = "stg has Security Hub (FSBP) and Config, Cognito.1 suppressed as Essentials by design and Cognito.3 as an accepted deviation (compliance.md 6)."
  }
}
