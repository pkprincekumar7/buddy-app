# infra-live-edge — CloudFront, WAF, DNS, Lambda@Edge

@../modules/CLAUDE.md

## This stack

- **There is one distribution and one state per environment, in `us-east-1`.** The edge stack
  always gets the environment's **full** backend region list (`backend_regions`) and reads each
  region's `alb_internal_fqdn` from SSM. One `/api/*` origin is created per region.
- **The Lambda@Edge source is `functions/`.** `jwt-validator-lambda.js.tpl` is rendered with
  `templatefile()` (the JWT public keys go in there, so rotation needs no code edit), and
  `spa-rewrite.js` handles SPA routes. Each has a `*.test.js` (`node --test`, run by `./check.sh
  scripts` and `check.yml`'s `lambda-edge-test`). Change the test with the function.
- **Response headers, CORS included, come only from `response_headers.tf`.** Don't set them
  anywhere else (ALB, nginx, the app).
- **WAF exists only in stg and prod, and WAF logging only in prod** (`waf.tf`, `waf_logging.tf`).
  Both are switched by tfvars flags (`enable_waf`, `enable_waf_logging`), not by checking the environment name.
- **Applies are slow** (CloudFront and Lambda@Edge, 90-minute job timeout). The
  `time_sleep` in `lambda_edge.tf` waits for AWS to delete the function's replicas on destroy.
  Keep it.
- **The buckets are looked up, not created** (`data.tf`: `spa_bucket_name`,
  `assets_bucket_name`). They're made once per account (`docs/environments.md` §4).
- **Some skills describe what is inside this stack's files, and the skill path check can't see
  that.** It only checks that the files they name exist. Renaming or reshaping one of these means
  fixing those skills by hand, in the same change: the `backend_regions` input
  (`restart-environment`, `destroy-environment`), the WAF geo block's `country_not_supported`
  403 (`diagnose-incident`), the origin-verify header (`diagnose-incident`, `rotate-secret`), how the JWT public keys
  reach the Lambda@Edge validator (`rotate-secret`, `diagnose-incident`), the alarms in
  `alarms.tf` (`diagnose-incident`), and `waf.tf` and `response_headers.tf` as the files a new
  backend service may change (`add-backend-service`).
- **The edge destroy refuses while the frontend state still has resources.** The frontend goes
  first.
