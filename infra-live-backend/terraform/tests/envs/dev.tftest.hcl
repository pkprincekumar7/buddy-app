# dev with its own tfvars (tfvars/dev.tfvars), every other input as the
# terraform-live-backend workflow passes it. Mock providers: no credentials, nothing is
# created. Checks that the plan's validations and preconditions pass
# (the regions, the connection budget, name lengths) and what differs by environment.
# Run from infra-live-backend/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/dev.tftest.hcl -var-file=tfvars/dev.tfvars

mock_provider "aws" {
  source = "./tests/envs/mocks"
}

mock_provider "aws" {
  alias  = "ssm"
  source = "./tests/mocks-ssm"
}

mock_provider "mongodbatlas" {
  source = "./tests/envs/mocks"
}

variables {
  app_name             = "superpower"
  environment          = "dev"
  repository           = "owner/buddy-app"
  domain_name          = "example.com"
  hosted_zone_id       = "Z0000000000000"
  assets_bucket_name   = "superpower-dev-assets"
  origin_verify_secret = "test-secret"
  subdomain_internal   = "superpower-internal"
  cookie_domain        = "superpower-dev.example.com"
  openai_model         = "gpt-test"
  anthropic_model      = "claude-test"
  gemini_model         = "gemini-test"
}

run "dev_ap_south_1" {
  command = apply

  variables {
    aws_region          = "ap-south-1"
    acm_certificate_arn = "arn:aws:acm:ap-south-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    uploads_bucket_name = "superpower-dev-uploads-ap-south-1"
  }

  assert {
    condition     = length(aws_synthetics_canary.api_health) == 0 && length(aws_vpc_security_group_ingress_rule.alb_from_nat) == 0
    error_message = "dev: no API health canary, so no NAT ingress on the ALB."
  }
  assert {
    condition     = length(local.services) == 16 && local.alb_internal_fqdn == "superpower-internal-dev-ap-south-1.example.com" && keys(local.user_pool_ids) == ["apac", "in", "me"] && keys(local.deletion_ledger_buckets) == ["ap-south-1"]
    error_message = "dev: every runtime, the internal ALB name, and the pools of ap-south-1's locations."
  }
  assert {
    condition     = length(aws_vpc_endpoint.atlas) == 0
    error_message = "No PrivateLink: Atlas M0 over the public endpoint."
  }
  assert {
    condition     = length(aws_guardduty_detector.main) == 0 && length(aws_cloudtrail.main) == 0
    error_message = "GuardDuty and CloudTrail off."
  }
  assert {
    condition     = module.network.flow_log_id == null && length(aws_ecr_registry_scanning_configuration.enhanced) == 0
    error_message = "No flow logs or enhanced scanning (prod only)."
  }
}

run "dev_eu_west_1" {
  command = apply

  variables {
    aws_region          = "eu-west-1"
    acm_certificate_arn = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    uploads_bucket_name = "superpower-dev-uploads-eu-west-1"
  }

  assert {
    condition     = length(local.services) == 16 && local.alb_internal_fqdn == "superpower-internal-dev-eu-west-1.example.com" && keys(local.user_pool_ids) == ["eu"] && keys(local.deletion_ledger_buckets) == ["eu-west-1"]
    error_message = "dev: every runtime, the internal ALB name, and the pools of eu-west-1's locations."
  }
  assert {
    condition     = length(aws_vpc_endpoint.atlas) == 0
    error_message = "No PrivateLink: Atlas M0 over the public endpoint."
  }
  assert {
    condition     = length(aws_guardduty_detector.main) == 0 && length(aws_cloudtrail.main) == 0
    error_message = "GuardDuty and CloudTrail off."
  }
}

run "dev_us_east_1" {
  command = apply

  variables {
    aws_region          = "us-east-1"
    acm_certificate_arn = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    uploads_bucket_name = "superpower-dev-uploads-us-east-1"
  }

  assert {
    condition     = length(local.services) == 16 && local.alb_internal_fqdn == "superpower-internal-dev-us-east-1.example.com" && keys(local.user_pool_ids) == ["br", "us"] && keys(local.deletion_ledger_buckets) == ["us-east-1"]
    error_message = "dev: every runtime, the internal ALB name, and the pools of us-east-1's locations."
  }
  assert {
    condition     = length(aws_vpc_endpoint.atlas) == 0
    error_message = "No PrivateLink: Atlas M0 over the public endpoint."
  }
  assert {
    condition     = length(aws_guardduty_detector.main) == 0 && length(aws_cloudtrail.main) == 0
    error_message = "GuardDuty and CloudTrail off."
  }
}
