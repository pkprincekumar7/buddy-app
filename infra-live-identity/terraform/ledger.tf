# The region's deletion ledger (docs/cognito-auth-plan.md 4.9): one object per account
# deletion, holding only the uid, the location and the time, written by the users service.
# A restored Atlas backup brings back users deleted since it was taken; the ledger is what
# survives the restore, and users.replay_deletions replays it.
#
# Object Lock in governance mode keeps every entry for deletion_ledger_retention_days (at
# least the oldest Atlas backup). force_destroy is off and prevent_destroy is on, so no
# destroy removes the bucket while it holds entries; destroying an environment for good
# empties it with s3:BypassGovernanceRetention first (6.2).

resource "aws_s3_bucket" "deletion_ledger" {
  #checkov:skip=CKV_AWS_144:Cross-region replication would copy the entries out of the location's region (2.1); Object Lock and versioning protect them in place
  #checkov:skip=CKV_AWS_18:Access logging adds a second bucket for a few writes a day; CloudTrail records the bucket's API calls
  #checkov:skip=CKV2_AWS_62:Nothing reacts to new entries: users.replay_deletions reads them on demand
  #checkov:skip=CKV2_AWS_61:Entries are kept by Object Lock for the retention period; a lifecycle rule would only add an expiry later
  #checkov:skip=CKV_AWS_145:SSE-S3; the entries hold a random uid, a location and a time, no personal data
  bucket        = "${local.prefix}-deletion-ledger-${local.account_id}-${var.aws_region}"
  force_destroy = false

  object_lock_enabled = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_object_lock_configuration" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  rule {
    default_retention {
      mode = "GOVERNANCE"
      days = var.deletion_ledger_retention_days
    }
  }

  depends_on = [aws_s3_bucket_versioning.deletion_ledger]
}

# SSE-S3, not a customer-managed key: the entries hold a random uid, a location and a time, no
# personal data, and a key scheduled for deletion would make locked entries unreadable.
#trivy:ignore:AVD-AWS-0132
resource "aws_s3_bucket_server_side_encryption_configuration" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_policy" "deletion_ledger" {
  bucket = aws_s3_bucket.deletion_ledger.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "TlsOnly"
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [aws_s3_bucket.deletion_ledger.arn, "${aws_s3_bucket.deletion_ledger.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })

  depends_on = [aws_s3_bucket_public_access_block.deletion_ledger]
}
