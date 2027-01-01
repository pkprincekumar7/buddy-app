# ---------------------------------------------------------------------------
# API health canary — enable_api_canary (stg, prod; production-readiness review,
# OBS-01 fix 8)
#
# /api/health through CloudFront reaches only the region Lambda@Edge routes it to, and
# Route 53 health checks can't send the X-Origin-Verify header (they'd get the
# listener's 403). So each region runs a CloudWatch Synthetics canary that calls its own
# ALB directly, by its internal name, with the header (../canary/api_health.js), every
# 5 minutes, and alarms after two failed runs in a row.
#
# How it reaches the ALB: the ALB takes 443 only from CloudFront's prefix list
# (../../modules/alb). The canary runs in the private subnets, so its calls leave through
# the NAT gateways and come back to the ALB's public address from the NAT IPs, which
# get their own ingress rule below. That opens nothing new to the internet: only this
# VPC's own traffic leaves from those IPs, and it still needs the header.
#
# The secret: a SecureString SSM parameter (the AWS-managed key, no charge) holding
# origin_verify_secret, read by the canary at run time. The value is already in this
# stack's state (the ALB rule, SEC-01). After a rotation the next apply updates it.
#
# Cost: about $0.0012 a run, so ~$10.40 a month per region at every 5 minutes, plus the
# alarm ($0.10) and a few MB of run artifacts a month under canary/ in the regional
# logging bucket (the bucket's own lifecycle rules, set by hand, apply).
#
# Destroy: the canary's network interfaces outlive it by up to ~20+ minutes, so its security
# group and the private subnets wait up to 40 minutes on delete (below, modules/network).
#
# The canary's function is cwsyn-<name>-<id>, and Synthetics creates its log group
# itself, with no retention: infra-live-edge's log-retention sweeper (log_retention.tf)
# sets one on /aws/lambda/cwsyn-api-health-<env>-* in every region. Keep the names in step.
# ---------------------------------------------------------------------------

locals {
  # Short and lowercase: canary names are per account and region, and one account is
  # one environment.
  api_canary_name = "api-health-${var.environment}"
  # The newest Node.js runtime (2026-12); AWS deprecates old ones on a schedule, so bump it
  # when the console says so.
  api_canary_runtime = "syn-nodejs-puppeteer-19.0"
  # A run is a success or a failure, so SuccessPercent is 0 or 100 per 5-minute period.
  api_canary_schedule_minutes = 5
  api_canary_source           = "${path.module}/../canary/api_health.js"
}

# The zip's name carries the source's hash: aws_synthetics_canary has no
# source_code_hash, so a new path is what makes Terraform update the code.
data "archive_file" "api_canary" {
  count       = var.enable_api_canary ? 1 : 0
  type        = "zip"
  source_file = local.api_canary_source
  output_path = "${path.module}/../canary/api_health-${substr(filesha256(local.api_canary_source), 0, 12)}.zip"
}

resource "aws_ssm_parameter" "api_canary_origin_verify" {
  #checkov:skip=CKV_AWS_337:The AWS-managed aws/ssm key is enough for a value that is already in this stack's state (SEC-01); a CMK adds $1/month per region for no change in who can read it
  count       = var.enable_api_canary ? 1 : 0
  name        = "/${var.app_name}/${var.environment}/backend/${var.aws_region}/canary/origin_verify"
  description = "X-Origin-Verify value the API health canary sends to this region's ALB (canary.tf). Mirrors origin_verify_secret."
  type        = "SecureString"
  value       = var.origin_verify_secret

  tags = {
    Name = "${var.app_name}-api-canary-origin-verify-${var.environment}"
  }
}

# -- IAM ----------------------------------------------------------------------

resource "aws_iam_role" "api_canary" {
  count = var.enable_api_canary ? 1 : 0
  name  = "${var.app_name}-${var.environment}-${var.aws_region}-api-canary-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })

  tags = {
    Name = "${var.app_name}-${var.environment}-${var.aws_region}-api-canary-role"
  }
}

# The network interfaces a function in a VPC needs (ec2:CreateNetworkInterface and the
# rest, which take no resource ARN), and its own logs.
resource "aws_iam_role_policy_attachment" "api_canary_vpc" {
  count      = var.enable_api_canary ? 1 : 0
  role       = aws_iam_role.api_canary[0].name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "api_canary" {
  count = var.enable_api_canary ? 1 : 0
  name  = "api-canary"
  role  = aws_iam_role.api_canary[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "Artifacts"
        Effect   = "Allow"
        Action   = "s3:PutObject"
        Resource = "arn:aws:s3:::${var.regional_logging_bucket_name}/canary/*"
      },
      {
        Sid      = "ArtifactsBucket"
        Effect   = "Allow"
        Action   = "s3:GetBucketLocation"
        Resource = "arn:aws:s3:::${var.regional_logging_bucket_name}"
      },
      {
        # Synthetics checks the artifact bucket exists by listing buckets; the action
        # takes no resource.
        Sid      = "ListBuckets"
        Effect   = "Allow"
        Action   = "s3:ListAllMyBuckets"
        Resource = "*"
      },
      {
        Sid       = "Metrics"
        Effect    = "Allow"
        Action    = "cloudwatch:PutMetricData"
        Resource  = "*"
        Condition = { StringEquals = { "cloudwatch:namespace" = "CloudWatchSynthetics" } }
      },
      {
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogGroup", "logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "arn:aws:logs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:log-group:/aws/lambda/cwsyn-${local.api_canary_name}-*"
      },
      {
        # Decrypting with the AWS-managed aws/ssm key needs no grant here: its key
        # policy allows this account's principals through SSM.
        Sid      = "OriginVerify"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = aws_ssm_parameter.api_canary_origin_verify[0].arn
      },
    ]
  })
}

# -- Network --------------------------------------------------------------------

#trivy:ignore:AVD-AWS-0104
resource "aws_security_group" "api_canary" {
  #checkov:skip=CKV_AWS_382:HTTPS out to anywhere: the ALB's public address (through NAT), and SSM, S3 and CloudWatch, whose addresses aren't fixed
  #checkov:skip=CKV2_AWS_5:Attached to the canary's vpc_config below; tests/stack.tftest.hcl asserts it
  count       = var.enable_api_canary ? 1 : 0
  name        = "${var.app_name}-api-canary-sg-${var.environment}"
  description = "API health canary: HTTPS out only, no inbound"
  vpc_id      = module.network.vpc_id

  egress {
    description = "HTTPS to the ALB (through NAT) and to AWS APIs"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }

  tags = {
    Name = "${var.app_name}-api-canary-sg-${var.environment}"
  }

  # On destroy the canary's function goes first, but AWS releases its network interfaces
  # only up to ~20+ minutes later; the provider waits for them before deleting this group,
  # for as long as this (the default is 15 minutes). The private subnets wait the same
  # (modules/network). The backend job's 60-minute limit leaves room for it.
  timeouts {
    delete = "40m"
  }
}

# The canary's calls reach the ALB from the NAT gateways' IPs (see the top of this file).
# Keyed by the gateway's index, which is known at plan time; the IPs aren't.
resource "aws_vpc_security_group_ingress_rule" "alb_from_nat" {
  for_each = var.enable_api_canary ? { for i in range(var.nat_gateway_count) : "nat-${i}" => i } : {}

  description       = "HTTPS from this VPC's NAT gateway ${each.value} (API health canary)"
  security_group_id = module.alb.security_group_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "${module.network.nat_public_ips[each.value]}/32"

  tags = {
    Name = "${var.app_name}-alb-from-${each.key}-${var.environment}"
  }
}

# -- Canary -----------------------------------------------------------------------

resource "aws_synthetics_canary" "api_health" {
  count                = var.enable_api_canary ? 1 : 0
  name                 = local.api_canary_name
  artifact_s3_location = "s3://${var.regional_logging_bucket_name}/canary/"
  execution_role_arn   = aws_iam_role.api_canary[0].arn
  handler              = "api_health.handler"
  runtime_version      = local.api_canary_runtime
  zip_file             = data.archive_file.api_canary[0].output_path
  start_canary         = true
  # Remove the canary's function with it, so a destroy leaves nothing behind.
  delete_lambda = true

  success_retention_period = 7
  failure_retention_period = 30

  schedule {
    expression = "rate(${local.api_canary_schedule_minutes} minutes)"
  }

  run_config {
    timeout_in_seconds = 60
    memory_in_mb       = 1024
    active_tracing     = false
    environment_variables = {
      ALB_HOST                = local.alb_internal_fqdn
      HEALTH_PATH             = "/api/health"
      ORIGIN_VERIFY_PARAMETER = aws_ssm_parameter.api_canary_origin_verify[0].name
    }
  }

  vpc_config {
    subnet_ids         = module.network.private_subnet_ids
    security_group_ids = [aws_security_group.api_canary[0].id]
  }

  artifact_config {
    s3_encryption {
      encryption_mode = "SSE_S3"
    }
  }

  tags = {
    Name = "${var.app_name}-api-health-canary-${var.environment}"
  }

  depends_on = [aws_iam_role_policy.api_canary, aws_iam_role_policy_attachment.api_canary_vpc]
}

# Two failed runs in a row (10 minutes). Missing data counts as failing: a canary that
# stopped running checks nothing.
resource "aws_cloudwatch_metric_alarm" "api_canary" {
  count               = var.enable_api_canary ? 1 : 0
  alarm_name          = "${var.app_name}-api-canary-${var.environment}"
  alarm_description   = "The API health canary failed twice in a row: ${local.alb_internal_fqdn}/api/health didn't answer 200 from inside ${var.aws_region}. Its runs (Synthetics console, ${local.api_canary_name}) give the status; a 403 means the origin-verify header (a rotation not applied here); otherwise check the shared service's healthy-hosts and no-tasks alarms."
  namespace           = "CloudWatchSynthetics"
  metric_name         = "SuccessPercent"
  statistic           = "Average"
  period              = local.api_canary_schedule_minutes * 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 100
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"

  dimensions = {
    CanaryName = aws_synthetics_canary.api_health[0].name
  }

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions

  tags = {
    Name = "${var.app_name}-api-canary-${var.environment}"
  }
}
