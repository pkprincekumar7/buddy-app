# ---------------------------------------------------------------------------
# Log retention sweeper (production-readiness review, OBS-01 fix 7) — every environment
#
# Lambda@Edge writes its logs to /aws/lambda/us-east-1.<function> in each region whose
# edge cache ran it (about 13), and Synthetics makes each backend region's API canary
# log group (/aws/lambda/cwsyn-api-health-<env>-<id>, infra-live-backend's canary.tf).
# AWS creates both at run time with no retention, so Terraform can't set one. This
# function (../lambda/log_retention.py) runs once a day, goes through every enabled
# region and gives those groups that have none var.log_retention_days. One account is
# one environment, so the prefixes only ever match this environment's groups.
#
# Cost: one short run a day, inside Lambda's free tier; its own logs are a few lines.
# ---------------------------------------------------------------------------

locals {
  log_retention_prefixes = [
    "/aws/lambda/us-east-1.${aws_lambda_function.jwt_validator.function_name}",
    "/aws/lambda/us-east-1.${aws_lambda_function.token_handler.function_name}",
    # Must match infra-live-backend's local.api_canary_name ("api-health-<env>").
    "/aws/lambda/cwsyn-api-health-${var.environment}-",
  ]
}

data "archive_file" "log_retention" {
  type        = "zip"
  source_file = "${path.module}/../lambda/log_retention.py"
  output_path = "${path.module}/../lambda/log_retention.zip"
}

resource "aws_iam_role" "log_retention" {
  name = "${var.app_name}-${var.environment}-log-retention-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "log_retention" {
  name = "log-retention"
  role = aws_iam_role.log_retention.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # The log group is Terraform's (below), so the function only writes to it.
        Sid      = "OwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.log_retention.arn}:*"
      },
      {
        # Neither takes a resource narrower than the account and region.
        Sid      = "List"
        Effect   = "Allow"
        Action   = ["logs:DescribeLogGroups", "ec2:DescribeRegions"]
        Resource = "*"
      },
      {
        Sid      = "SetRetention"
        Effect   = "Allow"
        Action   = "logs:PutRetentionPolicy"
        Resource = [for p in local.log_retention_prefixes : "arn:aws:logs:*:${data.aws_caller_identity.current.account_id}:log-group:${p}*"]
      },
    ]
  })
}

# Managed here so it has a retention, under a name Lambda doesn't make itself.
resource "aws_cloudwatch_log_group" "log_retention" {
  #checkov:skip=CKV_AWS_158:AWS-managed encryption is sufficient for a few lines a day naming log groups; a CMK adds cost without meaningful uplift
  #checkov:skip=CKV_AWS_338:Kept as long as the environment's other logs (log_retention_days); the lines carry no data worth a year
  name              = "/${var.app_name}/${var.environment}/edge/log-retention"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "log_retention" {
  #checkov:skip=CKV_AWS_116:Runs daily and is idempotent; a failure alarms (below) and the next day's run tries again, so there's nothing to replay from a DLQ
  #checkov:skip=CKV_AWS_117:Calls only the CloudWatch Logs and EC2 APIs; no VPC resources to reach
  #checkov:skip=CKV_AWS_50:X-Ray tracing not required for a once-a-day housekeeping call
  #checkov:skip=CKV_AWS_272:The package is built from this repo's source in the same apply (archive_file); code signing adds a signing profile for no change in who can publish
  #checkov:skip=CKV_AWS_115:Reserved concurrency not required — invoked once a day
  #checkov:skip=CKV_AWS_173:The environment holds only log-group prefixes and a number of days, no secrets; AWS-managed encryption is enough
  function_name    = "${var.app_name}-${var.environment}-log-retention"
  role             = aws_iam_role.log_retention.arn
  runtime          = "python3.13"
  handler          = "log_retention.lambda_handler"
  filename         = data.archive_file.log_retention.output_path
  source_code_hash = data.archive_file.log_retention.output_base64sha256
  # About 17 regions, a few calls each.
  timeout = 300

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.log_retention.name
  }

  environment {
    variables = {
      LOG_GROUP_PREFIXES = jsonencode(local.log_retention_prefixes)
      RETENTION_DAYS     = tostring(var.log_retention_days)
    }
  }
}

resource "aws_cloudwatch_event_rule" "log_retention" {
  name                = "${var.app_name}-${var.environment}-log-retention"
  description         = "Daily: set a retention on Lambda@Edge and API canary log groups that have none (log_retention.tf)."
  schedule_expression = "rate(1 day)"
}

resource "aws_cloudwatch_event_target" "log_retention" {
  rule = aws_cloudwatch_event_rule.log_retention.name
  arn  = aws_lambda_function.log_retention.arn
}

resource "aws_lambda_permission" "log_retention" {
  statement_id  = "AllowDailyRule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.log_retention.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.log_retention.arn
}

# A failed run (a region refused, a timeout): retention isn't being set, so logs keep
# growing. Emailed where enable_alarms (stg, prod).
resource "aws_cloudwatch_metric_alarm" "log_retention_errors" {
  count               = var.enable_alarms ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${var.app_name}-log-retention-failed-${var.environment}"
  alarm_description   = "The daily log-retention run failed, so new Lambda@Edge or canary log groups may keep logs for ever. Its log (/${var.app_name}/${var.environment}/edge/log-retention) names the region and error; it retries tomorrow."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    FunctionName = aws_lambda_function.log_retention.function_name
  }

  alarm_actions = [module.edge_alerts[0].topic_arn]
  ok_actions    = [module.edge_alerts[0].topic_arn]

  tags = {
    Name = "${var.app_name}-log-retention-failed-${var.environment}"
  }
}
