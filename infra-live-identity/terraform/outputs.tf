output "user_pools" {
  description = "This region's pools, by location: ID, issuer, managed login domain and client IDs."
  value = { for l, p in module.pool : l => {
    user_pool_id = p.user_pool_id
    issuer       = p.issuer
    domain       = p.domain
    client_ids   = p.client_ids
  } }
}

output "deletion_ledger_bucket" {
  description = "This region's deletion ledger bucket (4.9)."
  value       = aws_s3_bucket.deletion_ledger.bucket
}

output "ses_dkim_status" {
  description = "Whether SES has verified the mail domain's DKIM records yet (the pools can send only once it has)."
  value       = aws_sesv2_email_identity.mail.dkim_signing_attributes[0].status
}

output "local_developer_role_arn" {
  description = "local only: the role the local stack's mode 2 assumes (iam.tf); null elsewhere."
  value       = one(aws_iam_role.local_developer[*].arn)
}
