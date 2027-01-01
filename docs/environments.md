# Environments — adding and setting up an environment

How to add an environment (`dev`, `qa`, `stg`, `perf`, `sbx`, `prod`, …) so it never conflicts
with the others, no matter how environments are spread across AWS accounts and regions.

Read this top to bottom the first time. Afterwards, [Checklist](#9-checklist) is enough.

**The Claude skills (`.claude/skills/`) follow this doc by section number.** `new-environment`
walks §1–§9 step by step (§3.1–§3.4 for the code changes, "§4 step 5" for promoting images), and
`destroy-environment` undoes §3 and §4–§7 in reverse. `scale-service` and `add-backend-service` use
§2, §3.3 and §5. `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails if this
file moves, but it doesn't check section numbers or what a section says. So when you renumber,
reorder or change a step, fix the skills in the same change:
`grep -rn "environments.md" .claude/skills` (and then their `§` references).

---

## 1. The model

| Concept | What it means here |
|---|---|
| **Environment** | One isolated copy of the whole stack (backend, worker, Redis, edge, frontend). Named by a short lowercase id: `dev`, `qa`, `prod`, … |
| **GitHub Environment** | One per environment (Settings → Environments), holding that environment's secrets. Every job that touches AWS binds to it, so it only ever sees its own secrets. |
| **AWS account** | **One account per environment** is the model: `dev`, `sbx`, `stg` and `prod` each in its own account, so account-wide services (GuardDuty, CloudTrail) and quotas belong to exactly one environment, and destroying one environment never touches another. Environments *can* share an account; section 5 lists what that needs. Each environment talks only to the account its `ROLE_ARN` belongs to. |
| **Regions** | The backend runs as an independent stack per region (`ap-south-1`, `eu-west-1`, `us-east-1` — any subset, except for an environment in `shared/routing.json`'s `served_from`: stg and prod run in `ap-south-1` only, and Terraform refuses another region, DEC-01). Edge (CloudFront, WAF, DNS, Lambda@Edge), frontend hosting and the scheduler always live in `us-east-1`. |

Everything Terraform creates is named from `APP_NAME` + environment (+ region where AWS names
are account-global), and every Terraform state file and SSM parameter path includes them too:

| Item | Pattern |
|---|---|
| Terraform state | `terraform-state-files/<APP_NAME>/<env>/<stack>/<region>/terraform.tfstate` |
| SSM hand-off parameters (always in `us-east-1`) | `/<APP_NAME>/<env>/backend/<region>/…`, `/<APP_NAME>/<env>/edge/…` |
| ECS / ECR / ALB / Redis | `<APP_NAME>-backend-…-<env>` (task families `<APP_NAME>-<runtime>-<env>`), one ECR repo per service, `<APP_NAME>/<env>/<service>` |
| MongoDB | **Its own Atlas project and cluster** (`<APP_NAME>-<env>`, e.g. `superpower-sbx`); in it, one database per service, named after the service (`users`, `children`, …), and one user per service (`<APP_NAME>-<env>-<service>`) |
| Custom CloudWatch metrics | namespace `Superpower/<service>` (the literal `Superpower`, not `APP_NAME`), dimension `Environment=<env>` |

The database names are the **same in every environment** (the service's name, `MONGODB_DB_NAME`), so two environments on one cluster would share data: each environment needs its own Atlas project and cluster.

So two environments never collide on anything Terraform names — **as long as the rules in
[section 5](#5-rules-that-prevent-conflicts) are followed** for the things Terraform does *not*
create (buckets, hosted zones, certificates) and the few things AWS allows only once per account.

### Hostnames

`prod` is the only environment name without a suffix:

| | `prod` | any other environment (e.g. `qa`) |
|---|---|---|
| Public site (CloudFront) | `<SUBDOMAIN>.<DOMAIN_NAME>` | `<SUBDOMAIN>-qa.<DOMAIN_NAME>` |
| Internal backend ALB (one per region) | `<SUBDOMAIN>-internal-<region>.<DOMAIN_NAME>` | `<SUBDOMAIN>-internal-qa-<region>.<DOMAIN_NAME>` |

Example with `SUBDOMAIN=superpower`, `DOMAIN_NAME=example.com`, environment `qa`:
`superpower-qa.example.com` and `superpower-internal-qa-ap-south-1.example.com`.

---

## 2. Naming rules for a new environment

- Environment id: lowercase letters/digits, short (`qa`, `perf`, `uat`).
- `APP_NAME`: lowercase letters, digits and hyphens.
- **`APP_NAME` + environment id together must be at most 15 characters.** The longest AWS name
  is a target group, `<APP_NAME>-<service>-<env>-xxxx` (a 4-character hash, see `modules/alb`),
  with the longest service key, `onboarding`, and target group names have a 32-character limit.
  Terraform refuses a longer one at plan time. (`superpower` + `perf` = 14 ✓.)
- Only the literal name `prod` gets prod behaviour (bare hostname, no nightly-destroy schedule).
  Any other name is treated as non-prod.

---

## 3. Code changes to add a new environment name

`dev`, `sbx`, `stg` and `prod` already exist. For a new name (example: `qa`):

### 3.1 Workflow choice lists

Add `- qa` to the `environment` choice options in:

| File | Inputs to update |
|---|---|
| `.github/workflows/terraform-live-all.yml` | `environment` |
| `.github/workflows/terraform-live-backend.yml` | `environment` |
| `.github/workflows/terraform-live-edge.yml` | `environment` |
| `.github/workflows/terraform-live-frontend.yml` | `environment` |
| `.github/workflows/terraform-live-scheduler.yml` | `environment` |
| `.github/workflows/terraform-live-identity.yml` | `environment` (it also has `local`, the identity stack's extra environment) |
| `.github/workflows/deploy-live-backend.yml` | `environment` |
| `.github/workflows/deploy-live-frontend.yml` | `environment` |
| `.github/workflows/restart-live-backend.yml` | `environment` |
| `.github/workflows/invite-user.yml` | `environment` |
| `.github/workflows/build-android-apk.yml` | `environment` |
| `.github/workflows/build-ios-ipa.yml` | `environment` |
| `.github/workflows/promote-live-backend.yml` | `source_env`, `target_env` **and** the allowed paths in the `Validate promotion direction` step |
| `.github/workflows/promote-live-frontend.yml` | `source_env`, `target_env` **and** the allowed paths in the `Validate promotion direction` step |
| `.github/workflows/rollback-live-frontend.yml` | `environment` |

Promotion paths are an explicit allow-list (today: `dev↔sbx`, `dev→stg`, `sbx→stg`, `stg→prod`).
Add an `elif` for each new path you want, e.g. `dev→qa` and `qa→stg`, and update the error message.

### 3.2 Terraform environment validation

Add `"qa"` to the `contains([...], var.environment)` list of `variable "environment"` in:

- `infra-live-backend/terraform/variables.tf`
- `infra-live-edge/terraform/variables.tf`
- `infra-live-frontend/terraform/variables.tf`
- `infra-live-scheduler/terraform/variables.tf`
- `infra-live-identity/terraform/variables.tf`

### 3.3 tfvars — one file per stack

Copy the closest existing environment and adjust:

| New file | Start from |
|---|---|
| `infra-live-backend/terraform/tfvars/qa.tfvars` | `dev.tfvars` (cheap) or `stg.tfvars` (prod-like) |
| `infra-live-edge/terraform/tfvars/qa.tfvars` | same choice |
| `infra-live-frontend/terraform/tfvars/qa.tfvars` | any (no per-env values today) |
| `infra-live-scheduler/terraform/tfvars/qa.tfvars` | any (schedule times / timezone) |
| `infra-live-identity/terraform/tfvars/qa.tfvars` | `dev.tfvars` (Essentials, no WAF, no Security Hub) or `stg.tfvars` (WAF, 365-day logs, Security Hub and Config: `enable_security_hub`) |

Settings that matter (backend):

| Setting | Notes |
|---|---|
| `vpc_cidrs` | A map with one `/16` **per region** for this environment, listing all three regions even if not deployed yet, so each block is reserved. Pattern: `10.<base>`, `10.<base+1>`, `10.<base+2>` for ap-south-1, eu-west-1, us-east-1 (existing bases: dev `2`, stg `12`, prod `22`, sbx `32`), e.g. qa `10.42`/`10.43`/`10.44`. Every (environment, region) pair must be unique so VPCs can be peered later (NET-01). Values must be `10.x.0.0/16`; Terraform checks the shape and per-environment uniqueness. Subnets are derived in `modules/network` (public `/24` ×3, private `/20` ×3), not configured. |
| `nat_gateway_count` | 1–3. Each NAT uses one Elastic IP — counts toward the account's per-region EIP quota (section 5). |
| `elasticache_node_type`, `elasticache_replica_count`, `elasticache_multi_az` | `multi_az = true` needs `replica_count >= 1`. |
| `runtime_sizes` | CPU, memory, desired count and the autoscaling range for each of the four tiers (`http`, `worker`, `generating-worker`, `collector`); every one of the 16 runtimes uses one tier (`services.tf`). All of them count toward the account's Fargate vCPU quota (section 5). dev/sbx run every tier at 256 / 512 × 1; prod runs one task per worker. |
| `mongodb_max_pool_size` | MongoDB connections per task (default 5). |
| `mongodb_connection_budget` | **Required.** The MongoDB connections this region's tasks may open: the Atlas cluster's limit (M0 500, M10 1500, M20/M30 3000), split between the regions sharing the cluster. The plan fails when every Mongo runtime at its peak (`max_capacity`, or a deploy's surge if larger) × (`mongodb_max_pool_size` + 6 monitoring connections) would exceed it (TF-03). Keep the peak at or under 70% of the limit, for headroom (DB-01). Today: 500 in dev and sbx (M0), 1050 in stg (70% of M10, peak 836), 1050 in prod (70% of M10, peak 1023; its `max_capacity` values are set to fit). |
| `region_capacity` | Optional, empty by default. Per region, in place of the environment's `mongodb_connection_budget`, `mongodb_max_pool_size` and any tier's `max_capacity` ([cognito-auth-plan.md](cognito-auth-plan.md) 2.3, option B: each region its own Atlas cluster, sized on its own). A region without an entry, and whatever an entry leaves out, uses the environment's values. Set it when a region's cluster is a different tier from the others, for example `{ "ap-south-1" = { mongodb_connection_budget = 2100 } }` for an M20 there. |
| `worker_spot` | Workers' share of Fargate Spot: `on_demand_base` tasks on demand, then `spot_weight` Spot tasks per further on-demand one (default 1 and 3). `spot_weight = 0` runs them on demand only. HTTP services and the collector always run on demand (TF-03). |
| `service-token-versions.json` | Not a variable: one file in `infra-live-backend/terraform/`, shared by every environment (a bump rotates that service's keys in each environment at its next apply), `{service: version}` (default 1 each), read by Terraform and by `scripts/service-token-keys.sh`. Bump a service's version to rotate its service-token key pair (SEC-01; `docs/infra-operations.md`). |
| `enable_guardduty` | GuardDuty in this region, created and destroyed with the environment (on in stg and prod, off in dev and sbx for cost). With one account per environment, any environment may turn it on; in a shared account, see section 5. |
| `enable_cloudtrail`, `enable_alb_access_logs` | Write to that region's `REGIONAL_LOGGING_BUCKET_NAMES` entry. |
| `enable_basic_alarms`, `enable_all_alarms`, `enable_dashboard`, `xray_default_sampling_rate` | Observability level, and the share of ordinary traces the collector keeps (errors and slow traces are always kept). |
| `enable_ops_email` | `true` requires the `OPS_EMAIL` variable. |
| `enable_api_canary` | A Synthetics canary per region calling its ALB's `/api/health` every 5 minutes, with an alarm (`canary.tf`, OBS-01). About $10.50 a month per region. Needs that region's `REGIONAL_LOGGING_BUCKET_NAMES` entry (its artifacts go under `canary/`). On in stg and prod. |
| `enable_execute_command` | ECS Exec shell access (keep `false` for prod-like data). |

Settings that matter (edge):

| Setting | Notes |
|---|---|
| `enable_guardduty` | The `us-east-1` detector; set it as the backend's. |
| `enable_cloudtrail` | Needs `GLOBAL_LOGGING_BUCKET_NAME`. |
| `enable_waf`, `enable_waf_logging` | `enable_waf_logging` needs `enable_waf` and `GLOBAL_LOGGING_BUCKET_NAME`. |
| `waf_log_retention_days` | Days WAF logs stay in the global logging bucket before S3 deletes them (default 90, SEC-02; 365 in prod, `docs/compliance.md` C-30). The edge stack owns that bucket's whole lifecycle configuration: put any other rule (say, for `cloudtrail/`) there, not in the console. |
| `enable_cloudfront_logging`, `cloudfront_log_retention_days` | CloudFront standard logs (v2) as JSON to the global logging bucket under `cloudfront-logs/`, deleted after `cloudfront_log_retention_days` (default 90, 365 in prod; OBS-01). Needs `GLOBAL_LOGGING_BUCKET_NAME`. On in prod. |
| `log_retention_days` | Required. The retention the daily sweeper (`log_retention.tf`) gives the Lambda@Edge and API canary log groups AWS creates with none; set it as the backend's `log_retention_days` (7 dev/sbx, 30 stg, 365 prod). |
| `cloudfront_price_class` | `PriceClass_100` (cheap) or `PriceClass_All`. |

Run `terraform fmt -recursive` and commit.

### 3.4 Other lists of environment names

These hard-code `dev`, `sbx`, `stg` and `prod` too; a new name fails until it's added:

| File | What to change |
|---|---|
| `scripts/workflow-inputs.sh` | `check_environment`, which every workflow's validate job calls, and `check_identity_environment` (the identity workflow's, with `local`); and `scripts/workflow-inputs.test.sh`, which checks that `qa` is refused |
| `backend/common/settings_base.py` | `AppEnv` (the tasks' `APP_ENV` is the environment: an unknown one fails settings validation at startup); `STRICT_ENVS` if it's one real users reach |
| `.github/workflows/terraform-drift.yml` | the `environments` default and description, so the daily drift check covers it |
| `infra-live-*/terraform/tests/envs/<env>.tftest.hcl`, `check.yml` and `check.sh` | a test file per stack, and the `for env in dev sbx stg prod` loops that run them |
| `scripts/sync-routing.mjs` | `ENVIRONMENTS`, only if the environment goes into `shared/routing.json`'s `served_from` |

---

## 4. Per-account AWS setup (once per account)

Do this once in every AWS account that hosts at least one environment.

1. **GitHub OIDC identity provider** — IAM → Identity providers → Add provider:
   Provider URL `https://token.actions.githubusercontent.com`, audience `sts.amazonaws.com`.
2. **Deploy role** — IAM → Roles → Create role → Web identity → that provider, audience
   `sts.amazonaws.com`. Restrict the trust policy's `token.actions.githubusercontent.com:sub`
   (operator `StringLike`) to exactly the environment living in this account, e.g.
   `repo:<owner>/buddy-app:environment:stg` in stg's account and
   `repo:<owner>/buddy-app:environment:prod` in prod's (in a shared account, list each
   environment it hosts).

   Attach `AdministratorAccess` (or a scoped policy covering ECS, ECR, ELB, EC2/VPC, ElastiCache,
   CloudFront, WAF, Lambda, S3, Route 53, ACM, Secrets Manager, SSM, IAM, CloudWatch, SNS,
   X-Ray, GuardDuty, CloudTrail, Kinesis Firehose, EventBridge Scheduler, Cognito, SES, Security
   Hub, Config). Its ARN is the
   `ROLE_ARN` variable of every environment in this account.
3. **Terraform state bucket** in `us-east-1` (versioning on). One per account is enough —
   state keys already include `APP_NAME` and environment. Its name is the `STATE_BUCKET` variable.
4. **Service quotas** (Service Quotas console, per region) — see section 5 for what to sum.
5. **Promoting images from another account** (CI-09). `promote-live-backend` runs with the
   *target* environment's `ROLE_ARN` and copies each image from the source environment's ECR,
   so every promote path (dev↔sbx, dev→stg, sbx→stg, stg→prod) crosses accounts:
   - in the **source** environment's backend tfvars, list each account it promotes to in
     `ecr_pull_account_ids` (dev: sbx's and stg's; sbx: dev's and stg's; stg: prod's), then
     apply it. Each service repository then grants those accounts pull, and nothing more;
   - give the **target** account's deploy role `ecr:BatchGetImage`,
     `ecr:GetDownloadUrlForLayer` and `ecr:BatchCheckLayerAvailability` on the source
     repositories (`arn:aws:ecr:<region>:<source account>:repository/<APP_NAME>/<source env>/*`).
     `AdministratorAccess` already includes them.
6. **AWS Config's service-linked role** (accounts with `enable_security_hub`: stg and prod),
   before the identity stack's first apply there:
   `aws iam create-service-linked-role --aws-service-name config.amazonaws.com`. The recorder
   uses it, as Security Hub's Config.1 control asks; it's account-wide, so no region's run
   creates it, and the identity stack's plan stops until it exists
   (`infra-live-identity/terraform/compliance.tf`).
7. **An A record on `DOMAIN_NAME` itself**, before the identity stack's first apply (once
   per `DOMAIN_NAME`: `local` uses dev's). Cognito creates the managed login domains
   (`<env>-auth-<location>.<DOMAIN_NAME>`, `auth-<location>.<DOMAIN_NAME>` in prod) only if
   their parent, `DOMAIN_NAME`, resolves to an A record (`docs/cognito-auth-plan.md` 6.5);
   without one the apply fails at `aws_cognito_user_pool_domain`, after making the pools.
   No stack creates or destroys it. If `dig +short A <DOMAIN_NAME> @1.1.1.1` prints nothing,
   add one in the hosted zone: Route 53 → Hosted zones → `<DOMAIN_NAME>` → Create record,
   record name empty, type A, alias off, value `127.0.0.1`, TTL 300, simple routing. Or with
   the CLI:
   `aws route53 change-resource-record-sets --hosted-zone-id <HOSTED_ZONE_ID> --change-batch '{"Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"<DOMAIN_NAME>","Type":"A","TTL":300,"ResourceRecords":[{"Value":"127.0.0.1"}]}}]}'`.
   `127.0.0.1` reaches nothing and can't be taken over. Don't alias it to the environment's
   CloudFront distribution: a destroy would leave the alias dangling. If the apex already serves
   something, keep that record; it's enough. Keep the record for good.

   Check with a public resolver, as above: a plain `dig` may print nothing after the record is
   made, since your resolver keeps the earlier "no record" answer for up to the zone's negative
   TTL (15 minutes on Route 53), and many corporate resolvers drop `127.0.0.1` answers for
   public names altogether. Cognito resolves the name through AWS, so your own resolver doesn't
   matter to the apply.

---

## 5. Rules that prevent conflicts

These are the only things that can collide. Everything else is unique by name automatically.

### Must be unique per environment

| Thing | Rule | Why |
|---|---|---|
| S3 buckets: `ASSETS_BUCKET_NAME`, `SPA_BUCKET_NAME`, the `UPLOADS_BUCKET_NAMES` entries | Never share between environments. | The edge/frontend stacks replace the bucket's whole policy with one that trusts only this environment's CloudFront — a shared bucket breaks the other environment with 403s. The backend stack replaces each uploads bucket's policy with its HTTPS-only one (TF-05). |
| `GLOBAL_LOGGING_BUCKET_NAME` | Must differ from that environment's `us-east-1` entry in `REGIONAL_LOGGING_BUCKET_NAMES`. | Both stacks replace that bucket's policy (and the edge stack its lifecycle rules); the edge one has no ALB-log grant. |
| `DOMAIN_NAME` + `SUBDOMAIN` + environment | Must produce hostnames no other environment uses. | CloudFront aliases are globally unique across all of AWS. |
| Atlas project, cluster and `MONGODB_URIS` | **Each environment has its own Atlas project and cluster** (dev and sbx an M0 each, stg and prod an M10 each, and after the per-region move an M10 per backend region, [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md)), with its own database user per service (`<APP_NAME>-<env>-<service>`, and `<APP_NAME>-<env>-<service>-<region>` for each further region's cluster, `readWrite` plus `collMod` on that service's database only). Never point two environments at one cluster. | The database names don't include the environment (each is the service's name), so a shared cluster means **shared data**: one environment reads and overwrites the other's users and children. |
| `ORIGIN_VERIFY_SECRET` | Generate fresh per environment (the service-token keys are generated by Terraform per environment and region; user tokens are signed by each environment's own Cognito pools). | A request or token from one environment must not be valid in another. |

Each `REGIONAL_LOGGING_BUCKET_NAMES` entry follows the same rule for every environment that turns
on `enable_cloudtrail` or `enable_alb_access_logs` (its backend stack replaces that bucket's
policy). Environments that keep both off (e.g. dev) never touch their logging bucket, so those
may share one — but the secret must still be set (section 6).

### Must be in the same account as the environment's `ROLE_ARN`

| Thing | Rule |
|---|---|
| Route 53 hosted zone (`HOSTED_ZONE_ID`) | The zone for that environment's `DOMAIN_NAME` lives in the environment's own account — Terraform writes the public and internal records into it. A subdomain zone (e.g. `qa.example.com`) needs NS records in its parent zone. |
| ACM certificates | Certificates can't be shared across accounts. One in `us-east-1` (CloudFront, and the `us-east-1` ALB if that region is used) plus one in each other backend region. Each must cover the public hostname and that region's internal hostname (section 1) — a wildcard `*.<DOMAIN_NAME>` does. Validate them via DNS records in the hosted zone. |
| All S3 buckets above | Created in the environment's account; uploads and regional logging buckets in their own region, the others in `us-east-1`. |

### Allowed only once per AWS account

| Thing | Rule |
|---|---|
| **GuardDuty** | AWS allows one detector per account per region. The edge stack owns the `us-east-1` detector; the backend stack creates it in its other regions. With one account per environment this always holds. Environments that share an account: **at most one of them may set `enable_guardduty = true`** (in both its backend and edge tfvars), and destroying that one turns GuardDuty off for the others. |
| **Security Hub, AWS Config** | One hub and one configuration recorder per account per region, all in the identity stack (`infra-live-identity/terraform/compliance.tf`). With one account per environment this always holds. Environments that share an account: **at most one of them may set `enable_security_hub = true`**, which is why `local`, in dev's account, never does. |
| OIDC provider | One per account (section 4). |

### Shared quotas (sum over every environment in the account, per region)

| Quota | Default | Sum of |
|---|---|---|
| Elastic IPs | 5 | `nat_gateway_count` of every environment in that region |
| VPCs | 5 | one per environment, plus the default VPC |
| Fargate On-Demand vCPU | account-specific (often low on new accounts) | Σ over the 16 runtimes of `min_capacity × cpu/1024` for its `runtime_sizes` tier, ×1.5 during rolling deploys where the tier's `desired_count` is 2 or more, ×2 where it's 1 (TF-03's surge limit; up to the `max_capacity` values when scaled out) |
| CloudTrail trails | 5 | environments with `enable_cloudtrail = true` (+1 in `us-east-1` for an edge trail) |

Raise anything that would exceed its quota **before** the first apply.

---

## 6. GitHub Environment variables and secrets

Create the GitHub Environment (Settings → Environments → New environment → `qa`) and add the following. Names, IDs and public values go in **Variables**; only credentials go in **Secrets**. See [ci-cd.md](ci-cd.md) for the full list.

### Variables — required for every environment

| Variable | Value |
|---|---|
| `ROLE_ARN` | Deploy role of the account this environment lives in (section 4) |
| `APP_NAME` | e.g. `superpower` (section 2 length rule) |
| `STATE_BUCKET` | State bucket of that account |
| `DOMAIN_NAME` | e.g. `example.com` |
| `SUBDOMAIN` | e.g. `superpower` |
| `HOSTED_ZONE_ID` | Route 53 zone of `DOMAIN_NAME`, in the same account |
| `ASSETS_BUCKET_NAME` | This environment's assets bucket (`us-east-1`) |
| `SPA_BUCKET_NAME` | This environment's frontend bucket (`us-east-1`) |
| `OPENAI_MODEL`, `ANTHROPIC_MODEL` | Both |

### Secrets — required for every environment

| Secret | Value |
|---|---|
| `ORIGIN_VERIFY_SECRET` | Long random string with no `*` or `?` (the ALB treats them as wildcards), e.g. `openssl rand -hex 32` |
| `ORIGIN_VERIFY_SECRET_NEXT` | **Don't create it at setup.** Optional, set only during a rotation; see [infra-operations.md](infra-operations.md#rotating-the-origin-verify-secret) |
| `MONGODB_URIS` | JSON object, service → its own connection string (every service but shared), or, with one Atlas cluster per region, region → that object, with an entry for every backend region; see [ci-cd.md](ci-cd.md) |
| `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | At least one. Not Gemini: its API terms forbid services likely to be used by under-18s, while OpenAI's and Anthropic's allow them on conditions ([compliance.md](compliance.md) C-04) |

### Required per backend region — environment **variables** (TF-01)

Under **Settings → Environments → `<env>` → Variables** (not Secrets): three JSON maps keyed by AWS region, each with an entry for every region the environment uses. See [ci-cd.md](ci-cd.md) for the details.

| Variable | Value |
|---|---|
| `ACM_CERTIFICATE_ARNS` | `{"ap-south-1": "arn:…", "us-east-1": "arn:…"}`: certificate per region. The `us-east-1` entry is **always** required, because CloudFront uses it too. |
| `UPLOADS_BUCKET_NAMES` | `{"ap-south-1": "<bucket>", …}`: this environment's uploads bucket per region |
| `REGIONAL_LOGGING_BUCKET_NAMES` | `{"ap-south-1": "<bucket>", …}`: logging bucket per region (required even if logging is off) |

### Conditional

| Name (kind) | When |
|---|---|
| `GLOBAL_LOGGING_BUCKET_NAME` (variable) | Always for `prod`; for others when edge `enable_cloudtrail`, `enable_waf_logging` or `enable_cloudfront_logging` is `true` |
| `ATLAS_PROJECT_ID` (variable), `MONGODB_ATLAS_PUBLIC_KEY` and `MONGODB_ATLAS_PRIVATE_KEY` (secrets) | stg and prod (required): the Atlas project and a project-scoped API key, for the PrivateLink endpoint Terraform makes (DEC-02). Not set in dev and sbx |
| `OPS_EMAIL` (variable) | When backend `enable_ops_email = true` or edge `enable_alarms = true` (both on in stg and prod), or scheduler `enable_alarms = true` (stg). Use a team address, since variables show in logs. |
| `ALARM_PUSH_DEVICE_ARNS` (variable) | Optional, where edge `enable_alarms = true`: a JSON list of AWS Console Mobile App device ARNs (`["arn:aws:consolemobileapp:…:device/…"]`) that get a push for every alarm going into ALARM (edge `alarms.tf`, AWS User Notifications, no charge). Turn on push notifications in the app first; the device's ARN is then in User Notifications. Unset: no push |
| `COGNITO_GOOGLE_CLIENT_ID` (variable), `COGNITO_GOOGLE_CLIENT_SECRET` (secret) | For Google sign-in through the Cognito user pools (`terraform-live-identity.yml`). In dev also `LOCAL_COGNITO_GOOGLE_CLIENT_ID` and `LOCAL_COGNITO_GOOGLE_CLIENT_SECRET`, for the `local` identity environment. See [ci-cd.md](ci-cd.md) |
| `GIT_ACTIONS_PAT` (secret) | When using the scheduler (`terraform-live-scheduler.yml`): a **fine-grained** GitHub token, this repository only, **Actions: Read and write** and nothing else (SEC-03). Settings → Developer settings → Personal access tokens → Fine-grained tokens. It expires: renew it and re-apply the scheduler |
| `IOS_CERTIFICATE_P12_BASE64`, `IOS_CERTIFICATE_PASSWORD`, `IOS_PROVISIONING_PROFILE_BASE64` (secrets). `IOS_APPLE_TEAM_ID` (variable) is optional: the build reads the Team ID from the provisioning profile, and checks it against this when set | Only for building iOS IPAs (`build-ios-ipa.yml`) |

---

## 7. Outside AWS

| Where | What |
|---|---|
| Google Cloud → OAuth client (Web) | Add `https://<public hostname>` to **Authorized JavaScript origins**. |
| MongoDB Atlas | Create the environment's **own project** (`<APP_NAME>-<env>`) and cluster, and one database user per service, named `<APP_NAME>-<env>-<service>` (e.g. `superpower-sbx-grow`), with `readWrite` plus the `collMod` action on its own database only (a custom role: each service keeps its collections' `$jsonSchema` validators current with `collMod`, which `readWrite` lacks). `MONGODB_URIS` holds each user's connection string ([ci-cd.md](ci-cd.md)). **stg and prod** (M10, ap-south-1; one per backend region after the per-region move, each region's users restricted to its cluster and `MONGODB_URIS` keyed by region, [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md)): no IP access list; Terraform makes the PrivateLink endpoint (`ATLAS_PROJECT_ID`, the `MONGODB_ATLAS_*` key, DEC-02), and `MONGODB_URIS` holds the private-endpoint strings. **dev and sbx** (M0): allow the NAT Elastic IPs in **Network Access** after each backend apply. |

---

## 8. First provisioning

For stg, the step-by-step version, with the checks that close the production-readiness items needing a running environment, is [stg-first-deploy.md](stg-first-deploy.md).

1. **Identity stack first:** run `terraform-live-identity.yml` with `action = plan`, then
   `apply`, in the backend regions at least (dev and sbx), or in any one region (stg and prod,
   served from `ap-south-1`); more can follow one at a time ([regions.md](regions.md)). A
   location is live once its region's identity stack is applied, and the edge and backend read
   only the live locations' pools ([cognito-auth-plan.md](cognito-auth-plan.md) 6.5; prod after
   stg, at the same commit). `terraform-live-all.yml` stops while no location is live, or a
   backend region's own identity stack is missing (dev and sbx). It's never destroyed by a
   workflow, so this is once per environment and region.
2. **Apply everything:** run `terraform-live-all.yml` with `action = apply`, the environment,
   its backend regions, and `deploy = true`. It runs backend (all regions in parallel) → edge →
   frontend → deploy backend → deploy frontend. For **prod** it stops after frontend: prod is
   never deployed from a fresh build (CI-03), so once its infrastructure is applied, run
   `promote-live-backend.yml` and `promote-live-frontend.yml` from stg. A prod apply of the
   backend, edge or frontend stack also needs a successful stg apply of that stack at the same
   commit (`check_stg_first` in `scripts/workflow-inputs.sh`), so apply the commit to stg first.

   Prefer to go step by step? Apply `terraform-live-backend.yml` per region, then
   `terraform-live-edge.yml`, then `terraform-live-frontend.yml`, then
   `deploy-live-backend.yml` and `deploy-live-frontend.yml` (or, for prod, the two promote
   workflows).
3. **Plans on a brand-new environment:** only the backend can be planned before anything is
   applied — edge and frontend skip their plan with a **Partial plan** warning until the stack
   before them has been applied.
4. **Check:** open `https://<public hostname>`, sign in, and look at `/api/health`.
5. **Promotion:** once the environment has a running build, it can be the source or target of
   `promote-live-backend.yml` / `promote-live-frontend.yml` (for the paths added in 3.1). Each
   promotion reads the source with the source's `ROLE_ARN` and writes the target with the
   target's, so source and target may be in different accounts.
6. **Optional nightly start/stop** (non-prod only): run `terraform-live-scheduler.yml` with
   `action = apply`, `schedule_enabled = true` and the full `target_aws_regions` (the defaults
   are `plan`, `false` and `ap-south-1`). It can never be enabled for `prod`.

---

## 9. Checklist

**Code (new environment names only)**
- [ ] Environment added to the workflow choice lists (3.1), incl. promotion paths
- [ ] Environment added to the five Terraform `variable "environment"` lists (3.2)
- [ ] Environment added to the other lists of names (3.4): `workflow-inputs.sh` and its test, `AppEnv`, the drift defaults, the per-environment Terraform tests
- [ ] `tfvars/<env>.tfvars` for backend, edge, frontend, scheduler, identity (3.3), with a `vpc_cidrs` map whose `/16`s don't overlap any other environment's

**AWS account (once per account)**
- [ ] OIDC provider and deploy role, trust limited to the account's environments (4)
- [ ] State bucket in `us-east-1` (4)
- [ ] Quotas fit the sum of all environments in the account (5)
- [ ] At most one environment with `enable_guardduty = true` in the account (5)
- [ ] At most one environment with `enable_security_hub = true` in the account (5)

**Per environment**
- [ ] Hosted zone in the environment's account (5)
- [ ] An A record on `DOMAIN_NAME` itself, before the identity stack's first apply (4 step 7)
- [ ] ACM certificates in `us-east-1` and each backend region, covering public + internal names (5)
- [ ] Own buckets: assets, SPA, uploads per region, regional logging per region, global logging if needed (5)
- [ ] GitHub Environment with all secrets (6)
- [ ] Google OAuth origin and MongoDB Atlas access (7)
- [ ] `terraform-live-all.yml` apply with deploy (8)

Related: [ci-cd.md](ci-cd.md) (workflows and secret reference), [infra-operations.md](infra-operations.md)
(SSM hand-off, state paths, DNS names), [cognito-auth-plan.md](cognito-auth-plan.md) (the identity stack).
