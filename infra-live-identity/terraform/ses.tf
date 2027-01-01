# The region's SES (docs/cognito-auth-plan.md 2.1 rule 4, 6.1): the pools send invitations,
# codes and resets from the environment's domain, in their own region. Verified with Easy
# DKIM, whose three CNAMEs differ per region, so the three regions' runs never write the
# same record. In local, dev and sbx SES stays in the sandbox: mail reaches only verified
# addresses. stg and prod need SES production access in each region (phase 1b).

# The identity's default, so every send from the domain goes through it: Cognito's, and the
# users service's inactive-account warning, whose task role grants this name by convention
# (infra-live-backend/terraform/identity.tf, users_ses_policy). Rename both together.
resource "aws_sesv2_configuration_set" "mail" {
  configuration_set_name = "${local.prefix}-cognito"

  delivery_options {
    tls_policy = "REQUIRE"
  }

  reputation_options {
    reputation_metrics_enabled = true
  }

  sending_options {
    sending_enabled = true
  }

  suppression_options {
    suppressed_reasons = ["BOUNCE", "COMPLAINT"]
  }
}

resource "aws_sesv2_email_identity" "mail" {
  email_identity         = local.mail_domain
  configuration_set_name = aws_sesv2_configuration_set.mail.configuration_set_name

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

# Easy DKIM always issues three tokens.
resource "aws_route53_record" "dkim" {
  for_each = toset(["0", "1", "2"])

  zone_id = var.hosted_zone_id
  name    = "${aws_sesv2_email_identity.mail.dkim_signing_attributes[0].tokens[tonumber(each.key)]}._domainkey.${local.mail_domain}"
  type    = "CNAME"
  ttl     = 1800
  records = ["${aws_sesv2_email_identity.mail.dkim_signing_attributes[0].tokens[tonumber(each.key)]}.dkim.amazonses.com"]
}

# DMARC: what a receiver does with mail from the domain that fails DKIM (Easy DKIM, above,
# signs every send) and SPF. One record per domain, but each region's run has its own state,
# so only ap-south-1's writes it: the region every environment has, local included. No
# allow_overwrite: a record kept elsewhere fails the apply rather than being replaced, and then
# dmarc_policy = "" leaves it alone.
locals {
  dmarc_region = "ap-south-1"
}

resource "aws_route53_record" "dmarc" {
  for_each = var.dmarc_policy != "" && var.aws_region == local.dmarc_region ? toset([local.mail_domain]) : toset([])

  zone_id = var.hosted_zone_id
  name    = "_dmarc.${each.key}"
  type    = "TXT"
  ttl     = 1800
  records = ["v=DMARC1; p=${var.dmarc_policy}"]
}

# Cognito sends as this account (email_sending_account = DEVELOPER): only this account's
# pools in this region may use the identity.
resource "aws_sesv2_email_identity_policy" "cognito" {
  email_identity = aws_sesv2_email_identity.mail.email_identity
  policy_name    = "cognito-user-pools"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "CognitoSendsForThisAccountsPools"
      Effect    = "Allow"
      Principal = { Service = "cognito-idp.amazonaws.com" }
      Action    = ["ses:SendEmail", "ses:SendRawEmail"]
      Resource  = aws_sesv2_email_identity.mail.arn
      Condition = {
        StringEquals = { "aws:SourceAccount" = local.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:cognito-idp:${var.aws_region}:${local.account_id}:userpool/*" }
      }
    }]
  })
}
