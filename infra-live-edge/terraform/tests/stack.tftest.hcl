# The edge stack's security settings: the things that, if a refactor dropped them, would
# still plan and apply cleanly. Mock providers: no credentials, nothing is created.
# Run from infra-live-edge/terraform (check.sh and CI do): terraform test
#
# The per-environment tests (tests/envs) check each environment's tfvars; these check what
# every environment shares.

mock_provider "aws" {
  source = "./tests/envs/mocks"
}

mock_provider "aws" {
  alias  = "us_east_1"
  source = "./tests/envs/mocks"
}

mock_provider "time" {}

# Each pool's JWKS (identity.tf), and the identity hand-off's client IDs, which must be
# JSON (the mock's default SSM value isn't).
mock_provider "http" {
  mock_data "http" {
    defaults = {
      status_code   = 200
      response_body = "{\"keys\":[{\"kid\":\"key-1\",\"kty\":\"RSA\",\"alg\":\"RS256\",\"use\":\"sig\",\"n\":\"AQAB\",\"e\":\"AQAB\"}]}"
    }
  }
}

# Which locations are live (identity.tf): every location's pool is applied, in each
# environment a run may set.
override_data {
  target = data.aws_ssm_parameters_by_path.identity
  values = { names = [
    "/superpower/dev/identity/apac/issuer",
    "/superpower/dev/identity/br/issuer",
    "/superpower/dev/identity/eu/issuer",
    "/superpower/dev/identity/in/issuer",
    "/superpower/dev/identity/me/issuer",
    "/superpower/dev/identity/us/issuer",
    "/superpower/sbx/identity/apac/issuer",
    "/superpower/sbx/identity/br/issuer",
    "/superpower/sbx/identity/eu/issuer",
    "/superpower/sbx/identity/in/issuer",
    "/superpower/sbx/identity/me/issuer",
    "/superpower/sbx/identity/us/issuer",
    "/superpower/stg/identity/apac/issuer",
    "/superpower/stg/identity/br/issuer",
    "/superpower/stg/identity/eu/issuer",
    "/superpower/stg/identity/in/issuer",
    "/superpower/stg/identity/me/issuer",
    "/superpower/stg/identity/us/issuer",
    "/superpower/prod/identity/apac/issuer",
    "/superpower/prod/identity/br/issuer",
    "/superpower/prod/identity/eu/issuer",
    "/superpower/prod/identity/in/issuer",
    "/superpower/prod/identity/me/issuer",
    "/superpower/prod/identity/us/issuer",
  ] }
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
  values = { value = "stg-auth-test.example.com", insecure_value = "stg-auth-test.example.com" }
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
  uploads_bucket_names          = { "ap-south-1" = "superpower-stg-uploads-ap-south-1" }
  origin_verify_secret          = "current-secret"
  ops_email                     = "ops@example.com"
  backend_regions               = ["ap-south-1"]
  enable_waf                    = true
  cloudfront_price_class        = "PriceClass_100"
  enable_guardduty              = true
  enable_cloudtrail             = false
  enable_waf_logging            = false
  enable_alarms                 = true
  log_retention_days            = 30
}

run "distribution" {
  command = apply

  assert {
    condition     = aws_cloudfront_distribution.frontend.viewer_certificate[0].minimum_protocol_version == "TLSv1.2_2021" && aws_cloudfront_distribution.frontend.viewer_certificate[0].ssl_support_method == "sni-only"
    error_message = "Viewers get TLS 1.2 or later, by SNI."
  }
  assert {
    condition     = aws_cloudfront_distribution.frontend.web_acl_id == aws_wafv2_web_acl.frontend[0].arn
    error_message = "The WAF web ACL is attached to the distribution."
  }
  assert {
    condition     = aws_cloudfront_distribution.frontend.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https" && alltrue([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : contains(["https-only", "redirect-to-https"], b.viewer_protocol_policy)])
    error_message = "No behaviour serves plain HTTP."
  }
  # EDGE-03: the SPA fallback is a viewer-request function on the default behaviour only,
  # never a distribution-wide error page that turns API 404s into 200 HTML.
  assert {
    condition     = one(aws_cloudfront_distribution.frontend.default_cache_behavior[0].function_association).function_arn == aws_cloudfront_function.spa_rewrite.arn && alltrue([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : length(b.function_association) == 0])
    error_message = "spa_rewrite runs on the default behaviour and nowhere else (EDGE-03)."
  }
  assert {
    condition     = alltrue([for e in aws_cloudfront_distribution.frontend.custom_error_response : e.response_page_path == null && e.response_code == null])
    error_message = "No custom error response rewrites a status or a page (EDGE-03)."
  }
  # Z2FDTNDATAQYW2 is CloudFront's hosted zone in every account.
  assert {
    condition     = aws_route53_record.frontend.name == "superpower-stg.example.com" && aws_route53_record.frontend.type == "A" && aws_route53_record.frontend.zone_id == "Z0000000000000" && one(aws_route53_record.frontend.alias).name == aws_cloudfront_distribution.frontend.domain_name && one(aws_route53_record.frontend.alias).zone_id == "Z2FDTNDATAQYW2" && !one(aws_route53_record.frontend.alias).evaluate_target_health
    error_message = "The non-prod name superpower-stg.example.com is an A alias to the distribution, in the app's hosted zone."
  }
}

# What infra-live-frontend and deploy-live-frontend read: four String parameters under
# /<app>/<env>/edge/, each wired to the value it names.
run "ssm_outputs" {
  command = apply

  assert {
    condition     = aws_ssm_parameter.cloudfront_distribution_id.name == "/superpower/stg/edge/cloudfront_distribution_id" && aws_ssm_parameter.cloudfront_distribution_id.type == "String" && nonsensitive(aws_ssm_parameter.cloudfront_distribution_id.value) == aws_cloudfront_distribution.frontend.id
    error_message = "/superpower/stg/edge/cloudfront_distribution_id holds the distribution's ID."
  }
  assert {
    condition     = aws_ssm_parameter.cloudfront_arn.name == "/superpower/stg/edge/cloudfront_arn" && aws_ssm_parameter.cloudfront_arn.type == "String" && nonsensitive(aws_ssm_parameter.cloudfront_arn.value) == aws_cloudfront_distribution.frontend.arn
    error_message = "/superpower/stg/edge/cloudfront_arn holds the distribution's ARN."
  }
  assert {
    condition     = aws_ssm_parameter.app_url.name == "/superpower/stg/edge/app_url" && aws_ssm_parameter.app_url.type == "String" && nonsensitive(aws_ssm_parameter.app_url.value) == "https://superpower-stg.example.com"
    error_message = "/superpower/stg/edge/app_url holds the app's HTTPS URL on its public name."
  }
  assert {
    condition     = aws_ssm_parameter.s3_bucket_name.name == "/superpower/stg/edge/s3_bucket_name" && aws_ssm_parameter.s3_bucket_name.type == "String" && nonsensitive(aws_ssm_parameter.s3_bucket_name.value) == "superpower-stg-spa"
    error_message = "/superpower/stg/edge/s3_bucket_name holds the SPA bucket's name."
  }
  assert {
    condition     = aws_ssm_parameter.cloudfront_distribution_id.tags.Name == "superpower-edge-cf-dist-id-stg" && aws_ssm_parameter.cloudfront_arn.tags.Name == "superpower-edge-cf-arn-stg" && aws_ssm_parameter.app_url.tags.Name == "superpower-edge-app-url-stg" && aws_ssm_parameter.s3_bucket_name.tags.Name == "superpower-edge-s3-bucket-stg"
    error_message = "Each edge SSM parameter is tagged with its app, purpose and environment."
  }
}

# Neither Lambda@Edge function can be deleted until CloudFront has removed its edge
# replicas: the sleep waits on destroy only. Its depends_on (both functions) has no
# attribute to assert.
run "lambda_edge_replica_wait" {
  command = apply

  assert {
    condition     = time_sleep.wait_for_lambda_edge_replica_cleanup.destroy_duration == "600s" && time_sleep.wait_for_lambda_edge_replica_cleanup.create_duration == null
    error_message = "Destroy waits 600s for the Lambda@Edge replicas to go; apply doesn't wait."
  }
}

# OBS-01: on stg and prod the 5xx alarm notifies a us-east-1 topic that emails OPS_EMAIL.
run "edge_alarms" {
  command = apply

  assert {
    condition     = module.edge_alerts[0].topic_name == "superpower-edge-alerts-stg" && module.edge_alerts[0].key_arn != ""
    error_message = "The edge alarm topic is named and tagged for the app and environment, and encrypted with its own KMS key (L11)."
  }
  assert {
    condition     = aws_sns_topic_subscription.edge_ops_email[0].topic_arn == module.edge_alerts[0].topic_arn && aws_sns_topic_subscription.edge_ops_email[0].protocol == "email" && aws_sns_topic_subscription.edge_ops_email[0].endpoint == "ops@example.com"
    error_message = "The edge alarm topic emails ops_email."
  }
}

# dev and sbx: no alarms and no GuardDuty (cost).
run "no_alarms_or_guardduty_when_disabled" {
  command = apply

  variables {
    enable_alarms    = false
    enable_guardduty = false
  }

  assert {
    condition     = length(module.edge_alerts) == 0 && length(aws_sns_topic_subscription.edge_ops_email) == 0 && length(aws_cloudwatch_metric_alarm.cloudfront_5xx) == 0
    error_message = "With enable_alarms = false there is no edge alarm, topic or subscription."
  }
  assert {
    condition     = length(aws_guardduty_detector.main) == 0 && length(aws_guardduty_detector_feature.ecs_runtime) == 0
    error_message = "With enable_guardduty = false there is no detector and no runtime monitoring."
  }
}

# The us-east-1 detector is the account's only one there, so it carries ECS runtime monitoring.
run "guardduty_runtime_monitoring" {
  command = apply

  assert {
    condition     = aws_guardduty_detector_feature.ecs_runtime[0].detector_id == aws_guardduty_detector.main[0].id && aws_guardduty_detector_feature.ecs_runtime[0].name == "RUNTIME_MONITORING" && aws_guardduty_detector_feature.ecs_runtime[0].status == "ENABLED"
    error_message = "Runtime monitoring is enabled on the edge stack's us-east-1 detector."
  }
}

run "api_behaviour" {
  command = apply

  assert {
    condition     = one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/api/*"]).viewer_protocol_policy == "https-only"
    error_message = "/api/* refuses plain HTTP instead of redirecting a request with a body."
  }
  assert {
    condition     = one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/api/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad"
    error_message = "/api/* uses the managed CachingDisabled policy: no response is cached at the edge."
  }
  assert {
    condition     = one(one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/api/*"]).lambda_function_association).event_type == "origin-request" && one(one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/api/*"]).lambda_function_association).lambda_arn == aws_lambda_function.jwt_validator.qualified_arn
    error_message = "The JWT check runs on /api/* at origin-request (the only event that can pick the origin), on a published version."
  }
  assert {
    condition     = one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/api/*"]).response_headers_policy_id == aws_cloudfront_response_headers_policy.api_security.id
    error_message = "/api/* answers carry the API security headers and CORS policy."
  }
}

run "origins" {
  command = apply

  assert {
    condition     = length(aws_cloudfront_distribution.frontend.origin) == 3 && alltrue([for o in aws_cloudfront_distribution.frontend.origin : !strcontains(o.origin_id, "uploads")])
    error_message = "Three origins (SPA, assets, ALB) and no uploads origin: child photos are presigned S3 URLs, never served through CloudFront (EDGE-05)."
  }
  assert {
    condition     = alltrue([for o in aws_cloudfront_distribution.frontend.origin : o.origin_access_control_id != "" if startswith(o.origin_id, "s3-")])
    error_message = "Every S3 origin is reached with origin access control."
  }
  assert {
    condition     = aws_cloudfront_origin_access_control.frontend.signing_behavior == "always" && aws_cloudfront_origin_access_control.backend_assets.signing_behavior == "always" && aws_cloudfront_origin_access_control.frontend.signing_protocol == "sigv4"
    error_message = "OAC always signs (SigV4), so the buckets can refuse unsigned requests."
  }
  assert {
    condition     = one([for o in aws_cloudfront_distribution.frontend.origin : o if o.origin_id == "alb-backend"]).custom_origin_config[0].origin_protocol_policy == "https-only" && jsonencode(one([for o in aws_cloudfront_distribution.frontend.origin : o if o.origin_id == "alb-backend"]).custom_origin_config[0].origin_ssl_protocols) == jsonencode(["TLSv1.2"])
    error_message = "CloudFront reaches the ALB over HTTPS with TLS 1.2 only."
  }
  assert {
    condition     = one(one([for o in aws_cloudfront_distribution.frontend.origin : o if o.origin_id == "alb-backend"]).custom_header).name == "X-Origin-Verify" && one(one([for o in aws_cloudfront_distribution.frontend.origin : o if o.origin_id == "alb-backend"]).custom_header).value == "current-secret"
    error_message = "The ALB origin carries X-Origin-Verify with the current secret (EDGE-02)."
  }
}

# EDGE-02 rotation: while a new secret is being rolled out, CloudFront sends it.
run "origin_secret_during_rotation" {
  command = apply

  variables {
    origin_verify_secret_next = "next-secret"
  }

  assert {
    condition     = one(one([for o in aws_cloudfront_distribution.frontend.origin : o if o.origin_id == "alb-backend"]).custom_header).value == "next-secret"
    error_message = "During a rotation CloudFront sends the incoming secret."
  }
}

run "security_headers" {
  command = apply

  assert {
    condition = alltrue([for p in [aws_cloudfront_response_headers_policy.frontend_security, aws_cloudfront_response_headers_policy.api_security] :
      p.security_headers_config[0].strict_transport_security[0].access_control_max_age_sec == 63072000
      && p.security_headers_config[0].strict_transport_security[0].include_subdomains
      && p.security_headers_config[0].strict_transport_security[0].override
      && p.security_headers_config[0].frame_options[0].frame_option == "DENY"
      && p.security_headers_config[0].content_type_options[0].override
    ])
    error_message = "The SPA and the API send HSTS (2 years, subdomains), X-Frame-Options DENY and nosniff, overriding the origin."
  }
  assert {
    condition     = strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "default-src 'self'") && strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "frame-ancestors 'none'") && strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "object-src 'none'")
    error_message = "The SPA's CSP keeps default-src 'self', frame-ancestors 'none' and object-src 'none'."
  }
  assert {
    condition     = jsonencode(tolist(aws_cloudfront_response_headers_policy.api_security.cors_config[0].access_control_allow_origins[0].items)) == jsonencode(["https://superpower-stg.example.com"]) && aws_cloudfront_response_headers_policy.api_security.cors_config[0].access_control_allow_credentials
    error_message = "CORS with credentials allows the app's own origin only."
  }
  # Sub-resources get only what browsers apply to them: nosniff and HSTS.
  assert {
    condition = (
      aws_cloudfront_response_headers_policy.assets.name == "superpower-assets-stg"
      && aws_cloudfront_response_headers_policy.assets.security_headers_config[0].content_type_options[0].override
      && aws_cloudfront_response_headers_policy.assets.security_headers_config[0].strict_transport_security[0].access_control_max_age_sec == 63072000
      && aws_cloudfront_response_headers_policy.assets.security_headers_config[0].strict_transport_security[0].include_subdomains
      && aws_cloudfront_response_headers_policy.assets.security_headers_config[0].strict_transport_security[0].override
      && length(aws_cloudfront_response_headers_policy.assets.security_headers_config[0].content_security_policy) == 0
      && length(aws_cloudfront_response_headers_policy.assets.security_headers_config[0].frame_options) == 0
    )
    error_message = "Static assets send nosniff and HSTS (2 years, subdomains), overriding the origin, and no document-level headers."
  }
  assert {
    condition     = one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/app-assets/*"]).response_headers_policy_id == aws_cloudfront_response_headers_policy.assets.id
    error_message = "/app-assets/* answers carry the assets headers policy."
  }
}

run "waf_rules" {
  command = apply

  assert {
    condition     = one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "AuthRateLimitPerIP"]).statement[0].rate_based_statement[0].limit == 300 && one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "AuthRateLimitPerIP"]).statement[0].rate_based_statement[0].scope_down_statement[0].byte_match_statement[0].search_string == "/auth/" && length(one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "AuthRateLimitPerIP"]).action[0].block) == 1
    error_message = "The token handler's paths have their own per-IP limit, 300 in 5 minutes, which blocks."
  }

  assert {
    condition     = length(aws_wafv2_web_acl.frontend[0].default_action[0].allow) == 1 && aws_wafv2_web_acl.frontend[0].scope == "CLOUDFRONT"
    error_message = "A CloudFront web ACL that allows what no rule blocks."
  }
  assert {
    condition     = toset([for r in aws_wafv2_web_acl.frontend[0].rule : r.name]) == toset(["GeoBlockUnservedCountries", "AWSManagedRulesCommonRuleSet", "BodySizeLimit", "AWSManagedRulesKnownBadInputsRuleSet", "AWSManagedRulesAmazonIpReputationList", "RateLimitPerIP", "AuthRateLimitPerIP"])
    error_message = "The six rules are all present (geo block, CRS, body size, bad inputs, IP reputation, rate limit)."
  }
  assert {
    condition     = one([for r in aws_wafv2_web_acl.frontend[0].rule : r.priority if r.name == "GeoBlockUnservedCountries"]) == min([for r in aws_wafv2_web_acl.frontend[0].rule : r.priority]...)
    error_message = "The geo block is evaluated first."
  }
  assert {
    condition     = one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "BodySizeLimit"]).action[0].block[0].custom_response[0].response_code == 413
    error_message = "An oversized body gets the services' own 413 body_too_large."
  }
  assert {
    condition     = one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "RateLimitPerIP"]).statement[0].rate_based_statement[0].scope_down_statement[0].byte_match_statement[0].search_string == "/api/" && length(one([for r in aws_wafv2_web_acl.frontend[0].rule : r if r.name == "RateLimitPerIP"]).action[0].block) == 1
    error_message = "The per-IP rate limit blocks, and counts /api/ requests only (WAF-01)."
  }
}

run "jwt_validator" {
  command = apply

  # Phase 2b (docs/cognito-auth-plan.md 5.2): every pool of the environment, in its own
  # region whatever served_from says, with its app clients and its keys.
  assert {
    condition     = keys(local.identity_jwt_pools) == ["apac", "br", "eu", "in", "me", "us"] && local.identity_pool_regions == { apac = "ap-south-1", br = "us-east-1", eu = "eu-west-1", in = "ap-south-1", me = "ap-south-1", us = "us-east-1" }
    error_message = "The validator knows every location's pool, each in its own region."
  }
  assert {
    condition     = jsonencode(local.identity_jwt_pools["eu"]) == jsonencode({ issuer = "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TEST", client_ids = ["mobileclient", "webclient"], keys = [{ kid = "key-1", kty = "RSA", n = "AQAB", e = "AQAB", alg = "RS256", use = "sig" }] })
    error_message = "Each pool brings its issuer, both app clients and its JWKS keys."
  }
  assert {
    condition     = data.http.identity_jwks["eu"].url == "https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_TEST/.well-known/jwks.json"
    error_message = "The keys are read from the pool's own JWKS."
  }
  assert {
    condition     = local.app_origin == "https://superpower-stg.example.com"
    error_message = "The one Origin allowed to write is the app's."
  }
  assert {
    condition     = aws_lambda_function.jwt_validator.memory_size == 128 && aws_lambda_function.jwt_validator.timeout == 5
    error_message = "The validator's size and timeout."
  }

  assert {
    condition     = aws_lambda_function.jwt_validator.publish && aws_lambda_function.jwt_validator.runtime == "nodejs22.x"
    error_message = "Lambda@Edge needs a published version, on a supported Node runtime."
  }
  assert {
    condition     = aws_iam_role_policy_attachment.jwt_validator_lambda_basic.policy_arn == "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
    error_message = "The validator's role can only write its logs."
  }
}

# dev and sbx run without a WAF (cost); nothing else changes.
run "no_waf_when_disabled" {
  command = apply

  variables {
    enable_waf = false
  }

  assert {
    condition     = length(aws_wafv2_web_acl.frontend) == 0 && aws_cloudfront_distribution.frontend.web_acl_id == null
    error_message = "With enable_waf = false there is no web ACL and none attached."
  }
}

run "assets_bucket_and_the_validator_role" {
  command = apply

  assert {
    condition     = one([for s in jsondecode(aws_s3_bucket_policy.backend_assets_cf.policy).Statement : s if s.Effect == "Allow"]).Condition.StringEquals["AWS:SourceArn"] == aws_cloudfront_distribution.frontend.arn && one([for s in jsondecode(aws_s3_bucket_policy.backend_assets_cf.policy).Statement : s if s.Effect == "Allow"]).Action == "s3:GetObject" && one([for s in jsondecode(aws_s3_bucket_policy.backend_assets_cf.policy).Statement : s if s.Effect == "Allow"]).Resource == "arn:aws:s3:::superpower-stg-assets/app-assets/*"
    error_message = "Only this distribution may read the assets bucket, and only GetObject under app-assets/ (the APK and the game assets; SEC-10)."
  }
  assert {
    condition     = one([for s in jsondecode(aws_s3_bucket_policy.backend_assets_cf.policy).Statement : s if s.Effect == "Deny"]).Condition.Bool["aws:SecureTransport"] == "false" && one([for s in jsondecode(aws_s3_bucket_policy.backend_assets_cf.policy).Statement : s if s.Effect == "Deny"]).Action == "s3:*"
    error_message = "The assets bucket refuses every request not made over TLS (TF-05)."
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role.jwt_validator_lambda.assume_role_policy).Statement[0].Principal.Service) == toset(["lambda.amazonaws.com", "edgelambda.amazonaws.com"]) && length(jsondecode(aws_iam_role.jwt_validator_lambda.assume_role_policy).Statement) == 1
    error_message = "Only Lambda and Lambda@Edge assume the validator's role."
  }
}

# The web app's token handler (docs/cognito-auth-plan.md 5.1) on /auth/*.
run "token_handler" {
  command = apply

  assert {
    condition     = aws_lambda_function.token_handler.function_name == "superpower-stg-token-handler" && aws_lambda_function.token_handler.publish && aws_lambda_function.token_handler.runtime == "nodejs22.x" && aws_lambda_function.token_handler.timeout == 10
    error_message = "A published Node function with an origin-request timeout long enough for a cold start."
  }
  assert {
    condition     = keys(local.identity_web_pools) == ["apac", "br", "eu", "in", "me", "us"] && local.identity_web_pools["br"] == { domain = "stg-auth-test.example.com", region = "us-east-1", client_id = "webclient", secret_name = "superpower/stg/identity/br/web-client-secret" }
    error_message = "Each location's managed login domain, pool region, web client and secret name."
  }
  assert {
    condition     = toset(jsondecode(aws_iam_role.token_handler_lambda.assume_role_policy).Statement[0].Principal.Service) == toset(["lambda.amazonaws.com", "edgelambda.amazonaws.com"]) && aws_iam_role_policy_attachment.token_handler_lambda_basic.policy_arn == "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
    error_message = "Only Lambda and Lambda@Edge assume the handler's role, which writes its logs."
  }
  assert {
    condition = (
      length(jsondecode(aws_iam_role_policy.token_handler_secrets.policy).Statement) == 1 &&
      one(jsondecode(aws_iam_role_policy.token_handler_secrets.policy).Statement).Action == "secretsmanager:GetSecretValue" &&
      one(jsondecode(aws_iam_role_policy.token_handler_secrets.policy).Statement).Resource == [
        for l in ["apac", "br", "eu", "in", "me", "us"] : "arn:aws:secretsmanager:us-east-1:111111111111:secret:superpower/stg/identity/${l}/web-client-secret-??????"
      ]
    )
    error_message = "The handler may read only the web clients' secrets, in us-east-1."
  }
  assert {
    condition     = one(one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/auth/*"]).lambda_function_association).event_type == "origin-request" && one(one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/auth/*"]).lambda_function_association).lambda_arn == aws_lambda_function.token_handler.qualified_arn
    error_message = "/auth/* runs the token handler on origin-request."
  }
  assert {
    condition     = one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/auth/*"]).cache_policy_id == "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" && one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/auth/*"]).origin_request_policy_id == "b689b0a8-53d0-40ab-baf2-68738e2966ac" && contains(one([for b in aws_cloudfront_distribution.frontend.ordered_cache_behavior : b if b.path_pattern == "/auth/*"]).allowed_methods, "POST")
    error_message = "/auth/* has caching off, gets every viewer cookie, query string and header, and takes POST (refresh, sign-out)."
  }
  assert {
    condition     = strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "form-action 'self' https://stg-auth-test.example.com")
    error_message = "The CSP lets the sign-out form's redirect reach managed login."
  }
  assert {
    condition     = !strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "accounts.google.com") && strcontains(aws_cloudfront_response_headers_policy.frontend_security.security_headers_config[0].content_security_policy[0].content_security_policy, "script-src 'self';")
    error_message = "The SPA's CSP allows no third-party script: Google sign-in is on managed login, not in the page."
  }
  assert {
    condition     = toset(aws_cloudfront_response_headers_policy.api_security.cors_config[0].access_control_allow_headers[0].items) == toset(["Authorization", "Content-Type", "X-Request-Id"])
    error_message = "X-Client-Location is gone with the paths that had no session (5.2)."
  }
}

# prod: WAF logs go to the global logging bucket, without tokens or cookies (SEC-02).
run "waf_logging" {
  command = apply

  variables {
    environment                = "prod"
    spa_bucket_name            = "superpower-prod-spa"
    assets_bucket_name         = "superpower-prod-assets"
    uploads_bucket_names       = { "ap-south-1" = "superpower-prod-uploads-ap-south-1" }
    enable_waf_logging         = true
    enable_cloudtrail          = true
    global_logging_bucket_name = "superpower-global-logs"
    waf_log_retention_days     = 30
  }

  assert {
    condition     = toset([for f in aws_wafv2_web_acl_logging_configuration.main[0].redacted_fields : one(f.single_header).name]) == toset(["authorization", "cookie"])
    error_message = "The Authorization and Cookie headers are redacted from WAF logs (SEC-02)."
  }
  assert {
    condition     = one(aws_wafv2_web_acl_logging_configuration.main[0].logging_filter).default_behavior == "DROP"
    error_message = "Only blocked and counted requests are logged (SEC-02)."
  }
  assert {
    condition     = jsondecode(aws_iam_role.firehose[0].assume_role_policy).Statement[0].Principal.Service == "firehose.amazonaws.com" && jsondecode(aws_iam_role.firehose[0].assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "111111111111"
    error_message = "Only this account's Firehose assumes the WAF-logs role."
  }
  assert {
    condition     = toset(flatten([for s in jsondecode(aws_iam_role_policy.firehose_s3[0].policy).Statement : s.Action])) == toset(["s3:GetBucketLocation", "s3:PutObject", "s3:AbortMultipartUpload"]) && alltrue([for s in jsondecode(aws_iam_role_policy.firehose_s3[0].policy).Statement : startswith(s.Resource, "arn:aws:s3:::superpower-global-logs")])
    error_message = "Firehose may only write objects into the global logging bucket."
  }
  assert {
    condition     = aws_route53_record.frontend.name == "superpower.example.com"
    error_message = "prod's public name has no environment suffix."
  }
  assert {
    condition     = aws_s3_bucket_policy.global_logging[0].bucket == "superpower-global-logs" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailAclCheck"]).Principal.Service == "cloudtrail.amazonaws.com" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailAclCheck"]).Action == "s3:GetBucketAcl" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailAclCheck"]).Resource == "arn:aws:s3:::superpower-global-logs"
    error_message = "CloudTrail may check the global logging bucket's ACL."
  }
  assert {
    condition     = one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailWrite"]).Principal.Service == "cloudtrail.amazonaws.com" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailWrite"]).Action == "s3:PutObject" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailWrite"]).Resource == "arn:aws:s3:::superpower-global-logs/cloudtrail/*" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Sid == "CloudTrailWrite"]).Condition.StringEquals["s3:x-amz-acl"] == "bucket-owner-full-control"
    error_message = "CloudTrail may only put objects under cloudtrail/, handing the bucket owner full control."
  }
  assert {
    condition     = length([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Effect == "Allow"]) == 2 && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Effect == "Deny"]).Principal == "*" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Effect == "Deny"]).Action == "s3:*" && one([for s in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : s if s.Effect == "Deny"]).Condition.Bool["aws:SecureTransport"] == "false"
    error_message = "CloudTrail is the only principal the global logging bucket policy allows, and it refuses every request not made over TLS (TF-05)."
  }
  assert {
    condition     = aws_s3_bucket_lifecycle_configuration.global_logging[0].bucket == "superpower-global-logs" && toset([for r in aws_s3_bucket_lifecycle_configuration.global_logging[0].rule : "${r.id} ${one(r.filter).prefix} ${one(r.expiration).days}" if length(r.expiration) > 0]) == toset(["expire-waf-logs waf-logs/ 30", "expire-waf-log-errors waf-logs-errors/ 30"])
    error_message = "WAF logs and WAF log errors expire after waf_log_retention_days (SEC-02); nothing else in the bucket expires."
  }
  assert {
    condition     = one([for r in aws_s3_bucket_lifecycle_configuration.global_logging[0].rule : r if r.id == "abort-incomplete-uploads"]).abort_incomplete_multipart_upload[0].days_after_initiation == 7 && alltrue([for r in aws_s3_bucket_lifecycle_configuration.global_logging[0].rule : r.status == "Enabled"])
    error_message = "Every lifecycle rule is enabled, and incomplete uploads are aborted after 7 days."
  }
}

# stg: no CloudTrail and no WAF logging, so the stack leaves the global logging bucket alone.
run "global_logging_bucket_untouched_without_logging" {
  command = plan

  assert {
    condition     = length(aws_s3_bucket_policy.global_logging) == 0 && length(aws_s3_bucket_lifecycle_configuration.global_logging) == 0
    error_message = "Without CloudTrail or WAF logging there is no global logging bucket policy or lifecycle."
  }
}

# Each validation rule, broken alone. Every other input is the file's valid stg default.

run "environment_must_be_known" {
  command = plan

  variables {
    environment = "qa"
  }

  expect_failures = [var.environment]
}

# dev isn't in served_from, so an empty list breaks only the not-empty rule.
run "backend_regions_must_not_be_empty" {
  command = plan

  variables {
    environment          = "dev"
    backend_regions      = []
    uploads_bucket_names = {}
  }

  expect_failures = [var.backend_regions]
}

run "backend_regions_must_be_routing_regions" {
  command = plan

  variables {
    environment          = "dev"
    backend_regions      = ["ap-southeast-2"]
    uploads_bucket_names = { "ap-southeast-2" = "superpower-dev-uploads-ap-southeast-2" }
  }

  expect_failures = [var.backend_regions]
}

run "bootstrap_region_must_be_a_backend_region" {
  command = plan

  variables {
    bootstrap_region = "eu-west-1"
  }

  expect_failures = [var.bootstrap_region]
}

run "uploads_bucket_names_must_cover_every_backend_region" {
  command = plan

  variables {
    uploads_bucket_names = { "eu-west-1" = "superpower-stg-uploads-eu-west-1" }
  }

  expect_failures = [var.uploads_bucket_names]
}

run "cloudfront_price_class_must_be_known" {
  command = plan

  variables {
    cloudfront_price_class = "PriceClass_50"
  }

  expect_failures = [var.cloudfront_price_class]
}

# The bucket is set, so only the WAF rule is broken.
run "waf_logging_requires_waf" {
  command = plan

  variables {
    enable_waf                 = false
    enable_waf_logging         = true
    global_logging_bucket_name = "superpower-global-logs"
  }

  expect_failures = [var.enable_waf_logging]
}

run "waf_log_retention_days_must_be_positive" {
  command = plan

  variables {
    waf_log_retention_days = 0
  }

  expect_failures = [var.waf_log_retention_days]
}

run "global_logging_bucket_name_required_for_cloudtrail" {
  command = plan

  variables {
    enable_cloudtrail          = true
    global_logging_bucket_name = ""
  }

  expect_failures = [var.global_logging_bucket_name]
}

run "ops_email_required_for_alarms" {
  command = plan

  variables {
    ops_email = ""
  }

  expect_failures = [var.ops_email]
}

# OBS-01 fix 7: the daily sweeper gives Lambda@Edge and API canary log groups a retention.
run "log_retention_sweeper" {
  command = apply

  assert {
    condition = (
      aws_lambda_function.log_retention.function_name == "superpower-stg-log-retention" &&
      aws_lambda_function.log_retention.runtime == "python3.13" &&
      aws_lambda_function.log_retention.handler == "log_retention.lambda_handler" &&
      jsondecode(aws_lambda_function.log_retention.environment[0].variables["LOG_GROUP_PREFIXES"]) == ["/aws/lambda/us-east-1.superpower-stg-jwt-validator", "/aws/lambda/us-east-1.superpower-stg-token-handler", "/aws/lambda/cwsyn-api-health-stg-"] &&
      aws_lambda_function.log_retention.environment[0].variables["RETENTION_DAYS"] == "30" &&
      aws_cloudwatch_log_group.log_retention.retention_in_days == 30
    )
    error_message = "The sweeper sets log_retention_days on both Lambda@Edge functions' and the canary's log groups, and its own log has the same retention."
  }
  assert {
    condition = (
      aws_cloudwatch_event_rule.log_retention.schedule_expression == "rate(1 day)" &&
      aws_cloudwatch_event_target.log_retention.arn == aws_lambda_function.log_retention.arn &&
      aws_lambda_permission.log_retention.principal == "events.amazonaws.com" &&
      aws_lambda_permission.log_retention.source_arn == aws_cloudwatch_event_rule.log_retention.arn
    )
    error_message = "It runs once a day, invoked only by its own rule."
  }
  assert {
    condition = (
      one([for st in jsondecode(aws_iam_role_policy.log_retention.policy).Statement : st if st.Sid == "SetRetention"]).Resource == [
        "arn:aws:logs:*:111111111111:log-group:/aws/lambda/us-east-1.superpower-stg-jwt-validator*",
        "arn:aws:logs:*:111111111111:log-group:/aws/lambda/us-east-1.superpower-stg-token-handler*",
        "arn:aws:logs:*:111111111111:log-group:/aws/lambda/cwsyn-api-health-stg-*",
      ] &&
      one([for st in jsondecode(aws_iam_role_policy.log_retention.policy).Statement : st if st.Sid == "SetRetention"]).Action == "logs:PutRetentionPolicy"
    )
    error_message = "It may change the retention only of the groups it sweeps."
  }
  assert {
    condition     = aws_cloudwatch_metric_alarm.log_retention_errors[0].dimensions == tomap({ FunctionName = "superpower-stg-log-retention" }) && aws_cloudwatch_metric_alarm.log_retention_errors[0].alarm_actions == toset([module.edge_alerts[0].topic_arn])
    error_message = "A failed run alarms to the edge topic."
  }
}

# OBS-01 fix 2: prod's CloudFront access logs, to cloudfront-logs/ in the global logging bucket.
run "cloudfront_logging" {
  command = apply

  variables {
    environment                   = "prod"
    spa_bucket_name               = "superpower-prod-spa"
    assets_bucket_name            = "superpower-prod-assets"
    uploads_bucket_names          = { "ap-south-1" = "superpower-prod-uploads-ap-south-1" }
    enable_cloudtrail             = true
    enable_cloudfront_logging     = true
    global_logging_bucket_name    = "superpower-global-logs"
    cloudfront_log_retention_days = 60
  }

  assert {
    condition = (
      aws_cloudwatch_log_delivery_source.cloudfront[0].log_type == "ACCESS_LOGS" &&
      aws_cloudwatch_log_delivery_source.cloudfront[0].resource_arn == aws_cloudfront_distribution.frontend.arn &&
      aws_cloudwatch_log_delivery_destination.cloudfront_s3[0].output_format == "json" &&
      one(aws_cloudwatch_log_delivery_destination.cloudfront_s3[0].delivery_destination_configuration).destination_resource_arn == "arn:aws:s3:::superpower-global-logs/cloudfront-logs" &&
      aws_cloudwatch_log_delivery.cloudfront[0].delivery_destination_arn == aws_cloudwatch_log_delivery_destination.cloudfront_s3[0].arn
    )
    error_message = "The distribution's access logs go as JSON to cloudfront-logs/ in the global logging bucket."
  }
  assert {
    condition = (
      one([for st in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : st if st.Sid == "CloudFrontLogsDelivery"]).Principal.Service == "delivery.logs.amazonaws.com" &&
      one([for st in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : st if st.Sid == "CloudFrontLogsDelivery"]).Resource == "arn:aws:s3:::superpower-global-logs/cloudfront-logs/*" &&
      one([for st in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : st if st.Sid == "CloudFrontLogsDelivery"]).Condition.StringEquals["aws:SourceAccount"] == "111111111111" &&
      one([for st in jsondecode(aws_s3_bucket_policy.global_logging[0].policy).Statement : st if st.Sid == "CloudFrontLogsDelivery"]).Condition.ArnLike["aws:SourceArn"] == "arn:aws:logs:us-east-1:111111111111:delivery-source:*"
    )
    error_message = "Only this account's log deliveries may write, and only under cloudfront-logs/."
  }
  assert {
    condition     = contains([for r in aws_s3_bucket_lifecycle_configuration.global_logging[0].rule : "${r.id} ${one(r.filter).prefix} ${one(r.expiration).days}" if length(r.expiration) > 0], "expire-cloudfront-logs cloudfront-logs/ 60")
    error_message = "CloudFront logs expire after cloudfront_log_retention_days."
  }
}

# Off by default, and push alerts only with a device to send to.
run "no_cloudfront_logging_or_push_by_default" {
  command = apply

  assert {
    condition     = length(aws_cloudwatch_log_delivery.cloudfront) + length(aws_cloudwatch_log_delivery_source.cloudfront) == 0
    error_message = "No CloudFront logging unless enable_cloudfront_logging."
  }
  assert {
    condition     = length(aws_notifications_notification_hub.main) + length(aws_notifications_notification_configuration.alarms) + length(aws_notifications_event_rule.alarms) + length(aws_notifications_channel_association.alarms) == 0
    error_message = "No User Notifications resources without alarm_push_device_arns."
  }
}

run "alarm_push_to_the_mobile_app" {
  command = apply

  variables {
    alarm_push_device_arns = ["arn:aws:consolemobileapp:us-east-1:111111111111:device/abc123"]
  }

  assert {
    condition = (
      aws_notifications_notification_hub.main[0].notification_hub_region == "us-east-1" &&
      aws_notifications_event_rule.alarms[0].source == "aws.cloudwatch" &&
      aws_notifications_event_rule.alarms[0].event_type == "CloudWatch Alarm State Change" &&
      aws_notifications_event_rule.alarms[0].regions == toset(["us-east-1", "ap-south-1"]) &&
      jsondecode(aws_notifications_event_rule.alarms[0].event_pattern) == { detail = { state = { value = ["ALARM"] } } } &&
      keys(aws_notifications_channel_association.alarms) == ["arn:aws:consolemobileapp:us-east-1:111111111111:device/abc123"]
    )
    error_message = "Alarms going into ALARM in us-east-1 and every backend region are pushed to each listed device."
  }
}

run "alarm_push_device_arns_must_be_mobile_devices" {
  command = plan

  variables {
    alarm_push_device_arns = ["arn:aws:sns:us-east-1:111111111111:topic"]
  }

  expect_failures = [var.alarm_push_device_arns]
}

run "log_retention_days_must_be_a_cloudwatch_value" {
  command = plan

  variables {
    log_retention_days = 45
  }

  expect_failures = [var.log_retention_days]
}

# Regions are added one at a time (docs/regions.md): only the live locations' pools are read.
run "only_the_live_locations" {
  command = plan

  override_data {
    target = data.aws_ssm_parameters_by_path.identity
    values = { names = ["/superpower/stg/identity/apac/issuer", "/superpower/stg/identity/in/issuer", "/superpower/stg/identity/me/issuer", "/superpower/stg/identity/ap-south-1/deletion_ledger_bucket"] }
  }

  assert {
    condition     = keys(local.identity_jwt_pools) == ["apac", "in", "me"] && keys(local.identity_web_pools) == ["apac", "in", "me"] && keys(data.http.identity_jwks) == ["apac", "in", "me"]
    error_message = "Only the locations whose region's identity stack is applied are trusted and signed in to."
  }
  assert {
    condition     = keys(data.aws_ssm_parameter.identity_domain) == ["apac", "in", "me"]
    error_message = "A location that isn't live has nothing read for it, so its missing parameters fail nothing."
  }
}

run "no_location_live" {
  command = plan

  override_data {
    target = data.aws_ssm_parameters_by_path.identity
    values = { names = ["/superpower/stg/identity/ap-south-1/deletion_ledger_bucket", "/superpower/dev/identity/in/issuer"] }
  }

  expect_failures = [data.aws_ssm_parameters_by_path.identity]
}
