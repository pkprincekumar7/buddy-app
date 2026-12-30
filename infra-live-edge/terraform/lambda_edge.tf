# ---------------------------------------------------------------------------
# Lambda@Edge — the two functions on the distribution (docs/cognito-auth-plan.md 5.1,
# 5.2, 6.4). Lambda@Edge must be created in us-east-1, where this stack runs.
#
# jwt_validator (origin-request on /api/*): checks the Amazon Cognito access token
# against every pool of the environment (identity.tf), refuses cross-site writes, and
# routes the request to the ALB of the region that serves the token's location (its
# issuer). No default region: a location whose region has no backend in
# regional_alb_fqdns is a 503. ../functions/jwt-validator-lambda.js.tpl.
#
# token_handler (origin-request on /auth/*): the web app's sign-in, callback, refresh
# and sign-out, keeping its tokens in HttpOnly cookies. Its role may read the web
# clients' secrets in Secrets Manager (us-east-1). ../functions/token-handler-lambda.js.tpl.
#
# Lambda@Edge has no environment variables: the pools, the routing map and the app's
# origin are rendered in with templatefile(), so a change to any of them is a new
# version on the next apply. Neither secret is rendered in (anything here is readable
# with lambda:GetFunction): the validator copies X-Origin-Verify from the alb-backend
# origin's custom_header (cloudfront.tf) at request time, and the token handler reads
# the client secrets at run time.
# ---------------------------------------------------------------------------

locals {
  app_origin = "https://${local.fqdn}"
}

data "archive_file" "jwt_validator_lambda" {
  type        = "zip"
  output_path = "${path.module}/jwt-validator-lambda.zip"

  source {
    content = templatefile(
      "${path.module}/../functions/jwt-validator-lambda.js.tpl",
      {
        pools              = local.identity_jwt_pools
        regional_alb_fqdns = local.regional_alb_fqdns
        location_to_region = local.location_to_region
        app_origin         = local.app_origin
      }
    )
    filename = "index.js"
  }
}

resource "aws_iam_role" "jwt_validator_lambda" {
  name = "${var.app_name}-${var.environment}-jwt-validator-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = [
          "lambda.amazonaws.com",
          "edgelambda.amazonaws.com",
        ]
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "jwt_validator_lambda_basic" {
  role       = aws_iam_role.jwt_validator_lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# ---------------------------------------------------------------------------
# On destroy, AWS replicates Lambda@Edge to all CloudFront edge locations and
# refuses deletion until every replica is removed (both functions). This sleep fires after the
# CloudFront distribution is destroyed, giving AWS time to clean up replicas
# before Terraform attempts to delete the function.
# The wait only applies during destroy — it is a no-op on apply.
# ---------------------------------------------------------------------------
resource "time_sleep" "wait_for_lambda_edge_replica_cleanup" {
  depends_on       = [aws_lambda_function.jwt_validator, aws_lambda_function.token_handler]
  destroy_duration = "600s"
}

resource "aws_lambda_function" "jwt_validator" {
  #checkov:skip=CKV_AWS_117:Lambda@Edge runs at CloudFront edge locations and can't be attached to a VPC
  #checkov:skip=CKV_AWS_116:A viewer-request function answers the request in hand; there's no async invocation to send to a DLQ
  #checkov:skip=CKV_AWS_50:Lambda@Edge doesn't support X-Ray active tracing; its logs go to CloudWatch in each edge region
  #checkov:skip=CKV_AWS_272:The package is built from this repo's source in the same apply (archive_file); code signing adds a signing profile for no change in who can publish
  #checkov:skip=CKV_AWS_115:A concurrency cap would reject viewer requests (logins included) under load instead of protecting anything
  filename         = data.archive_file.jwt_validator_lambda.output_path
  function_name    = "${var.app_name}-${var.environment}-jwt-validator"
  role             = aws_iam_role.jwt_validator_lambda.arn
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  publish          = true
  source_code_hash = data.archive_file.jwt_validator_lambda.output_base64sha256
  memory_size      = 128
  timeout          = 5
}

# -- token_handler -------------------------------------------------------------

data "archive_file" "token_handler_lambda" {
  type        = "zip"
  output_path = "${path.module}/token-handler-lambda.zip"

  source {
    content = templatefile(
      "${path.module}/../functions/token-handler-lambda.js.tpl",
      {
        pools      = local.identity_web_pools
        app_origin = local.app_origin
      }
    )
    filename = "index.js"
  }
}

resource "aws_iam_role" "token_handler_lambda" {
  name = "${var.app_name}-${var.environment}-token-handler-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Principal = {
        Service = [
          "lambda.amazonaws.com",
          "edgelambda.amazonaws.com",
        ]
      }
      Action = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "token_handler_lambda_basic" {
  role       = aws_iam_role.token_handler_lambda.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"
}

# Only the web clients' secrets, which infra-live-identity writes in us-east-1
# (ssm_write.tf); the trailing -* is the random suffix Secrets Manager adds to an ARN.
resource "aws_iam_role_policy" "token_handler_secrets" {
  name = "read-web-client-secrets"
  role = aws_iam_role.token_handler_lambda.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "ReadWebClientSecrets"
      Effect = "Allow"
      Action = "secretsmanager:GetSecretValue"
      # Secrets Manager adds six random characters to a secret's ARN: exactly six, so a
      # secret whose name only starts with this one's (…-secret-old) isn't readable too.
      Resource = [for l in sort(keys(local.identity_web_pools)) : "arn:aws:secretsmanager:us-east-1:${data.aws_caller_identity.current.account_id}:secret:${local.identity_web_pools[l].secret_name}-??????"]
    }]
  })
}

resource "aws_lambda_function" "token_handler" {
  #checkov:skip=CKV_AWS_117:Lambda@Edge runs at CloudFront edge locations and can't be attached to a VPC
  #checkov:skip=CKV_AWS_116:An origin-request function answers the request in hand; there's no async invocation to send to a DLQ
  #checkov:skip=CKV_AWS_50:Lambda@Edge doesn't support X-Ray active tracing; its logs go to CloudWatch in each edge region
  #checkov:skip=CKV_AWS_272:The package is built from this repo's source in the same apply (archive_file); code signing adds a signing profile for no change in who can publish
  #checkov:skip=CKV_AWS_115:A concurrency cap would refuse sign-ins and refreshes under load instead of protecting anything
  filename         = data.archive_file.token_handler_lambda.output_path
  function_name    = "${var.app_name}-${var.environment}-token-handler"
  role             = aws_iam_role.token_handler_lambda.arn
  handler          = "index.handler"
  runtime          = "nodejs22.x"
  publish          = true
  source_code_hash = data.archive_file.token_handler_lambda.output_base64sha256
  memory_size      = 256
  # A cold start reads a secret from us-east-1 and then calls the pool: more than the
  # validator's 5 s may be needed from a far edge (origin-request allows 30).
  timeout = 10
}
