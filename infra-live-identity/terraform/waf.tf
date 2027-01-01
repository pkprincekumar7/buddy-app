# The region's AWS WAF web ACL (docs/cognito-auth-plan.md 2.1 rule 8, 6.1), on every pool
# here, where enable_waf is on (stg, prod). A regional web ACL on a user pool covers managed
# login and the Cognito API. Rules, in priority order:
#   10 — AWS Managed: Core Rule Set
#   15 — AWS Managed: Known Bad Inputs (Log4j and other exploit patterns), always blocking
#   20 — AWS Managed: Amazon IP Reputation List
#   30 — Rate limit per IP on sign-in and password reset, from managed login and the API
#
# waf_block false (stg first, prod for its first days) puts every rule but 15 in Count mode:
# run the sign-in flows, check the log shows none of them matched, test the rate limit once,
# then set it true (6.1). Since phase 3 those flows include adding a passkey
# (/passkeys/add), signing in with one, the emailed code as a first factor and as MFA: check
# the Core Rule Set doesn't match their requests (the WebAuthn bodies) and that the sign-in
# rate limit's paths below cover the emailed-code steps, since each sends an email.
#
# The token requests (/oauth2/token, GetTokensFromRefreshToken) aren't rate-limited per IP:
# the web app's come from the edge token handler (5.1), Lambda@Edge, so many users share its
# few AWS addresses, and a per-IP limit would refuse all of them at once.

locals {
  # A sign-in takes a handful of requests; 100 in 5 minutes from one address is far above a
  # person's, even behind a shared carrier or office address, and below a password-guessing
  # run. Cognito's own lockout and (prod) threat protection stay the finer check.
  waf_sign_in_rate_limit_per_5_minutes = 100

  # Managed login's sign-in and password-reset pages, and the same steps through the API.
  waf_sign_in_paths   = "^/(login|forgotPassword|confirmForgotPassword)$"
  waf_sign_in_targets = "^AWSCognitoIdentityProviderService\\.(InitiateAuth|RespondToAuthChallenge|ForgotPassword|ConfirmForgotPassword)$"
}

resource "aws_wafv2_web_acl" "pools" {
  count = var.enable_waf ? 1 : 0

  name        = "${local.prefix}-cognito-${var.aws_region}"
  description = "The ${var.environment} user pools in ${var.aws_region}: managed login and the Cognito API."
  scope       = "REGIONAL"

  default_action {
    allow {}
  }

  rule {
    name     = "AWSManagedRulesCommonRuleSet"
    priority = 10

    override_action {
      dynamic "none" {
        for_each = var.waf_block ? [1] : []
        content {}
      }
      dynamic "count" {
        for_each = var.waf_block ? [] : [1]
        content {}
      }
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.prefix}-cognito-common"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesKnownBadInputsRuleSet"
    priority = 15

    # Always blocks, even before waf_block: it matches exploit payloads (Log4j lookups and the
    # like) that no sign-in sends, so it has nothing to prove in Count mode.
    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.prefix}-cognito-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "AWSManagedRulesAmazonIpReputationList"
    priority = 20

    override_action {
      dynamic "none" {
        for_each = var.waf_block ? [1] : []
        content {}
      }
      dynamic "count" {
        for_each = var.waf_block ? [] : [1]
        content {}
      }
    }

    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAmazonIpReputationList"
        vendor_name = "AWS"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.prefix}-cognito-ip-reputation"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "SignInRateLimitPerIP"
    priority = 30

    action {
      dynamic "block" {
        for_each = var.waf_block ? [1] : []
        content {}
      }
      dynamic "count" {
        for_each = var.waf_block ? [] : [1]
        content {}
      }
    }

    statement {
      rate_based_statement {
        limit                 = local.waf_sign_in_rate_limit_per_5_minutes
        evaluation_window_sec = 300
        aggregate_key_type    = "IP"

        scope_down_statement {
          or_statement {
            statement {
              regex_match_statement {
                regex_string = local.waf_sign_in_paths
                field_to_match {
                  uri_path {}
                }
                text_transformation {
                  priority = 0
                  type     = "NONE"
                }
              }
            }
            statement {
              regex_match_statement {
                regex_string = local.waf_sign_in_targets
                field_to_match {
                  single_header {
                    name = "x-amz-target"
                  }
                }
                text_transformation {
                  priority = 0
                  type     = "NONE"
                }
              }
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${local.prefix}-cognito-sign-in-rate"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${local.prefix}-cognito"
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "pools" {
  for_each = var.enable_waf ? local.locations : toset([])

  resource_arn = module.pool[each.key].user_pool_arn
  web_acl_arn  = aws_wafv2_web_acl.pools[0].arn
}

# The web ACL's request log: how stg's Count mode is checked before Block (6.1). WAF logs
# headers and the query string, not bodies, so no password reaches it. Redacted: the session
# headers, and the query string, which carries Google's one-time code on /oauth2/idpresponse
# and can carry the email as a login hint. Each line keeps the client IP, for the log's
# retention (log_retention_days).
resource "aws_cloudwatch_log_group" "waf" {
  count = var.enable_waf ? 1 : 0
  #checkov:skip=CKV_AWS_158:AWS-managed encryption; the lines hold request metadata, with the authorization and cookie headers and the query string redacted
  # WAF requires the aws-waf-logs- prefix.
  name              = "aws-waf-logs-${local.prefix}-cognito"
  retention_in_days = var.log_retention_days
}

resource "aws_wafv2_web_acl_logging_configuration" "pools" {
  count = var.enable_waf ? 1 : 0

  resource_arn            = aws_wafv2_web_acl.pools[0].arn
  log_destination_configs = [aws_cloudwatch_log_group.waf[0].arn]

  redacted_fields {
    single_header {
      name = "authorization"
    }
  }
  redacted_fields {
    single_header {
      name = "cookie"
    }
  }
  redacted_fields {
    query_string {}
  }
}
