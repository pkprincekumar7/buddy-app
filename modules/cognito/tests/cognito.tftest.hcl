# terraform test — mock AWS provider: no credentials, nothing is created.
# Run from modules/cognito: terraform init && terraform test
#
# Plans only: the pool has prevent_destroy, which the test's clean-up would trip.

mock_provider "aws" {
  mock_resource "aws_cognito_user_pool" {
    defaults = {
      id       = "ap-south-1_Example"
      arn      = "arn:aws:cognito-idp:ap-south-1:111111111111:userpool/ap-south-1_Example"
      endpoint = "cognito-idp.ap-south-1.amazonaws.com/ap-south-1_Example"
    }
  }
  mock_resource "aws_cognito_user_pool_domain" {
    defaults = {
      cloudfront_distribution         = "d111111abcdef8.cloudfront.net"
      cloudfront_distribution_zone_id = "Z2FDTNDATAQYW2"
    }
  }
}

variables {
  name_prefix           = "superpower-dev"
  location              = "in"
  user_pool_tier        = "ESSENTIALS"
  domain                = "dev-auth-in.learning-dev.com"
  certificate_arn       = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  hosted_zone_id        = "Z0000000000000"
  ses_source_arn        = "arn:aws:ses:ap-south-1:111111111111:identity/learning-dev.com"
  from_email_address    = "Superpower <no-reply@learning-dev.com>"
  ses_configuration_set = "superpower-dev"
  pre_signup_lambda_arn = "arn:aws:lambda:ap-south-1:111111111111:function:superpower-dev-cognito-pre-signup"
  pre_token_lambda_arn  = "arn:aws:lambda:ap-south-1:111111111111:function:superpower-dev-cognito-pre-token"
  invite_sign_in_url    = "https://superpower-dev.learning-dev.com/"
  app_clients = {
    web    = { generate_secret = true, callback_urls = ["https://superpower-dev.learning-dev.com/auth/callback"], logout_urls = ["https://superpower-dev.learning-dev.com/"] }
    mobile = { generate_secret = false, callback_urls = ["com.superpowerapp://auth/callback"], logout_urls = ["com.superpowerapp://auth/signout"] }
  }
}

# Invite-only, the uid attribute, the password policy and both triggers, in every pool.
run "pool_is_invite_only_with_the_uid_and_both_triggers" {
  command = plan

  assert {
    condition     = aws_cognito_user_pool.this.name == "superpower-dev-in" && aws_cognito_user_pool.this.user_pool_tier == "ESSENTIALS" && aws_cognito_user_pool.this.deletion_protection == "ACTIVE"
    error_message = "One pool per location, <name_prefix>-<location>, with deletion protection on (6.2)."
  }
  assert {
    condition     = aws_cognito_user_pool.this.admin_create_user_config[0].allow_admin_create_user_only
    error_message = "Every pool is invite-only (4.2, decision 6)."
  }
  assert {
    condition     = strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].email_message, "{####}") && strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].email_message, "{username}") && strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].email_message, var.invite_sign_in_url)
    error_message = "The invitation carries the email, the temporary password and the sign-in link."
  }
  assert {
    condition     = length(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].sms_message) >= 6 && strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].sms_message, "{username}") && strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].sms_message, "{####}")
    error_message = "The SMS invitation text is set, with {username} and {####}: it's never sent, but CreateUserPool refuses an empty one."
  }
  assert {
    condition     = [for m in aws_cognito_user_pool.this.account_recovery_setting[0].recovery_mechanism : m.name if m.priority == 1] == ["verified_email"] && length(aws_cognito_user_pool.this.account_recovery_setting[0].recovery_mechanism) == 2 && contains([for m in aws_cognito_user_pool.this.account_recovery_setting[0].recovery_mechanism : m.name], "verified_phone_number")
    error_message = "Password reset goes to the verified email first, with verified_phone_number second: Cognito refuses email MFA while email is the only recovery mechanism."
  }
  assert {
    condition     = one([for s in aws_cognito_user_pool.this.schema : s if s.name == "uid"]).attribute_data_type == "String" && one([for s in aws_cognito_user_pool.this.schema : s if s.name == "uid"]).mutable == false && one(one([for s in aws_cognito_user_pool.this.schema : s if s.name == "uid"]).string_attribute_constraints).min_length == "36"
    error_message = "custom:uid is an immutable 36-character string (5.3)."
  }

  assert {
    condition     = one([for s in aws_cognito_user_pool.this.schema : s if s.name == "onboarded"]).attribute_data_type == "String" && one([for s in aws_cognito_user_pool.this.schema : s if s.name == "onboarded"]).mutable == true
    error_message = "custom:onboarded is a mutable string, set by users after the first-run step (4.8)."
  }
  assert {
    condition     = aws_cognito_user_pool.this.password_policy[0].minimum_length == 15 && !aws_cognito_user_pool.this.password_policy[0].require_lowercase && !aws_cognito_user_pool.this.password_policy[0].require_uppercase && !aws_cognito_user_pool.this.password_policy[0].require_numbers && !aws_cognito_user_pool.this.password_policy[0].require_symbols && aws_cognito_user_pool.this.password_policy[0].temporary_password_validity_days == 7
    error_message = "15+ characters with no class rules (NIST SP 800-63B-4, 13.1), and invitations valid 7 days."
  }
  assert {
    condition     = aws_cognito_user_pool.this.lambda_config[0].pre_sign_up == var.pre_signup_lambda_arn && aws_cognito_user_pool.this.lambda_config[0].pre_token_generation_config[0].lambda_arn == var.pre_token_lambda_arn && aws_cognito_user_pool.this.lambda_config[0].pre_token_generation_config[0].lambda_version == "V2_0"
    error_message = "Pre sign-up links Google (4.11); Pre token generation, with the v2 event, adds the uid claim to the access token (5.3)."
  }
  assert {
    condition     = aws_cognito_user_pool.this.email_configuration[0].email_sending_account == "DEVELOPER" && aws_cognito_user_pool.this.email_configuration[0].source_arn == var.ses_source_arn && aws_cognito_user_pool.this.email_configuration[0].configuration_set == var.ses_configuration_set
    error_message = "Email goes through the region's SES (2.1, rule 4)."
  }
  assert {
    condition     = aws_cognito_user_pool.this.user_attribute_update_settings[0].attributes_require_verification_before_update == toset(["email"]) && aws_cognito_user_pool.this.username_attributes == toset(["email"])
    error_message = "Email is the username, and a new email is used only once verified (4.7)."
  }
  assert {
    condition     = aws_cognito_user_pool.this.mfa_configuration == "OFF" && length(aws_cognito_user_pool.this.software_token_mfa_configuration) == 0 && length(aws_cognito_user_pool.this.web_authn_configuration) == 0 && aws_cognito_user_pool.this.sign_in_policy[0].allowed_first_auth_factors == toset(["PASSWORD"])
    error_message = "Phase 1a: passwords only; MFA and passkeys come in phase 3."
  }
  assert {
    condition     = length(aws_cognito_user_pool.this.user_pool_add_ons) == 0
    error_message = "Threat protection is a Plus feature: none on Essentials."
  }
}

run "domain_dns_and_clients" {
  command = plan

  assert {
    condition     = aws_cognito_user_pool_domain.this.domain == var.domain && aws_cognito_user_pool_domain.this.certificate_arn == var.certificate_arn && aws_cognito_user_pool_domain.this.managed_login_version == 2
    error_message = "Managed login v2 on the custom domain, on the us-east-1 certificate (section 2)."
  }
  assert {
    condition     = aws_route53_record.domain.name == var.domain && aws_route53_record.domain.type == "A" && aws_route53_record.domain.zone_id == var.hosted_zone_id
    error_message = "The domain's alias record is in the environment's zone."
  }
  assert {
    condition     = join(",", keys(aws_cognito_user_pool_client.this)) == "mobile,web" && aws_cognito_user_pool_client.this["web"].generate_secret && !aws_cognito_user_pool_client.this["mobile"].generate_secret
    error_message = "web is confidential (the edge token handler, 5.1); mobile is public."
  }
  assert {
    condition = alltrue([for c in aws_cognito_user_pool_client.this :
      c.allowed_oauth_flows == toset(["code"]) && c.allowed_oauth_flows_user_pool_client
      && c.allowed_oauth_scopes == toset(["openid", "email", "aws.cognito.signin.user.admin"])
      && c.access_token_validity == 5 && c.id_token_validity == 5 && c.refresh_token_validity == 30
      && c.token_validity_units[0].access_token == "minutes" && c.token_validity_units[0].refresh_token == "days"
      && c.refresh_token_rotation[0].feature == "ENABLED" && c.enable_token_revocation && c.prevent_user_existence_errors == "ENABLED"
    ])
    error_message = "Every client: code + PKCE only, 5-minute access and ID tokens, 30-day rotated refresh tokens, revocation, no user-existence errors (6.1)."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : join(",", sort(tolist(c.explicit_auth_flows))) == "ALLOW_USER_SRP_AUTH"])
    error_message = "With passwords only, every client lists only SRP: refresh token rotation refuses ALLOW_REFRESH_TOKEN_AUTH, and Cognito adds it when the list is unset."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : contains(c.read_attributes, "custom:uid") && !contains(c.write_attributes, "custom:uid") && !contains(c.read_attributes, "custom:onboarded") && !contains(c.write_attributes, "custom:onboarded") && c.supported_identity_providers == toset(["COGNITO"])])
    error_message = "Clients read custom:uid but can't write it (5.3), never see custom:onboarded (4.8); no Google until google_client_id is set."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : c.write_attributes == toset(["email"])])
    error_message = "Without Google, clients write only the email (4.7): email_verified stays read-only."
  }
  assert {
    condition     = length(aws_cognito_identity_provider.google) == 0 && join(",", keys(aws_cognito_managed_login_branding.this)) == "mobile,web"
    error_message = "No Google provider by default; each client has a managed login style."
  }
}

run "google_maps_only_email" {
  command = plan

  variables {
    google_client_id     = "1234.apps.googleusercontent.com"
    google_client_secret = "test-secret"
  }

  assert {
    condition     = aws_cognito_identity_provider.google["Google"].attribute_mapping == tomap({ username = "sub", email = "email", email_verified = "email_verified" })
    error_message = "Google maps only email and email_verified (and the username), never custom:uid (4.11)."
  }
  assert {
    condition     = aws_cognito_identity_provider.google["Google"].provider_details["authorize_scopes"] == "openid email" && aws_cognito_identity_provider.google["Google"].provider_details["oidc_issuer"] == "https://accounts.google.com" && length(aws_cognito_identity_provider.google["Google"].provider_details) == 9
    error_message = "Google's provider lists the endpoints Cognito fills in, so plans don't show them being removed."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : c.supported_identity_providers == toset(["COGNITO", "Google"])])
    error_message = "With Google configured, every client offers it."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : c.write_attributes == toset(["email"])])
    error_message = "With Google too, clients write only the email: CreateUserPoolClient refuses email_verified as a write attribute."
  }
}

run "phase_3_settings" {
  command = plan

  variables {
    user_pool_tier         = "PLUS"
    threat_protection_mode = "AUDIT"
    mfa_configuration      = "OPTIONAL"
    first_auth_factors     = ["PASSWORD", "WEB_AUTHN", "EMAIL_OTP"]
  }

  assert {
    condition     = aws_cognito_user_pool.this.user_pool_add_ons[0].advanced_security_mode == "AUDIT"
    error_message = "Plus pools get threat protection in the chosen mode."
  }
  assert {
    condition     = aws_cognito_user_pool.this.web_authn_configuration[0].relying_party_id == var.domain && aws_cognito_user_pool.this.software_token_mfa_configuration[0].enabled && length(aws_cognito_user_pool.this.email_mfa_configuration) == 1
    error_message = "Passkeys are bound to the managed login domain; MFA offers TOTP and email codes."
  }
  assert {
    condition     = aws_cognito_user_pool.this.mfa_configuration == "OPTIONAL" && aws_cognito_user_pool.this.sign_in_policy[0].allowed_first_auth_factors == toset(["PASSWORD", "WEB_AUTHN", "EMAIL_OTP"])
    error_message = "MFA is each user's choice; a password, a passkey or an emailed code signs in."
  }
  assert {
    condition     = alltrue([for c in aws_cognito_user_pool_client.this : join(",", sort(tolist(c.explicit_auth_flows))) == "ALLOW_USER_AUTH,ALLOW_USER_PASSWORD_AUTH,ALLOW_USER_SRP_AUTH"])
    error_message = "With passkeys or emailed codes, every client allows choice-based sign-in (USER_AUTH) and the password flow it offers the password through, next to SRP, and still never ALLOW_REFRESH_TOKEN_AUTH."
  }
}

run "threat_protection_needs_plus" {
  command = plan

  variables {
    threat_protection_mode = "ENFORCED"
  }

  expect_failures = [var.threat_protection_mode]
}

run "only_web_has_a_secret" {
  command = plan

  variables {
    app_clients = {
      mobile = { generate_secret = true, callback_urls = ["com.superpowerapp://auth/callback"], logout_urls = ["com.superpowerapp://auth/signout"] }
    }
  }

  expect_failures = [var.app_clients]
}

run "only_local_uses_http" {
  command = plan

  variables {
    app_clients = {
      web = { generate_secret = true, callback_urls = ["http://localhost:5173/auth/callback"], logout_urls = ["http://localhost:5173/"] }
    }
  }

  expect_failures = [var.app_clients]
}

run "passwords_are_always_allowed" {
  command = plan

  variables {
    first_auth_factors = ["WEB_AUTHN"]
  }

  expect_failures = [var.first_auth_factors]
}

run "google_needs_its_secret" {
  command = plan

  variables {
    google_client_id = "1234.apps.googleusercontent.com"
  }

  expect_failures = [var.google_client_secret]
}

run "no_activity_logs_without_threat_protection" {
  command = plan

  assert {
    condition     = length(aws_cloudwatch_log_group.activity) == 0 && length(aws_cognito_log_delivery_configuration.activity) == 0
    error_message = "User activity logs need Plus with threat protection on."
  }
}

run "activity_logs_with_threat_protection" {
  command = plan

  variables {
    user_pool_tier         = "PLUS"
    threat_protection_mode = "AUDIT"
    log_retention_days     = 400
  }

  assert {
    condition = (
      aws_cloudwatch_log_group.activity["userAuthEvents"].name == "/aws/vendedlogs/cognito/superpower-dev-in/user-activity" &&
      aws_cloudwatch_log_group.activity["userAuthEvents"].retention_in_days == 400 &&
      one(aws_cognito_log_delivery_configuration.activity["userAuthEvents"].log_configurations).event_source == "userAuthEvents" &&
      one(aws_cognito_log_delivery_configuration.activity["userAuthEvents"].log_configurations).log_level == "INFO"
    )
    error_message = "With threat protection on, the pool's sign-in events go to its own vended-logs group, kept for log_retention_days."
  }
}

run "log_retention_is_one_cloudwatch_offers" {
  command = plan

  variables {
    log_retention_days = 42
  }

  expect_failures = [var.log_retention_days]
}

# --- the other input validations, one refused value each ---------------------------

run "name_prefix_is_lower_case" {
  command = plan
  variables {
    name_prefix = "Superpower_Dev"
  }
  expect_failures = [var.name_prefix]
}

run "location_is_a_routing_location" {
  command = plan
  variables {
    location = "IN"
  }
  expect_failures = [var.location]
}

run "user_pool_tier_is_essentials_or_plus" {
  command = plan
  variables {
    user_pool_tier = "LITE"
  }
  expect_failures = [var.user_pool_tier]
}

run "domain_is_a_lower_case_dns_name" {
  command = plan
  variables {
    domain = "https://dev-auth-in.learning-dev.com"
  }
  expect_failures = [var.domain]
}

run "certificate_is_in_us_east_1" {
  command = plan
  variables {
    certificate_arn = "arn:aws:acm:ap-south-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  }
  expect_failures = [var.certificate_arn]
}

run "invite_link_is_https_but_for_localhost" {
  command = plan
  variables {
    invite_sign_in_url = "http://superpower-dev.learning-dev.com/"
  }
  expect_failures = [var.invite_sign_in_url]
}

run "invite_link_may_be_http_on_localhost" {
  command = plan
  variables {
    invite_sign_in_url = "http://localhost:5173/"
  }
  assert {
    condition     = strcontains(aws_cognito_user_pool.this.admin_create_user_config[0].invite_message_template[0].email_message, "http://localhost:5173/")
    error_message = "The local pools' invitations link to the local app."
  }
}

run "app_clients_are_web_mobile_or_local" {
  command = plan
  variables {
    app_clients = {
      admin = { generate_secret = false, callback_urls = ["com.superpowerapp://auth/callback"], logout_urls = ["com.superpowerapp://auth/signout"] }
    }
  }
  expect_failures = [var.app_clients]
}

run "app_clients_are_not_empty" {
  command = plan
  variables {
    app_clients = {}
  }
  expect_failures = [var.app_clients]
}

run "every_app_client_has_callback_and_sign_out_urls" {
  command = plan
  variables {
    app_clients = {
      mobile = { generate_secret = false, callback_urls = ["com.superpowerapp://auth/callback"], logout_urls = [] }
    }
  }
  expect_failures = [var.app_clients]
}

run "the_local_client_may_use_http" {
  command = plan
  variables {
    app_clients = {
      local = { generate_secret = false, callback_urls = ["http://localhost:5173/auth/callback"], logout_urls = ["http://localhost:5173/"] }
    }
  }
  assert {
    condition     = contains(aws_cognito_user_pool_client.this["local"].callback_urls, "http://localhost:5173/auth/callback")
    error_message = "The local client keeps its localhost URLs (6.3 mode 2)."
  }
}

run "mfa_configuration_is_off_optional_or_on" {
  command = plan
  variables {
    mfa_configuration = "REQUIRED"
  }
  expect_failures = [var.mfa_configuration]
}

run "threat_protection_mode_is_off_audit_or_enforced" {
  command = plan
  variables {
    user_pool_tier         = "PLUS"
    threat_protection_mode = "BLOCK"
  }
  expect_failures = [var.threat_protection_mode]
}
