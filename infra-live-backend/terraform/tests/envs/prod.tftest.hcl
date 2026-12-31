# prod with its own tfvars (tfvars/prod.tfvars), every other input as the
# terraform-live-backend workflow passes it. Mock providers: no credentials, nothing is
# created. Checks that the plan's validations and preconditions pass
# (the regions, the connection budget, name lengths) and what differs by environment.
# Run from infra-live-backend/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/prod.tftest.hcl -var-file=tfvars/prod.tfvars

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
  environment          = "prod"
  repository           = "owner/buddy-app"
  domain_name          = "example.com"
  hosted_zone_id       = "Z0000000000000"
  assets_bucket_name   = "superpower-prod-assets"
  origin_verify_secret = "test-secret"
  subdomain_internal   = "superpower-internal"
  cookie_domain        = "superpower.example.com"
  openai_model         = "gpt-test"
  anthropic_model      = "claude-test"
  gemini_model         = "gemini-test"
  ops_email            = "ops@example.com"
  atlas_project_id     = "0123456789abcdef01234567"
}

run "prod_ap_south_1" {
  command = apply

  variables {
    aws_region                   = "ap-south-1"
    acm_certificate_arn          = "arn:aws:acm:ap-south-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    uploads_bucket_name          = "superpower-prod-uploads-ap-south-1"
    regional_logging_bucket_name = "superpower-prod-logs-ap-south-1"
  }

  assert {
    condition     = contains(keys(aws_cloudwatch_metric_alarm.valkey), "replication_lag")
    error_message = "prod: its Valkey replica gets a replication-lag alarm (OBS-01 fix 6)."
  }
  assert {
    condition     = length(aws_synthetics_canary.api_health) == 1 && length(aws_cloudwatch_metric_alarm.api_canary) == 1
    error_message = "prod: the API health canary and its alarm (OBS-01 fix 8)."
  }
  assert {
    condition     = length(local.services) == 16 && local.alb_internal_fqdn == "superpower-internal-ap-south-1.example.com" && keys(local.user_pool_ids) == ["apac", "br", "eu", "in", "me", "us"] && keys(local.deletion_ledger_buckets) == ["ap-south-1", "eu-west-1", "us-east-1"]
    error_message = "prod: every runtime, the internal ALB name, and every location's pool, each in its own region (served from ap-south-1)."
  }
  assert {
    condition     = sum(values(local.mongo_peak_tasks)) == 81 && local.mongo_peak_connections == 891
    error_message = "prod: 81 Mongo tasks at peak open 891 connections, inside the 1050 budget (the figure tfvars/prod.tfvars and docs/infra-operations.md quote)."
  }
  assert {
    condition     = length(aws_vpc_endpoint.atlas) == 1
    error_message = "The Atlas PrivateLink endpoint (DEC-02)."
  }
  assert {
    condition     = length(aws_guardduty_detector.main) == 1 && length(aws_cloudtrail.main) == 1
    error_message = "GuardDuty and CloudTrail on."
  }
  assert {
    condition     = module.network.flow_log_id != null && length(aws_ecr_registry_scanning_configuration.enhanced) == 1 && length(module.network.interface_endpoint_ids) == 6
    error_message = "Flow logs (L10), enhanced ECR scanning (L19) and the six interface endpoints, monitoring included (L17)."
  }
  assert {
    condition     = alltrue([for g in aws_cloudwatch_log_group.service : g.retention_in_days == 365])
    error_message = "prod keeps its services' logs a year (CERT-In, the DPDP Rules: docs/compliance.md C-30)."
  }
}

# Served from ap-south-1 only (shared/routing.json served_from, DEC-01).
run "prod_eu_west_1_is_refused" {
  command = plan

  variables {
    aws_region                   = "eu-west-1"
    acm_certificate_arn          = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
    uploads_bucket_name          = "superpower-prod-uploads-eu-west-1"
    regional_logging_bucket_name = "superpower-prod-logs-eu-west-1"
  }

  expect_failures = [var.aws_region]
}
