# ---------------------------------------------------------------------------
# alerts-topic — one SNS topic for operational alarms, encrypted with its own
# customer-managed KMS key (production-readiness review, L11).
#
# The AWS-managed alias/aws/sns key can't be used here: its policy can't be
# changed, and CloudWatch alarms need kms:GenerateDataKey* and kms:Decrypt on
# the key to publish to an encrypted topic. So each topic gets a key whose
# policy lets cloudwatch.amazonaws.com use it. Any other publisher (such as a
# Lambda's on_failure destination) is allowed through IAM: the account-root
# statement hands the key's use to IAM policies, as AWS's default key policy
# does. About $1 a month per key.
#
# Used by the backend (one per environment and region), the edge (us-east-1,
# where CloudFront's metrics are) and the scheduler. Each caller keeps its own
# email subscription and alarms.
# ---------------------------------------------------------------------------

data "aws_caller_identity" "current" {}

resource "aws_kms_key" "this" {
  description             = "${var.name}: SNS alert topic encryption"
  enable_key_rotation     = true
  deletion_window_in_days = 7

  # In a key policy, Resource "*" is this key only.
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AccountAdministers"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        # CloudWatch alarms encrypt the message when they publish to the topic. Only
        # on behalf of this account's alarms: CloudWatch can't use the key for an
        # alarm in another account (confused deputy).
        Sid       = "CloudWatchAlarmsPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = ["kms:GenerateDataKey*", "kms:Decrypt"]
        Resource  = "*"
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        }
      }
    ]
  })

  tags = {
    Name = var.name
  }
}

resource "aws_kms_alias" "this" {
  name          = "alias/${var.name}"
  target_key_id = aws_kms_key.this.key_id
}

resource "aws_sns_topic" "this" {
  name              = var.name
  kms_master_key_id = aws_kms_key.this.arn

  tags = {
    Name = var.name
  }
}
