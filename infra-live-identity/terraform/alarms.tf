# ---------------------------------------------------------------------------
# Trigger alarms (docs/cognito-auth-plan.md section 10): enable_alarms, stg and prod
#
# Pre token generation runs on every token Cognito issues for this region's pools, so an
# error (an exception or a timeout) or a throttle stops a sign-in or refresh. Each alarm
# emails ops_email through this region's topic. Confirm the subscription email SNS sends
# after the first apply in each region. /diagnose-incident has the steps that follow.
# ---------------------------------------------------------------------------

# Encrypted with its own customer-managed KMS key (../../modules/alerts-topic,
# production-readiness review, L11).
module "identity_alerts" {
  source = "../../modules/alerts-topic"
  count  = var.enable_alarms ? 1 : 0

  name = "${local.prefix}-identity-alerts"
}

resource "aws_sns_topic_subscription" "identity_ops_email" {
  count     = var.enable_alarms ? 1 : 0
  topic_arn = module.identity_alerts[0].topic_arn
  protocol  = "email"
  endpoint  = var.ops_email
}

locals {
  pre_token_alarms = var.enable_alarms ? {
    errors = {
      metric = "Errors"
      what   = "failed (an exception or a timeout)"
    }
    throttles = {
      metric = "Throttles"
      what   = "was throttled (the account's Lambda concurrency in ${var.aws_region} is used up)"
    }
  } : {}
}

resource "aws_cloudwatch_metric_alarm" "pre_token" {
  for_each = local.pre_token_alarms

  alarm_name          = "${local.prefix}-cognito-pre-token-${each.key}-${var.aws_region}"
  alarm_description   = "The Pre token generation trigger ${each.value.what} in ${var.aws_region}: sign-ins and refreshes of this region's pools (${join(", ", sort(tolist(local.locations)))}) fail while it does. Its log group is /${var.app_name}/${var.environment}/identity/pre_token; see /diagnose-incident, \"Sign-in or refresh fails in one region's locations\"."
  namespace           = "AWS/Lambda"
  metric_name         = each.value.metric
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.pre_token.function_name
  }

  alarm_actions = [module.identity_alerts[0].topic_arn]
  ok_actions    = [module.identity_alerts[0].topic_arn]
}
