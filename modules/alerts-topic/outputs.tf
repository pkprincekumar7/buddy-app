output "topic_arn" {
  description = "ARN of the alert topic: alarm_actions, ok_actions, a subscription or a Lambda destination."
  value       = aws_sns_topic.this.arn
}

output "topic_name" {
  description = "Name of the alert topic."
  value       = aws_sns_topic.this.name
}

output "key_arn" {
  description = "ARN of the topic's KMS key. A publisher other than CloudWatch alarms needs kms:GenerateDataKey* and kms:Decrypt on it in its IAM policy."
  value       = aws_kms_key.this.arn
}
