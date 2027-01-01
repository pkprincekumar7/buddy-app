# The identity stack's settings, shared by every environment. Mock providers: no credentials,
# nothing is created. Run from infra-live-identity/terraform (check.sh and CI do):
# terraform test
#
# Plans only: the pools and the deletion ledger have prevent_destroy, which a test's clean-up
# would trip. The per-environment tests (tests/envs) check each environment's tfvars.

mock_provider "aws" {
  source          = "./tests/envs/mocks"
  override_during = plan
}
mock_provider "aws" {
  alias           = "us_east_1"
  source          = "./tests/envs/mocks"
  override_during = plan
}

variables {
  app_name                       = "superpower"
  environment                    = "dev"
  aws_region                     = "ap-south-1"
  repository                     = "owner/buddy-app"
  domain_name                    = "learning-dev.com"
  subdomain                      = "superpower"
  hosted_zone_id                 = "Z0000000000000"
  acm_certificate_arn_us_east_1  = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000"
  user_pool_tier                 = "ESSENTIALS"
  deletion_ledger_retention_days = 1
  dmarc_policy                   = "none"
  enable_waf                     = false
  enable_security_hub            = false
  enable_alarms                  = false
  mobile_callback_urls = {
    callback_urls = ["com.superpowerapp://auth/callback"]
    logout_urls   = ["com.superpowerapp://auth/signout"]
  }
}

# One pool per location of the region, from shared/routing.json (section 2).
run "one_pool_per_location_of_the_region" {
  command = plan

  assert {
    condition     = join(",", keys(module.pool)) == "apac,in,me"
    error_message = "ap-south-1 serves in, apac and me (shared/routing.json)."
  }
  assert {
    condition     = local.auth_domains == { apac = "dev-auth-apac.learning-dev.com", in = "dev-auth-in.learning-dev.com", me = "dev-auth-me.learning-dev.com" }
    error_message = "Managed login is at <env>-auth-<location>.<domain> outside prod (section 2)."
  }
  assert {
    condition     = join(",", local.app_clients.web.callback_urls) == "https://superpower-dev.learning-dev.com/auth/callback,https://superpower-dev.learning-dev.com/AccountSettings" && local.app_clients.web.generate_secret && !local.app_clients.mobile.generate_secret && !contains(keys(local.app_clients), "local")
    error_message = "The web client calls back to the app's /auth/callback (5.1), and the add-a-passkey page returns to its settings; there's no local client outside local."
  }
  assert {
    condition     = local.invite_sign_in_urls == { apac = "https://superpower-dev.learning-dev.com/Login?location=apac", in = "https://superpower-dev.learning-dev.com/Login?location=in", me = "https://superpower-dev.learning-dev.com/Login?location=me" }
    error_message = "Each pool's invitation links to the sign-in screen with that pool's location (4.1)."
  }
  assert {
    condition = alltrue([for l, p in module.pool : (
      p.mfa_configuration == "OPTIONAL"
      && join(",", sort(tolist(p.first_auth_factors))) == "EMAIL_OTP,PASSWORD,WEB_AUTHN"
    )])
    error_message = "Phase 3 (13.1): every pool has optional MFA and signs in with a password, a passkey or an emailed code."
  }
}

run "the_other_regions_locations" {
  command = plan

  variables {
    aws_region = "us-east-1"
  }

  assert {
    condition     = join(",", keys(module.pool)) == "br,us"
    error_message = "us-east-1 serves us and br."
  }
}

run "prod_domains_have_no_environment_prefix" {
  command = plan

  variables {
    environment            = "prod"
    user_pool_tier         = "PLUS"
    threat_protection_mode = "AUDIT"
  }

  assert {
    condition     = local.auth_domains["in"] == "auth-in.learning-dev.com" && local.app_url == "https://superpower.learning-dev.com"
    error_message = "prod: auth-<location>.<domain>, on the app's own address."
  }
  assert {
    condition = (
      alltrue([for l in local.locations : join(",", module.pool[l].activity_log_delivery) == "userAuthEvents"])
    )
    error_message = "With threat protection on, each pool sends its user activity logs to a log group of its own (modules/cognito)."
  }
}

run "no_activity_logs_without_threat_protection" {
  command = plan

  assert {
    condition     = alltrue([for l in local.locations : length(module.pool[l].activity_log_delivery) == 0])
    error_message = "Threat protection off: no user activity logs (they need Plus)."
  }
}

# The triggers (4.11, 5.3): one function each, shared by the region's pools, least privilege.
run "triggers_are_least_privilege" {
  command = plan

  assert {
    condition     = aws_lambda_function.pre_signup.handler == "pre_signup.lambda_handler" && aws_lambda_function.pre_token.handler == "pre_token.lambda_handler" && aws_lambda_function.pre_signup.timeout == 5 && aws_lambda_function.pre_token.timeout == 5
    error_message = "Both triggers run the module's code and finish inside Cognito's 5-second limit."
  }
  assert {
    condition     = jsondecode(aws_iam_role_policy.pre_signup_cognito.policy).Statement[0].Action == ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser"] && length(jsondecode(aws_iam_role_policy.pre_signup_cognito.policy).Statement) == 1
    error_message = "Pre sign-up may only find and link users (4.11)."
  }
  assert {
    condition     = join(",", keys(aws_iam_role_policy.trigger_logs)) == "pre_signup,pre_token" && !contains([for p in [aws_iam_role_policy.pre_signup_cognito] : p.role], aws_iam_role.trigger["pre_token"].id)
    error_message = "Pre token generation's role only writes its logs (5.3)."
  }
  assert {
    condition     = alltrue([for p in aws_lambda_permission.pre_signup : p.principal == "cognito-idp.amazonaws.com" && p.source_account == "111111111111"]) && join(",", keys(aws_lambda_permission.pre_token)) == "apac,in,me"
    error_message = "Only this account's pools may invoke the triggers, each pool by its own permission."
  }
}

# SES in the pools' region (2.1 rule 4), and only this account's pools may send through it.
run "ses_in_the_region_for_this_accounts_pools" {
  command = plan

  assert {
    condition     = aws_sesv2_email_identity.mail.email_identity == "learning-dev.com" && aws_sesv2_configuration_set.mail.delivery_options[0].tls_policy == "REQUIRE"
    error_message = "The pools send from the environment's domain, over TLS only."
  }
  assert {
    condition     = jsondecode(aws_sesv2_email_identity_policy.cognito.policy).Statement[0].Principal.Service == "cognito-idp.amazonaws.com" && jsondecode(aws_sesv2_email_identity_policy.cognito.policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == "111111111111"
    error_message = "Only this account's Cognito pools may send as the identity."
  }
  assert {
    condition     = join(",", keys(aws_route53_record.dkim)) == "0,1,2"
    error_message = "The identity's three Easy DKIM records."
  }
}

# The deletion ledger (4.9): locked entries, never force-destroyed, never public, TLS only.
run "deletion_ledger_keeps_its_entries" {
  command = plan

  assert {
    condition     = aws_s3_bucket.deletion_ledger.object_lock_enabled && !aws_s3_bucket.deletion_ledger.force_destroy && aws_s3_bucket.deletion_ledger.bucket == "superpower-dev-deletion-ledger-111111111111-ap-south-1"
    error_message = "One ledger bucket per region, with Object Lock and no force_destroy."
  }
  assert {
    condition     = aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].mode == "GOVERNANCE" && aws_s3_bucket_object_lock_configuration.deletion_ledger.rule[0].default_retention[0].days == 1
    error_message = "Governance mode, so destroying an environment for good can still empty it (6.2), for the environment's retention."
  }
  assert {
    condition     = aws_s3_bucket_public_access_block.deletion_ledger.block_public_policy && aws_s3_bucket_versioning.deletion_ledger.versioning_configuration[0].status == "Enabled" && jsondecode(aws_s3_bucket_policy.deletion_ledger.policy).Statement[0].Condition.Bool["aws:SecureTransport"] == "false"
    error_message = "Versioned, never public, TLS only."
  }
}

# The hand-off (6.5), in us-east-1.
run "ssm_hand_off" {
  command = plan

  assert {
    condition     = aws_ssm_parameter.issuer["in"].name == "/superpower/dev/identity/in/issuer" && aws_ssm_parameter.client_ids["in"].name == "/superpower/dev/identity/in/client_ids" && aws_ssm_parameter.user_pool_id["in"].name == "/superpower/dev/identity/in/user_pool_id" && aws_ssm_parameter.domain["in"].name == "/superpower/dev/identity/in/domain"
    error_message = "Per location: the pool ID, issuer, client IDs and domain."
  }
  assert {
    condition     = aws_ssm_parameter.deletion_ledger_bucket.name == "/superpower/dev/identity/ap-south-1/deletion_ledger_bucket" && aws_ssm_parameter.user_pool_arns.name == "/superpower/dev/identity/ap-south-1/user_pool_arns"
    error_message = "Per region: the ledger bucket (terraform-live-all's identity check) and the pools' ARNs (the users task role)."
  }
  assert {
    condition     = join(",", keys(aws_secretsmanager_secret.web_client)) == "apac,in,me" && aws_secretsmanager_secret.web_client["in"].name == "superpower/dev/identity/in/web-client-secret"
    error_message = "Each pool's web client secret, for the edge token handler (5.1)."
  }
}

# local (6.3, mode 2): only the local client, localhost URLs, its own mail subdomain.
run "local_has_only_the_local_client" {
  command = plan

  variables {
    environment = "local"
    mobile_callback_urls = {
      callback_urls = []
      logout_urls   = []
    }
  }

  assert {
    condition     = join(",", keys(local.app_clients)) == "local"
    error_message = "local's pools have only the local client."
  }
  assert {
    condition     = join(",", local.app_clients.local.callback_urls) == "http://localhost:5173/auth/callback,http://localhost:5173/AccountSettings"
    error_message = "The local client calls back to localhost (6.3, mode 2)."
  }
  assert {
    condition     = length(aws_secretsmanager_secret.web_client) == 0
    error_message = "No web client, so no web secret."
  }
  assert {
    condition     = aws_sesv2_email_identity.mail.email_identity == "local-mail.learning-dev.com" && local.auth_domains["in"] == "local-auth-in.learning-dev.com"
    error_message = "local sends from local-mail.<domain> (dev already verifies <domain> in this account) and signs in at local-auth-<location>.<domain>."
  }
  # The role mode 2 assumes (iam.tf): this account's principals only, and only the local pools,
  # their ledger and their SSM parameters.
  assert {
    condition     = length(aws_iam_role.local_developer) == 1 && aws_iam_role.local_developer[0].name == "superpower-local-developer"
    error_message = "local has the superpower-local-developer role (iam.tf)."
  }
  assert {
    condition     = jsondecode(aws_iam_role.local_developer[0].assume_role_policy).Statement[0].Principal.AWS == "arn:aws:iam::111111111111:root"
    error_message = "Only this account's principals may assume the local developer role."
  }
  assert {
    condition = jsondecode(aws_iam_role_policy.local_developer[0].policy).Statement == [
      {
        Sid    = "LocalPools"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminDeleteUser",
          "cognito-idp:AdminDisableUser",
          "cognito-idp:AdminEnableUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminSetUserMFAPreference",
          "cognito-idp:AdminSetUserPassword",
          "cognito-idp:AdminUpdateUserAttributes",
          "cognito-idp:AdminUserGlobalSignOut",
          "cognito-idp:ListUsers",
        ]
        Resource = [for l in ["apac", "in", "me"] : module.pool[l].user_pool_arn]
      },
      { Sid = "LedgerWrite", Effect = "Allow", Action = "s3:PutObject", Resource = "arn:aws:s3:::superpower-test-deletion-ledger/*" },
      { Sid = "LedgerList", Effect = "Allow", Action = "s3:ListBucket", Resource = "arn:aws:s3:::superpower-test-deletion-ledger" },
      {
        Sid      = "LocalParameters"
        Effect   = "Allow"
        Action   = ["ssm:GetParameter", "ssm:GetParametersByPath"]
        Resource = ["arn:aws:ssm:us-east-1:111111111111:parameter/superpower/local/identity", "arn:aws:ssm:us-east-1:111111111111:parameter/superpower/local/identity/*"]
      },
    ]
    error_message = "The local developer role reaches the local pools, their ledger and their SSM parameters, and nothing else."
  }
  assert {
    condition     = output.local_developer_role_arn == aws_iam_role.local_developer[0].arn
    error_message = "The stack outputs the local developer role's ARN."
  }
}

# The mobile app's URLs go on the local client too, so a simulator build signs in to the local
# pools (6.3, mode 2).
run "local_client_takes_the_mobile_urls" {
  command = plan

  variables {
    environment = "local"
    mobile_callback_urls = {
      callback_urls = ["com.superpowerapp://auth/callback"]
      logout_urls   = ["com.superpowerapp://auth/signout"]
    }
  }

  assert {
    condition     = join(",", local.app_clients.local.callback_urls) == "http://localhost:5173/auth/callback,http://localhost:5173/AccountSettings,com.superpowerapp://auth/callback"
    error_message = "The local client calls back to localhost and to the mobile app."
  }
  assert {
    condition     = join(",", local.app_clients.local.logout_urls) == "http://localhost:5173/,com.superpowerapp://auth/signout"
    error_message = "The local client signs out to localhost and to the mobile app."
  }
}

run "local_is_ap_south_1_only" {
  command = plan

  variables {
    environment = "local"
    aws_region  = "eu-west-1"
  }

  expect_failures = [var.aws_region]
}

run "a_region_routing_json_lacks_is_refused" {
  command = plan

  variables {
    aws_region = "eu-central-1"
  }

  expect_failures = [var.aws_region]
}

run "a_ledger_retention_under_a_day_is_refused" {
  command = plan

  variables {
    deletion_ledger_retention_days = 0
  }

  expect_failures = [var.deletion_ledger_retention_days]
}

run "a_ledger_retention_of_part_of_a_day_is_refused" {
  command = plan

  variables {
    deletion_ledger_retention_days = 1.5
  }

  expect_failures = [var.deletion_ledger_retention_days]
}

run "unknown_environment_is_refused" {
  command = plan

  variables {
    environment = "qa"
  }

  expect_failures = [var.environment]
}

# WAF (stg, prod): one web ACL for the region's pools, every rule in Count mode until
# waf_block, then blocking (6.1).
run "waf_counts_first" {
  command = plan

  variables {
    enable_waf = true
  }

  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 1 && join(",", keys(aws_wafv2_web_acl_association.pools)) == "apac,in,me"
    error_message = "One web ACL per region, on every pool there (6.1)."
  }
  assert {
    condition = alltrue([for r in aws_wafv2_web_acl.pools[0].rule :
      r.name == "AWSManagedRulesKnownBadInputsRuleSet" ? length(r.override_action[0].none) == 1 : (
        length(r.override_action) > 0 ? length(r.override_action[0].count) == 1 && length(r.override_action[0].none) == 0 : length(r.action[0].count) == 1 && length(r.action[0].block) == 0
      )
    ])
    error_message = "Without waf_block, every rule but Known Bad Inputs (which always blocks) only counts."
  }
  assert {
    condition = join(",", [for f in aws_wafv2_web_acl_logging_configuration.pools[0].redacted_fields :
    length(f.single_header) > 0 ? f.single_header[0].name : (length(f.query_string) > 0 ? "query_string" : "other")]) == "authorization,cookie,query_string"
    error_message = "The WAF log redacts the authorization and cookie headers and the query string (Google's one-time code, a login hint)."
  }
}

run "waf_blocks" {
  command = plan

  variables {
    enable_waf = true
    waf_block  = true
  }

  assert {
    condition = alltrue([for r in aws_wafv2_web_acl.pools[0].rule :
      length(r.override_action) > 0 ? length(r.override_action[0].none) == 1 : length(r.action[0].block) == 1
    ])
    error_message = "With waf_block, every rule blocks."
  }
}

run "waf_block_needs_waf" {
  command = plan

  variables {
    waf_block = true
  }

  expect_failures = [var.waf_block]
}

run "no_waf_outside_stg_and_prod" {
  command = plan

  assert {
    condition     = length(aws_wafv2_web_acl.pools) == 0 && length(aws_wafv2_web_acl_association.pools) == 0 && length(aws_cloudwatch_log_group.waf) == 0
    error_message = "enable_waf false: no web ACL, association or log."
  }
}

# The Pre token generation trigger's alarms (alarms.tf, section 10): none unless enable_alarms.
run "no_trigger_alarms_by_default" {
  command = plan

  assert {
    condition     = length(module.identity_alerts) == 0 && length(aws_sns_topic_subscription.identity_ops_email) == 0 && length(aws_cloudwatch_metric_alarm.pre_token) == 0
    error_message = "enable_alarms false: no topic, subscription or trigger alarm."
  }
}

run "trigger_alarms_email_ops" {
  command = plan

  variables {
    enable_alarms = true
    ops_email     = "ops@example.com"
  }

  assert {
    condition     = join(",", keys(aws_cloudwatch_metric_alarm.pre_token)) == "errors,throttles"
    error_message = "One alarm on the Pre token generation trigger's errors and one on its throttles."
  }
  assert {
    condition = alltrue([
      for k, a in aws_cloudwatch_metric_alarm.pre_token :
      a.namespace == "AWS/Lambda" && a.metric_name == { errors = "Errors", throttles = "Throttles" }[k]
      && a.dimensions.FunctionName == "superpower-dev-cognito-pre-token" && a.statistic == "Sum" && a.threshold == 1
      && a.comparison_operator == "GreaterThanOrEqualToThreshold" && a.treat_missing_data == "notBreaching"
      && a.alarm_name == "superpower-dev-cognito-pre-token-${k}-ap-south-1"
      && a.alarm_actions == toset([module.identity_alerts[0].topic_arn]) && a.ok_actions == toset([module.identity_alerts[0].topic_arn])
    ])
    error_message = "Each alarm fires on a single error or throttle of this region's Pre token function in 5 minutes, and tells the topic when it clears."
  }
  assert {
    condition     = aws_sns_topic_subscription.identity_ops_email[0].protocol == "email" && aws_sns_topic_subscription.identity_ops_email[0].endpoint == "ops@example.com"
    error_message = "The topic emails ops_email."
  }
}

run "trigger_alarms_need_ops_email" {
  command = plan

  variables {
    enable_alarms = true
  }

  expect_failures = [var.ops_email]
}

# Compliance evidence (compliance.tf, compliance.md 6): Config records the global resources once, in
# us-east-1; Cognito.1 is suppressed only while threat protection isn't ENFORCED.
run "compliance_evidence_records_global_resources_in_us_east_1_only" {
  command = plan

  variables {
    environment         = "stg"
    enable_security_hub = true
  }

  assert {
    condition     = !aws_config_configuration_recorder.main[0].recording_group[0].include_global_resource_types && aws_config_configuration_recorder.main[0].recording_group[0].all_supported
    error_message = "Outside us-east-1, Config records every regional resource type and no global ones."
  }
  assert {
    condition     = aws_s3_bucket.compliance[0].bucket == "superpower-stg-compliance-111111111111-ap-south-1" && !aws_s3_bucket.compliance[0].force_destroy
    error_message = "One evidence bucket per account and region, never force-destroyed."
  }
  assert {
    condition     = aws_s3_bucket_lifecycle_configuration.compliance[0].rule[0].filter[0].prefix == "AWSLogs/" && aws_s3_bucket_lifecycle_configuration.compliance[0].rule[0].expiration[0].days == 365
    error_message = "Config's history (AWSLogs/) is kept log_retention_days (365 by default)."
  }
  assert {
    condition     = aws_securityhub_standards_subscription.fsbp[0].standards_arn == "arn:aws:securityhub:ap-south-1::standards/aws-foundational-security-best-practices/v/1.0.0" && !aws_securityhub_account.main[0].enable_default_standards
    error_message = "Security Hub runs the AWS Foundational Security Best Practices standard only."
  }
  assert {
    condition     = endswith(aws_config_configuration_recorder.main[0].role_arn, "/aws-service-role/config.amazonaws.com/AWSServiceRoleForConfig")
    error_message = "The recorder uses Config's service-linked role (Security Hub's Config.1)."
  }
  assert {
    condition = one([for st in jsondecode(aws_s3_bucket_policy.compliance[0].policy).Statement : st if st.Sid == "ConfigDelivery"]).Resource == "arn:aws:s3:::superpower-test-deletion-ledger/AWSLogs/111111111111/Config/*" && alltrue([
      for st in jsondecode(aws_s3_bucket_policy.compliance[0].policy).Statement : st.Condition.StringEquals["aws:SourceAccount"] == "111111111111" if st.Effect == "Allow"
    ])
    error_message = "Config writes only under AWSLogs/<account>/Config/, and only for this account."
  }
  assert {
    condition     = one(one(aws_securityhub_automation_rule.cognito_3[0].criteria).compliance_security_control_id).value == "Cognito.3" && one(one(one(aws_securityhub_automation_rule.cognito_3[0].actions).finding_fields_update).workflow).status == "SUPPRESSED" && strcontains(one(one(one(aws_securityhub_automation_rule.cognito_3[0].actions).finding_fields_update).note).text, "NIST SP 800-63B-4")
    error_message = "Cognito.3 is suppressed with its reason: the password policy follows NIST SP 800-63B-4 (plan decision 9)."
  }
}

run "compliance_evidence_global_resources_in_us_east_1" {
  command = plan

  variables {
    environment         = "stg"
    aws_region          = "us-east-1"
    enable_security_hub = true
  }

  assert {
    condition     = aws_config_configuration_recorder.main[0].recording_group[0].include_global_resource_types
    error_message = "us-east-1's recorder records the account's global resources (IAM)."
  }
}

run "cognito_1_is_not_suppressed_once_threat_protection_is_enforced" {
  command = plan

  variables {
    environment            = "prod"
    user_pool_tier         = "PLUS"
    threat_protection_mode = "ENFORCED"
    enable_security_hub    = true
  }

  assert {
    condition     = length(aws_securityhub_automation_rule.cognito_1) == 0 && length(aws_securityhub_automation_rule.cognito_3) == 1
    error_message = "With threat protection ENFORCED, Cognito.1 passes and needs no suppression; Cognito.3 stays suppressed (the password policy doesn't change)."
  }
}

run "local_cannot_have_security_hub" {
  command = plan

  variables {
    environment         = "local"
    enable_security_hub = true
    mobile_callback_urls = {
      callback_urls = []
      logout_urls   = []
    }
  }

  expect_failures = [var.enable_security_hub]
}

run "dmarc_is_published_once_by_ap_south_1" {
  command = plan

  assert {
    condition     = join(",", keys(aws_route53_record.dmarc)) == "learning-dev.com" && aws_route53_record.dmarc["learning-dev.com"].name == "_dmarc.learning-dev.com" && aws_route53_record.dmarc["learning-dev.com"].type == "TXT" && join(",", aws_route53_record.dmarc["learning-dev.com"].records) == "v=DMARC1; p=none"
    error_message = "ap-south-1's run publishes _dmarc.<domain> with the environment's policy."
  }
}

run "dmarc_is_not_published_by_the_other_regions" {
  command = plan

  variables {
    aws_region   = "eu-west-1"
    dmarc_policy = "quarantine"
  }

  assert {
    condition     = length(aws_route53_record.dmarc) == 0
    error_message = "Only ap-south-1's run writes the one DMARC record: the other regions' states would fight over it."
  }
}

run "no_dmarc_record_when_it_is_kept_elsewhere" {
  command = plan

  variables {
    dmarc_policy = ""
  }

  assert {
    condition     = length(aws_route53_record.dmarc) == 0
    error_message = "dmarc_policy = \"\" publishes no record."
  }
}

run "dmarc_policy_is_a_dmarc_policy" {
  command = plan

  variables {
    dmarc_policy = "block"
  }

  expect_failures = [var.dmarc_policy]
}
