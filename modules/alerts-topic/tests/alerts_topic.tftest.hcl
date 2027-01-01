# terraform test — mock AWS provider: no credentials, nothing is created.
# Run from modules/alerts-topic: terraform init && terraform test

mock_provider "aws" {
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:ap-south-1:111111111111:key/00000000-0000-0000-0000-000000000000", key_id = "00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-south-1:111111111111:superpower-alerts-prod" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
}

variables {
  name = "superpower-alerts-prod"
}

run "topic_encrypted_with_its_own_key" {
  command = apply

  assert {
    condition     = aws_sns_topic.this.name == "superpower-alerts-prod" && aws_sns_topic.this.tags.Name == "superpower-alerts-prod" && output.topic_name == "superpower-alerts-prod"
    error_message = "The topic and its Name tag are named var.name."
  }
  assert {
    condition     = aws_sns_topic.this.kms_master_key_id == aws_kms_key.this.arn && output.key_arn == aws_kms_key.this.arn && output.topic_arn == aws_sns_topic.this.arn
    error_message = "The topic is encrypted with the module's own customer-managed key (L11), not alias/aws/sns."
  }
  assert {
    condition     = aws_kms_key.this.enable_key_rotation && aws_kms_key.this.deletion_window_in_days == 7 && aws_kms_key.this.tags.Name == "superpower-alerts-prod"
    error_message = "The key rotates yearly, can be deleted 7 days after a destroy, and is named after the topic."
  }
  assert {
    condition     = aws_kms_alias.this.name == "alias/superpower-alerts-prod" && aws_kms_alias.this.target_key_id == aws_kms_key.this.key_id
    error_message = "The key's alias is alias/<name>."
  }
  assert {
    condition = jsondecode(aws_kms_key.this.policy).Statement == [
      {
        Sid       = "AccountAdministers"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::111111111111:root" }
        Action    = "kms:*"
        Resource  = "*"
      },
      {
        Sid       = "CloudWatchAlarmsPublish"
        Effect    = "Allow"
        Principal = { Service = "cloudwatch.amazonaws.com" }
        Action    = ["kms:GenerateDataKey*", "kms:Decrypt"]
        Resource  = "*"
        Condition = { StringEquals = { "aws:SourceAccount" = "111111111111" } }
      },
    ]
    error_message = "The key policy hands the key to IAM (account root) and lets this account's CloudWatch alarms publish with it, nothing else."
  }
}

run "rejects_a_name_a_topic_cant_have" {
  command = plan

  variables {
    name = "superpower alerts"
  }

  expect_failures = [var.name]
}
