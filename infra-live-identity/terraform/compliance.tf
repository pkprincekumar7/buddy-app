# Compliance evidence (docs/compliance.md 6, phase 4b): AWS Security Hub with the AWS
# Foundational Security Best Practices standard, and the AWS Config recorder its checks run on.
# Each is one per account and region, so they sit in this stack: it runs in
# every region and is never destroyed by the environment workflows or the scheduler, so the
# findings and Config's record outlive the nightly destroys of dev, sbx and stg.
#
# Env matrix (tfvars):
#   local, dev, sbx — all off (local shares dev's account; dev and sbx for cost, like GuardDuty)
#   stg             — Security Hub and Config
#   prod            — Security Hub and Config
#
# No AWS Audit Manager: it takes no new accounts or regions since 2026-04-30 (compliance.md C-14),
# so SOC 2 and GDPR evidence comes from a compliance tool instead (compliance.md 6, C-134).
#
# Config records the account's global resources (IAM) in us-east-1 only, so they're recorded,
# and checked by Security Hub, once.

locals {
  compliance_bucket = "${local.prefix}-compliance-${local.account_id}-${var.aws_region}"

  # Security Hub's Cognito.1 asks for threat protection in full-function mode. Until a pool has
  # it, the finding is suppressed with the reason: Essentials pools can't have it (stg), and prod
  # starts in audit-only mode for two weeks from the first invitation (compliance.md 6). The rule goes once
  # threat_protection_mode is ENFORCED.
  suppress_cognito_1 = var.enable_security_hub && var.threat_protection_mode != "ENFORCED"
  cognito_1_note = var.user_pool_tier == "ESSENTIALS" ? (
    "Non-production, Essentials by design: threat protection needs Plus (docs/compliance.md 6)."
    ) : (
    "Dated exception: threat protection in ${var.threat_protection_mode} mode for two weeks from the first invitation, then ENFORCED (docs/compliance.md 6)."
  )
  cognito_3_note = "Accepted deviation: 15+ characters with no character-class rules, as NIST SP 800-63B-4 advises (plan decision 9, docs/compliance.md 6)."
}

# --- The evidence bucket: Config's history and snapshots (AWSLogs/).

resource "aws_s3_bucket" "compliance" {
  #checkov:skip=CKV_AWS_144:Cross-region replication would copy the account's configuration record out of its region; versioning protects it in place
  #checkov:skip=CKV_AWS_18:Access logging adds a second bucket for a few writes an hour; CloudTrail records the bucket's API calls
  #checkov:skip=CKV2_AWS_62:Nothing reacts to new objects: Security Hub reads Config through its API
  #checkov:skip=CKV_AWS_145:SSE-S3; a customer-managed key scheduled for deletion would make the evidence unreadable
  count         = var.enable_security_hub ? 1 : 0
  bucket        = local.compliance_bucket
  force_destroy = false
}

resource "aws_s3_bucket_versioning" "compliance" {
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  versioning_configuration {
    status = "Enabled"
  }
}

# Config's files are kept log_retention_days (365 in stg and prod: a SOC 2 Type II period is 3 to
# 12 months, compliance.md 8).
resource "aws_s3_bucket_lifecycle_configuration" "compliance" {
  #checkov:skip=CKV_AWS_300:Incomplete uploads are aborted under AWSLogs/, the only prefix anything writes to (Config)
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  rule {
    id     = "config-history"
    status = "Enabled"

    filter {
      prefix = "AWSLogs/"
    }

    expiration {
      days = var.log_retention_days
    }

    noncurrent_version_expiration {
      noncurrent_days = 30
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }

  depends_on = [aws_s3_bucket_versioning.compliance]
}

#trivy:ignore:AVD-AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "compliance" {
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "compliance" {
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "compliance" {
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_policy" "compliance" {
  count  = var.enable_security_hub ? 1 : 0
  bucket = aws_s3_bucket.compliance[0].id

  # Config's own statements, as its documentation gives them for the service-linked role: it
  # checks the bucket, then writes under AWSLogs/<account>/Config/, for this account only.
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "TlsOnly"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.compliance[0].arn, "${aws_s3_bucket.compliance[0].arn}/*"]
        Condition = { Bool = { "aws:SecureTransport" = "false" } }
      },
      {
        Sid       = "ConfigBucketCheck"
        Effect    = "Allow"
        Principal = { Service = "config.amazonaws.com" }
        Action    = ["s3:GetBucketAcl", "s3:ListBucket"]
        Resource  = aws_s3_bucket.compliance[0].arn
        Condition = { StringEquals = { "aws:SourceAccount" = local.account_id } }
      },
      {
        Sid       = "ConfigDelivery"
        Effect    = "Allow"
        Principal = { Service = "config.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.compliance[0].arn}/AWSLogs/${local.account_id}/Config/*"
        Condition = { StringEquals = { "aws:SourceAccount" = local.account_id, "s3:x-amz-acl" = "bucket-owner-full-control" } }
      },
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.compliance]
}

# --- AWS Config
#
# The recorder uses Config's service-linked role, as Security Hub's Config.1 control asks. The
# role is account-wide and this stack's regions apply in parallel, so no run creates it: it's
# made once per account (docs/environments.md section 4), and a plan stops here until it exists.
# With that role, Config delivers to the bucket as the service, so the bucket policy grants it.

data "aws_iam_role" "config" {
  count = var.enable_security_hub ? 1 : 0
  name  = "AWSServiceRoleForConfig"
}

resource "aws_config_configuration_recorder" "main" {
  #checkov:skip=CKV2_AWS_48:Every supported type is recorded; the global ones (IAM) only by us-east-1's recorder, so they're recorded once per account, not three times
  count    = var.enable_security_hub ? 1 : 0
  name     = "${local.prefix}-config"
  role_arn = data.aws_iam_role.config[0].arn

  recording_group {
    all_supported                 = true
    include_global_resource_types = var.aws_region == "us-east-1"
  }

  recording_mode {
    recording_frequency = "CONTINUOUS"
  }
}

resource "aws_config_delivery_channel" "main" {
  count          = var.enable_security_hub ? 1 : 0
  name           = "${local.prefix}-config"
  s3_bucket_name = aws_s3_bucket.compliance[0].bucket

  snapshot_delivery_properties {
    delivery_frequency = "TwentyFour_Hours"
  }

  depends_on = [aws_config_configuration_recorder.main, aws_s3_bucket_policy.compliance]
}

resource "aws_config_configuration_recorder_status" "main" {
  count      = var.enable_security_hub ? 1 : 0
  name       = aws_config_configuration_recorder.main[0].name
  is_enabled = true

  depends_on = [aws_config_delivery_channel.main]
}

# --- AWS Security Hub

resource "aws_securityhub_account" "main" {
  count                     = var.enable_security_hub ? 1 : 0
  enable_default_standards  = false
  control_finding_generator = "SECURITY_CONTROL"
  auto_enable_controls      = true
}

resource "aws_securityhub_standards_subscription" "fsbp" {
  count         = var.enable_security_hub ? 1 : 0
  standards_arn = "arn:aws:securityhub:${var.aws_region}::standards/aws-foundational-security-best-practices/v/1.0.0"

  depends_on = [aws_securityhub_account.main, aws_config_configuration_recorder_status.main]
}

# A suppression is a rule here, with its reason in the note, never a change made in the console
# (docs/compliance-runbooks.md, "Security Hub findings").
resource "aws_securityhub_automation_rule" "cognito_1" {
  count       = local.suppress_cognito_1 ? 1 : 0
  rule_name   = "${local.prefix}-cognito-1-threat-protection"
  description = local.cognito_1_note
  rule_order  = 1
  rule_status = "ENABLED"

  criteria {
    compliance_security_control_id {
      comparison = "EQUALS"
      value      = "Cognito.1"
    }
    aws_account_id {
      comparison = "EQUALS"
      value      = local.account_id
    }
  }

  actions {
    type = "FINDING_FIELDS_UPDATE"

    finding_fields_update {
      note {
        text       = local.cognito_1_note
        updated_by = "terraform: infra-live-identity"
      }
      workflow {
        status = "SUPPRESSED"
      }
    }
  }

  depends_on = [aws_securityhub_account.main]
}

# Cognito.3 asks for every character class (its default parameters). The pools follow NIST SP
# 800-63B-4 instead: 15+ characters and no composition rules (modules/cognito/main.tf, plan
# decision 9), so the finding is an accepted deviation, kept for as long as the policy is. The
# control's parameters could say so instead, but the provider can't set them without AWS
# Organizations' central configuration, and this project changes AWS only through Terraform.
resource "aws_securityhub_automation_rule" "cognito_3" {
  count       = var.enable_security_hub ? 1 : 0
  rule_name   = "${local.prefix}-cognito-3-password-policy"
  description = local.cognito_3_note
  rule_order  = 2
  rule_status = "ENABLED"

  criteria {
    compliance_security_control_id {
      comparison = "EQUALS"
      value      = "Cognito.3"
    }
    aws_account_id {
      comparison = "EQUALS"
      value      = local.account_id
    }
  }

  actions {
    type = "FINDING_FIELDS_UPDATE"

    finding_fields_update {
      note {
        text       = local.cognito_3_note
        updated_by = "terraform: infra-live-identity"
      }
      workflow {
        status = "SUPPRESSED"
      }
    }
  }

  depends_on = [aws_securityhub_account.main]
}
