# local with its own tfvars (tfvars/local.tfvars), every other input as the terraform-live-identity
# workflow passes it, in each of the environment's regions. Mock providers: no credentials,
# nothing is created. Run from infra-live-identity/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/local.tftest.hcl -var-file=tfvars/local.tfvars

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
  environment                   = "local"
  repository                    = "owner/buddy-app"
  domain_name                   = "learning-dev.com"
  subdomain                     = "superpower"
  hosted_zone_id                = "Z0000000000000"
  acm_certificate_arn_us_east_1 = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
}

run "local_ap_south_1_plans" {
  command = plan

  assert {
    condition     = length(aws_route53_record.dmarc) == 0
    error_message = "local publishes no DMARC record: its mail subdomain takes dev's (ses.tf)."
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.pre_token) == 0 && length(module.identity_alerts) == 0
    error_message = "local has no trigger alarms (alarms.tf: stg and prod only)."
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
    error_message = "local's pools are on ESSENTIALS, threat protection OFF (6.1)."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 1
    error_message = "local's ledger entries are locked 1 day(s), at least its Atlas backups' life (4.9)."
  }
  assert {
    condition     = join(",", keys(local.app_clients)) == "local"
    error_message = "local's pools have the local client(s) (6.1)."
  }
  assert {
    condition     = join(",", local.app_clients.local.callback_urls) == "http://localhost:5173/auth/callback,http://localhost:5173/AccountSettings,com.superpowerapp://auth/callback,com.superpowerapp://auth/passkey"
    error_message = "local's client calls back to localhost and to the mobile app (6.3, mode 2)."
  }
  assert {
    condition     = length(aws_iam_role.local_developer) == 1 && length(aws_iam_role_policy.local_developer) == 1
    error_message = "local has the role mode 2 assumes (iam.tf)."
  }
  assert {
    condition     = alltrue([for l, url in local.invite_sign_in_urls : startswith(url, "http://localhost:") && endswith(url, "/Login?location=${l}")])
    error_message = "local's invitations link to the local sign-in screen, with each pool's location (4.1)."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 0 && length(aws_wafv2_web_acl_association.pools) == 0
    error_message = "local runs without WAF (6.1)."
  }
  assert {
    condition     = length(aws_securityhub_account.main) == 0 && length(aws_config_configuration_recorder.main) == 0 && length(aws_securityhub_automation_rule.cognito_3) == 0
    error_message = "local has no Security Hub or Config (so no suppressions): it shares dev's account (compliance.tf)."
  }
}
