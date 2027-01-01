# The region's two Cognito triggers, shared by every pool here (docs/cognito-auth-plan.md
# 4.11, 5.3). The code is modules/cognito/functions/, so every environment runs the same.
#
# - Pre sign-up (pre_signup.py) links a first Google sign-in to the invited account; its role
#   may call only ListUsers and AdminLinkProviderForUser, on this region's pools.
# - Pre token generation (pre_token.py, v2 event) copies custom:uid into the access token's
#   uid claim; its role only writes its logs. It runs on every token, so it stays tiny and its
#   errors and throttles matter (section 10).

locals {
  functions_dir = "${path.module}/../../modules/cognito/functions"
  triggers = {
    pre_signup = { file = "pre_signup.py", name = "${local.prefix}-cognito-pre-signup" }
    pre_token  = { file = "pre_token.py", name = "${local.prefix}-cognito-pre-token" }
  }
}

data "archive_file" "trigger" {
  for_each = local.triggers

  type        = "zip"
  source_file = "${local.functions_dir}/${each.value.file}"
  output_path = "${path.module}/${each.key}.zip"
}

resource "aws_cloudwatch_log_group" "trigger" {
  for_each = local.triggers
  #checkov:skip=CKV_AWS_158:AWS-managed encryption; the lines hold the pool, trigger source and outcome only, never an email or token
  name              = "/${var.app_name}/${var.environment}/identity/${each.key}"
  retention_in_days = var.log_retention_days
}

resource "aws_iam_role" "trigger" {
  for_each = local.triggers

  name = "${each.value.name}-${var.aws_region}"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
    }]
  })
}

resource "aws_iam_role_policy" "trigger_logs" {
  for_each = local.triggers

  name = "logs"
  role = aws_iam_role.trigger[each.key].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "Logs"
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.trigger[each.key].arn}:*"
    }]
  })
}

# Pre sign-up's two actions, on this region's pools only (4.11).
resource "aws_iam_role_policy" "pre_signup_cognito" {
  name = "link-google"
  role = aws_iam_role.trigger["pre_signup"].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid      = "FindAndLink"
      Effect   = "Allow"
      Action   = ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"]
      Resource = [for l in sort(tolist(local.locations)) : module.pool[l].user_pool_arn]
    }]
  })
}

resource "aws_lambda_function" "pre_signup" {
  #checkov:skip=CKV_AWS_116:A synchronous Cognito trigger: Cognito waits for the answer, so a DLQ has nothing to hold
  #checkov:skip=CKV_AWS_117:Calls only the Cognito API; no VPC resources to reach
  #checkov:skip=CKV_AWS_50:X-Ray adds nothing to a one-call function; its logs record each outcome
  #checkov:skip=CKV_AWS_272:Code signing isn't used for this repository's Lambda functions
  #checkov:skip=CKV_AWS_115:Concurrency follows Cognito's sign-up rate; a reserved limit would refuse sign-ins
  #checkov:skip=CKV_AWS_173:No environment variables
  function_name    = local.triggers.pre_signup.name
  role             = aws_iam_role.trigger["pre_signup"].arn
  runtime          = "python3.13"
  handler          = "pre_signup.lambda_handler"
  filename         = data.archive_file.trigger["pre_signup"].output_path
  source_code_hash = data.archive_file.trigger["pre_signup"].output_base64sha256
  # Cognito waits at most 5 s for a trigger.
  timeout     = 5
  memory_size = 256

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.trigger["pre_signup"].name
  }
}

resource "aws_lambda_function" "pre_token" {
  #checkov:skip=CKV_AWS_116:A synchronous Cognito trigger: Cognito waits for the answer, so a DLQ has nothing to hold
  #checkov:skip=CKV_AWS_117:Makes no network calls at all; the event carries custom:uid
  #checkov:skip=CKV_AWS_50:X-Ray adds nothing to a function that only copies an attribute
  #checkov:skip=CKV_AWS_272:Code signing isn't used for this repository's Lambda functions
  #checkov:skip=CKV_AWS_115:Runs on every token Cognito issues; a reserved limit would throttle every sign-in and refresh
  #checkov:skip=CKV_AWS_173:No environment variables
  function_name    = local.triggers.pre_token.name
  role             = aws_iam_role.trigger["pre_token"].arn
  runtime          = "python3.13"
  handler          = "pre_token.lambda_handler"
  filename         = data.archive_file.trigger["pre_token"].output_path
  source_code_hash = data.archive_file.trigger["pre_token"].output_base64sha256
  timeout          = 5
  memory_size      = 128

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.trigger["pre_token"].name
  }
}

# Each pool may invoke the two functions, and nothing else may.
resource "aws_lambda_permission" "pre_signup" {
  for_each = local.locations

  statement_id   = "cognito-${each.key}"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.pre_signup.function_name
  principal      = "cognito-idp.amazonaws.com"
  source_arn     = module.pool[each.key].user_pool_arn
  source_account = local.account_id
}

resource "aws_lambda_permission" "pre_token" {
  for_each = local.locations

  statement_id   = "cognito-${each.key}"
  action         = "lambda:InvokeFunction"
  function_name  = aws_lambda_function.pre_token.function_name
  principal      = "cognito-idp.amazonaws.com"
  source_arn     = module.pool[each.key].user_pool_arn
  source_account = local.account_id
}
