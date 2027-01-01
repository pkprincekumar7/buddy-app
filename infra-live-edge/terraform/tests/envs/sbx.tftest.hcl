# sbx with its own tfvars (tfvars/sbx.tfvars), every other input as the
# terraform-live-edge workflow passes it. Mock providers: no credentials, nothing is
# created. Checks the plan's validations pass (the regions,
# served_from) and what differs by environment.
# Run from infra-live-edge/terraform (check.sh and CI do):
#   terraform test -test-directory=tests/envs -filter=tests/envs/sbx.tftest.hcl -var-file=tfvars/sbx.tfvars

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
  values = { names = ["/superpower/sbx/identity/apac/issuer", "/superpower/sbx/identity/br/issuer", "/superpower/sbx/identity/eu/issuer", "/superpower/sbx/identity/in/issuer", "/superpower/sbx/identity/me/issuer", "/superpower/sbx/identity/us/issuer", "/superpower/sbx/identity/ap-south-1/deletion_ledger_bucket"] }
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
  values = { value = "sbx-auth-in.example.com", insecure_value = "sbx-auth-in.example.com" }
}

variables {
  app_name                      = "superpower"
  environment                   = "sbx"
  repository                    = "owner/buddy-app"
  domain_name                   = "example.com"
  subdomain                     = "superpower"
  hosted_zone_id                = "Z0000000000000"
  acm_certificate_arn_us_east_1 = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  spa_bucket_name               = "superpower-sbx-spa"
  assets_bucket_name            = "superpower-sbx-assets"
  uploads_bucket_names          = { "ap-south-1" = "superpower-sbx-uploads-ap-south-1", "eu-west-1" = "superpower-sbx-uploads-eu-west-1", "us-east-1" = "superpower-sbx-uploads-us-east-1" }
  origin_verify_secret          = "test-secret"
}

run "sbx_1_region" {
  command = apply

  variables {
    backend_regions = ["ap-south-1"]
  }

  assert {
    condition     = length(aws_cloudwatch_log_delivery.cloudfront) == 0 && aws_lambda_function.log_retention.environment[0].variables["RETENTION_DAYS"] == "7"
    error_message = "sbx: CloudFront access logs off (OBS-01 fix 2); the log-retention sweeper uses the environment's retention (fix 7)."
  }
  assert {
    condition     = local.fqdn == "superpower-sbx.example.com" && length(local.regional_alb_fqdns) == 1 && length(distinct(values(local.location_to_region))) == 3
    error_message = "Each location routes to its own region; only the deployed ones have an ALB."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.frontend) + length(aws_cloudtrail.main) + length(aws_guardduty_detector.main) + length(aws_cloudwatch_metric_alarm.cloudfront_5xx) == 0
    error_message = "No WAF, CloudTrail, GuardDuty or alarms."
  }
}

run "sbx_3_regions" {
  command = apply

  variables {
    backend_regions = ["ap-south-1", "eu-west-1", "us-east-1"]
  }

  assert {
    condition     = local.fqdn == "superpower-sbx.example.com" && length(local.regional_alb_fqdns) == 3 && length(distinct(values(local.location_to_region))) == 3
    error_message = "Each location routes to its own region; only the deployed ones have an ALB."
  }
  assert {
    condition     = length(aws_wafv2_web_acl.frontend) + length(aws_cloudtrail.main) + length(aws_guardduty_detector.main) + length(aws_cloudwatch_metric_alarm.cloudfront_5xx) == 0
    error_message = "No WAF, CloudTrail, GuardDuty or alarms."
  }
}
