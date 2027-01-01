# stg with its own tfvars (tfvars/stg.tfvars), every other input as the
# terraform-live-edge workflow passes it. Mock providers: no credentials, nothing is
# created. Checks the plan's validations pass (the regions,
# served_from) and what differs by environment.
# Run from infra-live-edge/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/stg.tftest.hcl -var-file=tfvars/stg.tfvars

mock_provider "aws" {
  source = "./tests/envs/mocks"
}

mock_provider "aws" {
  alias  = "us_east_1"
  source = "./tests/envs/mocks"
}

mock_provider "time" {}

# Each pool's JWKS (identity.tf), and the identity hand-off, whose client IDs must be JSON.
mock_provider "http" {
  mock_data "http" {
    defaults = {
      status_code   = 200
      response_body = "{\"keys\":[{\"kid\":\"key-1\",\"kty\":\"RSA\",\"n\":\"AQAB\",\"e\":\"AQAB\"}]}"
    }
  }
}

# Which locations are live (identity.tf): every location's pool is applied.
override_data {
  target = data.aws_ssm_parameters_by_path.identity
  values = { names = ["/superpower/stg/identity/apac/issuer", "/superpower/stg/identity/br/issuer", "/superpower/stg/identity/eu/issuer", "/superpower/stg/identity/in/issuer", "/superpower/stg/identity/me/issuer", "/superpower/stg/identity/us/issuer", "/superpower/stg/identity/ap-south-1/deletion_ledger_bucket"] }
}

override_data {
  target = data.aws_ssm_parameter.identity_client_ids
  values = { value = "{\"mobile\":\"mobileclient\",\"web\":\"webclient\"}", insecure_value = "{\"mobile\":\"mobileclient\",\"web\":\"webclient\"}" }
}

override_data {
  target = data.aws_ssm_parameter.identity_issuer
  values = { value = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TEST", insecure_value = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TEST" }
}

override_data {
  target = data.aws_ssm_parameter.identity_domain
  values = { value = "stg-auth-in.example.com", insecure_value = "stg-auth-in.example.com" }
}

variables {
  app_name                      = "superpower"
  environment                   = "stg"
  repository                    = "owner/buddy-app"
  domain_name                   = "example.com"
  subdomain                     = "superpower"
  hosted_zone_id                = "Z0000000000000"
  acm_certificate_arn_us_east_1 = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  spa_bucket_name               = "superpower-stg-spa"
  assets_bucket_name            = "superpower-stg-assets"
  uploads_bucket_names          = { "ap-south-1" = "superpower-stg-uploads-ap-south-1", "eu-west-1" = "superpower-stg-uploads-eu-west-1", "us-east-1" = "superpower-stg-uploads-us-east-1" }
  origin_verify_secret          = "test-secret"
  ops_email                     = "ops@example.com"
}

run "stg_ap_south_1" {
  command = apply

  variables {
    backend_regions = ["ap-south-1"]
  }

  assert {
    condition     = length(aws_cloudwatch_log_delivery.cloudfront) == 0 && aws_lambda_function.log_retention.environment[0].variables["RETENTION_DAYS"] == "30"
    error_message = "stg: CloudFront access logs off (OBS-01 fix 2); the log-retention sweeper uses the environment's retention (fix 7)."
  }
  assert {
    condition     = local.fqdn == "superpower-stg.example.com" && jsonencode(distinct(values(local.location_to_region))) == jsonencode(["ap-south-1"])
    error_message = "Every location is served from ap-south-1 (served_from, DEC-01)."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.frontend) == 1 && length(aws_guardduty_detector.main) == 1 && length(aws_cloudwatch_metric_alarm.cloudfront_5xx) == 1
    error_message = "WAF, GuardDuty and the 5xx alarm on."
  }
  assert {
    condition     = length(aws_cloudtrail.main) == 0 && length(aws_kinesis_firehose_delivery_stream.waf_logs) == 0
    error_message = "No edge CloudTrail or WAF logging (no global logging bucket)."
  }
}

run "stg_a_second_region_is_refused" {
  command = plan

  variables {
    backend_regions = ["ap-south-1", "eu-west-1"]
  }

  expect_failures = [var.backend_regions]
}
