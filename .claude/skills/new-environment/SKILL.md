---
name: new-environment
description: Guide adding a new Superpower environment (such as qa or perf) or setting up an existing environment name (dev, sbx, stg, prod) in a fresh AWS account. It asks what's needed, checks the naming and CIDR rules, makes the code changes for a new name, and gives the person the account, GitHub, Atlas and first-apply steps to do themselves.
---

# /new-environment

This skill walks through `docs/environments.md` for one environment. That doc is the source of
truth, so read the sections named below rather than relying on this file. For stg the step-by-step
first deploy, with its review checks, is `docs/stg-first-deploy.md`.

```
/new-environment [env-name]
```

## What this skill does and doesn't do

- **Does:** asks the questions, checks the rules, edits the repo for a new environment name
  (workflows, Terraform, scripts, tests), writes the tfvars, runs the narrow checks, and writes a
  checklist of what the person has to do outside the repo.
- **Doesn't:** create AWS resources, Atlas projects or GitHub Environments. It doesn't set
  variables or secrets, dispatch workflows, commit or push. Hand each of those to the person as a
  step or a command for them to run. Never generate, print or store a secret value. Say how to
  make it (`openssl rand -hex 32`, the provider's console) and where it goes. There's no JWT key
  to make: each environment's Cognito pools sign the tokens (`docs/cognito-auth-plan.md` 5).

## 1. Understand the environment

Ask only what isn't already clear (one message, not one question at a time):

1. **Name**: a new name (`qa`, `perf`, `uat` …) or an existing one (`dev`, `sbx`, `stg`,
   `prod`) in a new account? An existing name needs no code changes, so skip step 3.
2. **Like which environment?** Cheap like `dev` (M0 Atlas, small tasks, alarms off) or prod-like
   like `stg` (M10 with PrivateLink, alarms, GuardDuty, WAF).
3. **AWS account**: its own (the model), or shared with another environment? If shared, which
   one? Section 5's once-per-account rules and quota sums then apply.
4. **Backend regions**: any of `ap-south-1`, `eu-west-1`, `us-east-1`. An environment in
   `shared/routing.json`'s `served_from` (stg, prod) runs in `ap-south-1` only.
5. **Promotion paths**: which environments it promotes from and to (for example `dev→qa`,
   `qa→stg`).
6. **Nightly start/stop schedule**: yes or no. It's never available for prod.
7. **Mobile builds**: whether it needs the Android APK and iOS IPA workflows.

## 2. Check the rules before changing anything

Work these out and show the results. Stop and say so if one fails.

- **Name** (`docs/environments.md` §2): lowercase letters and digits, short, and
  `len(APP_NAME) + len(env) <= 15`, where `APP_NAME` is `superpower` unless the person says
  otherwise. Only the literal `prod` gets prod behaviour.
- **CIDRs** (§3.3, `vpc_cidrs`): pick the next free base. Read the bases in use from every
  `infra-live-backend/terraform/tfvars/*.tfvars`, don't trust the doc's list. Then give the new
  environment `10.<b>.0.0/16`, `10.<b+1>.0.0/16` and `10.<b+2>.0.0/16` for ap-south-1, eu-west-1
  and us-east-1. List all three regions even if only one is deployed.
- **MongoDB connection budget**: `mongodb_connection_budget` is required. Take it from the Atlas
  tier (M0 500, M10 1500 …, 70% headroom), split across the regions that share the cluster
  (§3.3 table). Where each region has its own cluster (option B) and one is a different tier,
  give that region its own values in `region_capacity`.
- **Shared account**: at most one environment with `enable_guardduty = true`, and the quota sums
  (Elastic IPs, VPCs, Fargate vCPU, CloudTrail trails) must fit (§5).

## 3. Code changes for a new name

Skip this step for an existing name. Otherwise make every change in `docs/environments.md` §3.
CI fails on any list that's missing the name, so do all of them:

- **§3.1 workflow choice lists**: every file in the table, including both promote workflows'
  `source_env`, `target_env` and the `Validate promotion direction` allow-list. Add one `elif`
  per path from question 5 and update the error message. Leave out `build-android-apk.yml` and
  `build-ios-ipa.yml` if question 7 was no.
- **§3.2 Terraform**: the `variable "environment"` validation in the five stacks (identity included). The scheduler
  gets the name only if it isn't `prod`.
- **§3.3 tfvars**: `tfvars/<env>.tfvars` for each stack, copied from the environment chosen in
  question 2. Set the values from step 2, and go through the backend and edge settings tables in §3.3.
  There's no scheduler tfvars for prod.
- **§3.4 other lists**: `scripts/workflow-inputs.sh` `check_environment` and its test case in
  `scripts/workflow-inputs.test.sh`, `AppEnv` in `backend/common/settings_base.py`
  (`STRICT_ENVS` too if real users reach it), the `environments` default in
  `terraform-drift.yml`, `tests/envs/<env>.tftest.hcl` for each stack, and the
  `for env in dev sbx stg prod` loops in `check.yml` and `check.sh`.
  `scripts/sync-routing.mjs` changes only if the environment goes into `served_from`.

Follow `modules/CLAUDE.md` and `.github/CLAUDE.md` while editing. Then run `terraform fmt
-recursive` on the changed stacks and the narrow checks: `./check.sh terraform scripts` (plus
`backend-lint` if `settings_base.py` changed). Don't run the full `./check.sh` unless asked.
Leave the changes uncommitted.

## 4. Write the setup checklist

Write `docs/env-<env>-setup.md` only if the person wants it kept in the repo. Otherwise put it in
the reply. Base it on `docs/environments.md` §9 and fill in this environment's actual values: the
hostnames from §1 (`<SUBDOMAIN>-<env>.<DOMAIN_NAME>`, internal per region), the regions, the
bucket names to create and the Atlas tier. Group it the same way as §9:

1. **AWS account, once** (§4): OIDC provider, a deploy role trusting only
   `repo:<owner>/buddy-app:environment:<env>`, the state bucket, quotas, and
   `ecr_pull_account_ids` in each promotion source's backend tfvars (§4 step 5). That last one
   is a code change, so make it in step 3. If the environment sets `enable_security_hub` (stg- or
   prod-like), also AWS Config's service-linked role (§4 step 6), before its identity stack.
   And an A record on `DOMAIN_NAME` itself if it has none (§4 step 7), before the identity
   stack's first apply, or its Cognito domains fail.
2. **Per environment** (§5): the hosted zone and ACM certificates in this account, and its own
   buckets (assets, SPA, uploads and regional logging per region, global logging if needed),
   each with Block Public Access on and no policy of your own.
3. **GitHub Environment `<env>`** (§6): list each variable and secret by name with where its
   value comes from. Add the conditional ones that apply (Atlas PrivateLink for prod-like,
   `OPS_EMAIL` if alarms are on, `GIT_ACTIONS_PAT` if scheduled, iOS if question 7 was yes).
4. **Outside AWS** (§7): the Google OAuth origin, and the Atlas project `<APP_NAME>-<env>` with
   one user per service but `shared` (`readWrite` plus `collMod`), PrivateLink or the NAT IP
   list.
5. **Identity stack first** (`docs/cognito-auth-plan.md` 6.5): `terraform-live-identity` with
   `plan`, then `apply`, in the backend regions at least (dev and sbx), or in any one region
   (stg and prod, served from `ap-south-1`); more regions can follow one at a time
   (`docs/regions.md`). The edge and backend read only the live locations' pools, those whose
   region's identity stack is applied (`infra-live-edge/terraform/identity.tf`,
   `check_identity_live` in `scripts/workflow-inputs.sh`). Prod: after the same commit was
   applied to stg. Its SSM parameters are what the backend's apply reads (the pools, app
   clients and deletion ledgers), so `terraform-live-all` stops while no location is live or a
   backend region's identity stack is missing (dev and sbx). Set `COGNITO_GOOGLE_CLIENT_ID` and `COGNITO_GOOGLE_CLIENT_SECRET` before it for
   Google sign-in. The first user is invited with the Invite User workflow
   (`.github/workflows/invite-user.yml`, which runs `python -m users.invite`) once the backend
   runs (`docs/infra-operations.md`). In stg and prod, also
   request SES production access in each region; the workflow warns until it's granted.
6. **First provisioning** (§8): `terraform-live-all` with `plan`, then `apply`, the **full**
   `backend_regions` (from question 4; the default is only `ap-south-1`), `bootstrap_region =
   auto` unless the person names one, and `deploy = true` (prod: apply only, then promote from stg, after the same commit was applied
   to stg). Edge and frontend show *Partial plan* until the stack before them is applied. For
   dev or sbx tiers, add the NAT IPs to Atlas after each backend apply
   (`docs/infra-operations.md`, "After every apply").
7. **First user** (`docs/infra-operations.md`, "Inviting users to an environment"), then
   `curl https://<host>/api/health`.
8. **Schedule** (question 6): `terraform-live-scheduler` with `action = plan`, then `apply`,
   `schedule_enabled = true` and the **full** `target_aws_regions` (the default is only
   `ap-south-1`).

## 5. Finish

Summarise:
- the files changed and the check results, and that nothing is committed
- the checklist, or where it was written
- anything still open: a value the person must decide, or a quota to raise before the first apply
