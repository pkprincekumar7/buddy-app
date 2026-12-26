# ---------------------------------------------------------------------------
# Edge alarms (production-readiness review, OBS-01) — enable_alarms (stg, prod)
# (the log-retention sweeper's failure alarm is in log_retention.tf)
#
# CloudFront publishes its metrics in us-east-1 only, so the alarms and the topic
# they notify are there too (the backend's alarm topic is in each backend region).
# The topic emails OPS_EMAIL, as the backend's does; confirm the subscription
# email SNS sends after the first apply.
#
# 5xxErrorRate is a default CloudFront metric (no extra charge). It counts every
# 5xx viewers get, whatever the cause: an origin failing, a Lambda@Edge error, or
# CloudFront itself. So it also covers the Lambda@Edge JWT check and routing.
# ---------------------------------------------------------------------------

locals {
  # Percent of requests, for 3 of 5 minutes.
  cloudfront_5xx_percent = 5
}

# Encrypted with its own customer-managed KMS key in us-east-1
# (../../modules/alerts-topic, production-readiness review, L11).
module "edge_alerts" {
  source = "../../modules/alerts-topic"
  count  = var.enable_alarms ? 1 : 0

  providers = {
    aws = aws.us_east_1
  }

  name = "${var.app_name}-edge-alerts-${var.environment}"
}

resource "aws_sns_topic_subscription" "edge_ops_email" {
  count     = var.enable_alarms ? 1 : 0
  provider  = aws.us_east_1
  topic_arn = module.edge_alerts[0].topic_arn
  protocol  = "email"
  endpoint  = var.ops_email
}

resource "aws_cloudwatch_metric_alarm" "cloudfront_5xx" {
  count               = var.enable_alarms ? 1 : 0
  provider            = aws.us_east_1
  alarm_name          = "${var.app_name}-cloudfront-5xx-${var.environment}"
  alarm_description   = "Over ${local.cloudfront_5xx_percent}% of requests through CloudFront ended in a 5xx — check the backend alarms (ALB 5xx, healthy hosts), the Lambda@Edge logs and the origin."
  namespace           = "AWS/CloudFront"
  metric_name         = "5xxErrorRate"
  statistic           = "Average"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 3
  threshold           = local.cloudfront_5xx_percent
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"

  dimensions = {
    DistributionId = aws_cloudfront_distribution.frontend.id
    Region         = "Global"
  }

  alarm_actions = [module.edge_alerts[0].topic_arn]
  ok_actions    = [module.edge_alerts[0].topic_arn]

  tags = {
    Name = "${var.app_name}-cloudfront-5xx-${var.environment}"
  }
}

# ---------------------------------------------------------------------------
# Push to the AWS Console Mobile App (OBS-01) — enable_alarms and alarm_push_device_arns
#
# AWS User Notifications (no charge) sends every CloudWatch alarm that goes into ALARM,
# in us-east-1 (these edge alarms) and each backend region (the backend's alarms), to
# the devices listed. Email stays the record; this is so a phone shows it at once.
#
# The hub is account-wide, and one account is one environment. Setting it up:
# 1. In the Console Mobile App, sign in to the environment's account and turn on push
#    notifications; the device then appears in User Notifications (Console → User
#    Notifications → Notification channels / Mobile devices) with its ARN.
# 2. Put the ARN in the environment's ALARM_PUSH_DEVICE_ARNS variable, as a JSON list,
#    and apply edge. If a notification hub was made by hand in us-east-1 already, the
#    apply fails creating it: delete that one first, or import it.
# ---------------------------------------------------------------------------

locals {
  alarm_push = var.enable_alarms && length(var.alarm_push_device_arns) > 0
}

resource "aws_notifications_notification_hub" "main" {
  count                   = local.alarm_push ? 1 : 0
  provider                = aws.us_east_1
  notification_hub_region = "us-east-1"
}

resource "aws_notifications_notification_configuration" "alarms" {
  count                = local.alarm_push ? 1 : 0
  provider             = aws.us_east_1
  name                 = "${var.app_name}-alarms-${var.environment}"
  description          = "Every ${var.app_name} ${var.environment} CloudWatch alarm going into ALARM (infra-live-edge alarms.tf)."
  aggregation_duration = "NONE"

  depends_on = [aws_notifications_notification_hub.main]
}

resource "aws_notifications_event_rule" "alarms" {
  count                          = local.alarm_push ? 1 : 0
  provider                       = aws.us_east_1
  notification_configuration_arn = aws_notifications_notification_configuration.alarms[0].arn
  source                         = "aws.cloudwatch"
  event_type                     = "CloudWatch Alarm State Change"
  regions                        = distinct(concat(["us-east-1"], var.backend_regions))
  # Only into ALARM: the OK that follows is in the email.
  event_pattern = jsonencode({ detail = { state = { value = ["ALARM"] } } })
}

resource "aws_notifications_channel_association" "alarms" {
  for_each                       = local.alarm_push ? toset(var.alarm_push_device_arns) : toset([])
  provider                       = aws.us_east_1
  arn                            = each.value
  notification_configuration_arn = aws_notifications_notification_configuration.alarms[0].arn
}
