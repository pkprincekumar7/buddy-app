output "user_pool_id" {
  description = "The pool's ID."
  value       = aws_cognito_user_pool.this.id
}

output "user_pool_arn" {
  description = "The pool's ARN (for the triggers' permissions and the users task role)."
  value       = aws_cognito_user_pool.this.arn
}

output "issuer" {
  description = "The tokens' iss claim, https://cognito-idp.<region>.amazonaws.com/<pool id>: how the edge and the services find a token's location (section 5)."
  value       = "https://${aws_cognito_user_pool.this.endpoint}"
}

output "domain" {
  description = "The managed login custom domain."
  value       = aws_cognito_user_pool_domain.this.domain
}

output "client_ids" {
  description = "The app clients' IDs, by name (web, mobile, local)."
  value       = { for k, c in aws_cognito_user_pool_client.this : k => c.id }
}

output "client_secrets" {
  description = "The confidential clients' secrets, by name (web only), for Secrets Manager."
  value       = { for k, c in aws_cognito_user_pool_client.this : k => c.client_secret if var.app_clients[k].generate_secret }
  sensitive   = true
}

output "mfa_configuration" {
  description = "OFF, OPTIONAL or ON: whether the pool's users may, or must, use MFA."
  value       = aws_cognito_user_pool.this.mfa_configuration
}

output "first_auth_factors" {
  description = "How the pool's users may sign in first (PASSWORD, WEB_AUTHN, EMAIL_OTP)."
  value       = aws_cognito_user_pool.this.sign_in_policy[0].allowed_first_auth_factors
}

output "activity_log_delivery" {
  description = "The pool's user activity log delivery: one entry (userAuthEvents) when it has one, none otherwise."
  value       = keys(aws_cognito_log_delivery_configuration.activity)
}
