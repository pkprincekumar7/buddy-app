# The AWS mock for the identity stack's tests: the ARNs and IDs the provider's validation and
# the stack's expressions need.

mock_data "aws_caller_identity" {
  defaults = { account_id = "111111111111" }
}
mock_resource "aws_cognito_user_pool" {
  defaults = {
    id       = "ap-south-1_Example"
    arn      = "arn:aws:cognito-idp:ap-south-1:111111111111:userpool/ap-south-1_Example"
    endpoint = "cognito-idp.ap-south-1.amazonaws.com/ap-south-1_Example"
  }
}
mock_resource "aws_cognito_user_pool_domain" {
  defaults = { cloudfront_distribution = "d111111abcdef8.cloudfront.net", cloudfront_distribution_zone_id = "Z2FDTNDATAQYW2" }
}
mock_resource "aws_lambda_function" {
  defaults = { arn = "arn:aws:lambda:ap-south-1:111111111111:function:trigger" }
}
mock_resource "aws_iam_role" {
  defaults = { arn = "arn:aws:iam::111111111111:role/trigger" }
}
mock_resource "aws_cloudwatch_log_group" {
  defaults = { arn = "arn:aws:logs:ap-south-1:111111111111:log-group:/superpower/test/identity/trigger" }
}
mock_resource "aws_sesv2_email_identity" {
  defaults = {
    arn                     = "arn:aws:ses:ap-south-1:111111111111:identity/learning-dev.com"
    dkim_signing_attributes = { tokens = ["aaaa", "bbbb", "cccc"], status = "SUCCESS" }
  }
}
mock_resource "aws_s3_bucket" {
  defaults = { arn = "arn:aws:s3:::superpower-test-deletion-ledger" }
}
mock_resource "aws_secretsmanager_secret" {
  defaults = { arn = "arn:aws:secretsmanager:us-east-1:111111111111:secret:web-client-secret-AbCdEf" }
}
mock_data "aws_iam_role" {
  defaults = { arn = "arn:aws:iam::111111111111:role/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig" }
}
# The trigger alarms' topic (alarms.tf, ../../modules/alerts-topic).
mock_resource "aws_kms_key" {
  defaults = { arn = "arn:aws:kms:ap-south-1:111111111111:key/00000000-0000-0000-0000-000000000000", key_id = "00000000-0000-0000-0000-000000000000" }
}
mock_resource "aws_sns_topic" {
  defaults = { arn = "arn:aws:sns:ap-south-1:111111111111:superpower-stg-identity-alerts" }
}
