# infra-live-frontend — S3 bucket policy for the web app

@../modules/CLAUDE.md

## This stack

- **The stack is small on purpose.** The SPA bucket (`SPA_BUCKET_NAME`) is created once per
  account, outside Terraform (`docs/environments.md` §4), and the distribution belongs to
  `infra-live-edge`. This stack reads `cloudfront_arn` and `s3_bucket_name` from SSM
  (`ssm_read.tf`) and owns only the bucket policy (`s3_policy.tf`). It is applied after edge and
  destroyed before it.
- **The policy replaces the bucket's whole policy** and trusts only this environment's
  distribution, so a bucket is never shared between environments. Its precondition checks that
  the bucket name matches what edge wrote to SSM.
- **Uploading the built app is a workflow's job**, not this stack's: `deploy-live-frontend`,
  `promote-live-frontend` and `rollback-live-frontend`, with `scripts/frontend-publish.sh`. The
  `deployed_git_sha` parameter is written by those workflows, not by Terraform.
- **Some skills describe how the web app is published, and the skill path check can't see
  that.** It only checks that the files and workflows they name exist. Changing one of these means
  fixing those skills by hand, in the same change: the saved releases and what
  `rollback-live-frontend` does with them (`rollback-release`; `RELEASES_KEPT` in
  `scripts/frontend-publish.sh` sets how many are kept), the `deployed_git_sha` parameter's path, `/{app}/{env}/edge/…`
  (`rollback-release`, `destroy-environment`), and promote from stg as the way back after a
  restart (`restart-environment`).
- **Keep the bucket private.** Only the CloudFront distribution (OAC) reads it, and a policy
  change must not widen that.
