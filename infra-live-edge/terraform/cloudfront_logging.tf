# ---------------------------------------------------------------------------
# CloudFront standard logging (v2) — enable_cloudfront_logging (prod;
# production-readiness review, OBS-01 fix 2)
#
# Every viewer request, delivered by CloudWatch Logs as JSON to the global logging
# bucket under cloudfront-logs/, kept var.cloudfront_log_retention_days (the lifecycle
# rule in waf_logging.tf). The bucket policy statement that lets the delivery service
# write there is in waf_logging.tf too, since Terraform owns that whole policy.
#
# Cookies aren't logged: cs(Cookie) is filled only when the distribution's cookie
# logging is on, and it's off. The session cookies never reach the logs.
#
# Cost: delivery to S3 has no charge of its own; S3 storage for the objects (about
# 0.5 GB per million requests before the lifecycle deletes them).
# ---------------------------------------------------------------------------

locals {
  cloudfront_logs_prefix = "cloudfront-logs"
}

resource "aws_cloudwatch_log_delivery_source" "cloudfront" {
  count        = var.enable_cloudfront_logging ? 1 : 0
  provider     = aws.us_east_1
  name         = "${var.app_name}-cloudfront-${var.environment}"
  log_type     = "ACCESS_LOGS"
  resource_arn = aws_cloudfront_distribution.frontend.arn
}

resource "aws_cloudwatch_log_delivery_destination" "cloudfront_s3" {
  count         = var.enable_cloudfront_logging ? 1 : 0
  provider      = aws.us_east_1
  name          = "${var.app_name}-cloudfront-s3-${var.environment}"
  output_format = "json"

  delivery_destination_configuration {
    destination_resource_arn = "arn:aws:s3:::${var.global_logging_bucket_name}/${local.cloudfront_logs_prefix}"
  }
}

resource "aws_cloudwatch_log_delivery" "cloudfront" {
  count                    = var.enable_cloudfront_logging ? 1 : 0
  provider                 = aws.us_east_1
  delivery_source_name     = aws_cloudwatch_log_delivery_source.cloudfront[0].name
  delivery_destination_arn = aws_cloudwatch_log_delivery_destination.cloudfront_s3[0].arn

  # The policy must allow the delivery service before the first object is written.
  depends_on = [aws_s3_bucket_policy.global_logging]
}
