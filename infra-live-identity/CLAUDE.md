# infra-live-identity — Amazon Cognito user pools

@../modules/CLAUDE.md

## This stack

- **The long-lived identity stack** (`docs/cognito-auth-plan.md` 6.1, 6.2): one run per
  environment and region, with a user pool (`modules/cognito`) for each of the region's
  locations in `shared/routing.json`, the region's two triggers (`triggers.tf`), SES
  (`ses.tf`), the deletion ledger (`ledger.tf`), the SSM hand-off (`ssm_write.tf`) and the
  compliance evidence (`compliance.tf`).
- **Five environments: `local`, dev, sbx, stg and prod.** `local` is the local stack's pools
  (mode 2, `docker-compose.cognito.yml`), in dev's AWS account and ap-south-1 only, with only the
  `local` client (localhost and the mobile app's URLs) and the `superpower-local-developer` role
  the laptop assumes (`iam.tf`: the local pools, ledger and SSM parameters only); its
  workflow runs use dev's GitHub environment. Every other environment can have all three regions, applied one at a time: a location is
  live once its region's stack is applied, and the full stack reads only the live locations'
  pools (`docs/regions.md`).
- **Never destroyed by the environment workflows or the scheduler.** The pools and the ledger
  bucket have `prevent_destroy`, and the pools deletion protection: destroying a pool deletes
  every account in it, and the credentials can't be restored (6.2). Destroying an environment
  for good is a separate, manual sequence (6.2), never a workflow default.
- **Applied before the full stack** (6.5): `terraform-live-all.yml` stops when a region's
  `/{app}/{env}/identity/{region}/deletion_ledger_bucket` parameter is missing.
- **The triggers' code is `modules/cognito/functions/`**, with its tests
  (`test_pre_signup.py`, `test_pre_token.py`, `./check.sh scripts`). Pre token generation runs
  on every token, so it stays a copy of two attributes (`uid`, `onboarded`): a failure stops
  every sign-in and refresh in the region (section 10). Its errors and throttles alarm in stg
  and prod (`alarms.tf`, `enable_alarms`), emailing `OPS_EMAIL` through the region's alert topic.
- **`custom:uid` and `custom:onboarded` are permanent.** Custom attributes can't be changed or
  removed once added; never edit their schema in `modules/cognito/main.tf` (4.8, 5.3).
- **The tests plan, never apply** (`command = plan` with `override_during = plan` mocks): the
  test's clean-up would trip `prevent_destroy`.
- **WAF (`waf.tf`, stg and prod):** one web ACL per region on every pool, in Count mode until
  `waf_block` is set true after stg's flows are checked against its log (6.1). Known bad inputs
  always blocks. Never rate-limit the token requests per IP: the web app's come from Lambda@Edge.
- **SES production access** is a request to AWS in each stg and prod region, not Terraform; the
  workflow warns while a region is still in the sandbox.
- **Compliance evidence (`compliance.tf`, `docs/compliance.md` 6):** Security Hub (the AWS
  Foundational Security Best Practices standard) and the AWS Config recorder in stg and prod
  (`enable_security_hub`); no Audit Manager, which takes no new accounts (compliance.md C-14).
  Each is one per account and region, which is why they're here, and why `local` (in dev's
  account) never has them. Config records the global resources (IAM) in us-east-1 only. A
  Security Hub finding is suppressed only by an automation rule in that file, with its reason in
  the note (Cognito.1 while threat protection isn't ENFORCED; Cognito.3, for the NIST password
  policy), never in the console (`docs/compliance-runbooks.md`).
- **No replicas or failover for now** (decision 5, 2026-12-28): every pool is in one region.
  Replication needs a multi-Region customer-managed key on the pool, which the aws provider can't
  set yet (hashicorp/terraform-provider-aws#48670); decide again once it can.
