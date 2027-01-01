# dev with its own tfvars (tfvars/dev.tfvars), every other input as the terraform-live-identity
# workflow passes it, in each of the environment's regions. Mock providers: no credentials,
# nothing is created. Run from infra-live-identity/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/dev.tftest.hcl -var-file=tfvars/dev.tfvars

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
  environment                   = "dev"
  repository                    = "owner/buddy-app"
  domain_name                   = "learning-dev.com"
  subdomain                     = "superpower"
  hosted_zone_id                = "Z0000000000000"
  acm_certificate_arn_us_east_1 = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
}

run "dev_ap_south_1_plans" {
  command = plan

  assert {
    condition     = [for r in aws_route53_record.dmarc : join(",", r.records)] == ["v=DMARC1; p=none"]
    error_message = "dev's ap-south-1 run publishes DMARC p=none (ses.tf)."
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.pre_token) == 0 && length(module.identity_alerts) == 0
    error_message = "dev has no trigger alarms (alarms.tf: stg and prod only)."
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
    error_message = "dev's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 1
    error_message = "dev's ledger entries are locked 1 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "dev's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = length(aws_iam_role.local_developer) == 0 && output.local_developer_role_arn == null
    error_message = "Only local has the local developer role (iam.tf), though it shares dev's account."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "dev's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 0 && length(aws_wafv2_web_acl_association.pools) == 0
    error_message = "dev runs without WAF (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_account.main) == 0 && length(aws_config_configuration_recorder.main) == 0 && length(aws_securityhub_automation_rule.cognito_3) == 0
    error_message = "dev has no Security Hub or Config (so no suppressions) (compliance.tf)."
  }
}

run "dev_eu_west_1_plans" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.pre_token) == 0 && length(module.identity_alerts) == 0
    error_message = "dev has no trigger alarms (alarms.tf: stg and prod only)."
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
    error_message = "dev's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 1
    error_message = "dev's ledger entries are locked 1 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "dev's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "dev's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 0 && length(aws_wafv2_web_acl_association.pools) == 0
    error_message = "dev runs without WAF (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_account.main) == 0 && length(aws_config_configuration_recorder.main) == 0 && length(aws_securityhub_automation_rule.cognito_3) == 0
    error_message = "dev has no Security Hub or Config (so no suppressions) (compliance.tf)."
  }
}

run "dev_us_east_1_plans" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.pre_token) == 0 && length(module.identity_alerts) == 0
    error_message = "dev has no trigger alarms (alarms.tf: stg and prod only)."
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
    error_message = "dev's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 1
    error_message = "dev's ledger entries are locked 1 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "mobile,web"
    error_message = "dev's pools have the mobile,web client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.mobile.callback_urls) == "com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "dev's mobile client calls back to the app for sign-in and the add-a-passkey page."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 0 && length(aws_wafv2_web_acl_association.pools) == 0
    error_message = "dev runs without WAF (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_account.main) == 0 && length(aws_config_configuration_recorder.main) == 0 && length(aws_securityhub_automation_rule.cognito_3) == 0
    error_message = "dev has no Security Hub or Config (so no suppressions) (compliance.tf)."
  }
}
