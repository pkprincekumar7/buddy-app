# Terraform modules

Shared building blocks for the `infra-live-*` stacks (TF-01). Each stack folder stays the root
that wires them together and owns its state, providers and `.terraform.lock.hcl`. Modules
declare provider *requirements* only, never `provider` blocks.

| Module | What it creates | Used by |
|---|---|---|
| [`network`](network) | VPC, 3 public `/24` + 3 private `/20` subnets (from the region's `/16`, NET-01), IGW, NAT Gateways (`nat_gateway_count`), route tables, S3 gateway endpoint, interface endpoints (stg/prod, `monitoring` included) and their security group, and optionally VPC flow logs to S3 as Parquet (`flow_logs_s3_arn`, prod) | `infra-live-backend` |
| [`ecs-service`](ecs-service) | One Fargate service: task definition (main container + optional ADOT sidecar), service, autoscaling target, target-tracking and step-scaling policies, step alarms, sustained and immediate saturation alarms; optionally a second, internal port and Cloud Map registration (`internal_port`, `service_discovery`) | `infra-live-backend`, in `ecs.tf`, once per runtime listed in `services.tf` (`module.service["<runtime>"]`) |
| [`alb`](alb) | ALB, one target group per HTTP service, listener rules from `targets` (path-routed rules, at most one catch-all) or from `routes` (several per service, as in `shared/service-routes.json`), with a fixed 404 at priority 50000 when there's no catch-all; every rule requires `X-Origin-Verify`; HTTPS listener (default 403), ALB security group (CloudFront prefix list only) | `infra-live-backend` |
| [`redis`](redis) | ElastiCache Valkey replication group (engine version is a variable, default `8.0`), subnet group, parameter group (family derived from the version), security group + ingress from the given clients; clients sign in with one shared `auth_token` or as one IAM-authenticated RBAC user per service (`rbac_services`) | `infra-live-backend` |
| [`alerts-topic`](alerts-topic) | One SNS topic for operational alarms, encrypted with its own customer-managed KMS key (alias `alias/<name>`) whose policy lets this account's CloudWatch alarms use it (L11); other publishers get the key through IAM (`key_arn`) | `infra-live-backend` (`cloudwatch.tf`), `infra-live-edge` (`alarms.tf`, us-east-1), `infra-live-scheduler` (`alarms.tf`) |
| [`cognito`](cognito) | One location's Amazon Cognito user pool (invite-only, email username, the permanent `custom:uid` attribute, 15+ character passwords), its managed login v2 domain with its Route 53 alias, an optional Google identity provider, the app clients (`web` with a secret, `mobile`, `local`) and their managed login branding. The two triggers' code (`functions/pre_signup.py`, `functions/pre_token.py`, with their tests) is here too; the stack deploys them | `infra-live-identity` (`main.tf`, once per location of the region) |
| [`events`](events) | Events between services, from `backend/common/events/catalogue.json`: one SNS topic per producing service (customer-managed KMS key), one SQS queue + DLQ per consumer (SSE-SQS), filtered subscriptions with raw delivery off, queue policies allowing only the subscribed topics, DLQ-depth and oldest-message alarms; `services` limits it to the services a stack deploys | `infra-live-backend` (`events.tf`, for `local.split_services`) |

Resource **names** (AWS names and `Name` tags) are the same as before the refactor. Only the
Terraform addresses changed, e.g. `aws_subnet.private_1` → `module.network.aws_subnet.private["1"]`,
`aws_ecs_service.backend` → `module.service["backend"].aws_ecs_service.this` (the one runtime then;
the keys are now the services, such as `module.service["auth"]`). No environment had state when the
modules were introduced, so there are no `moved {}` blocks. If an environment created before this
change is ever found, add `moved {}` blocks to `infra-live-backend/terraform` until its
`terraform plan` shows **0 to destroy**.

## Calling a module

```hcl
module "network" {
  source = "../../modules/network"

  app_name          = var.app_name
  environment       = var.environment
  aws_region        = var.aws_region
  vpc_cidr          = var.vpc_cidrs[var.aws_region]
  nat_gateway_count = var.nat_gateway_count
}
```

Each module's `variables.tf` documents its inputs, and `outputs.tf` what it exposes.
`infra-live-backend/terraform/{vpc,alb,elasticache,ecs}.tf` are the real examples. To add a backend service, see `docs/infra-operations.md` → "Adding a backend service": it's one entry in `infra-live-backend/terraform/services.tf`.

## Tests

Every module has `tests/*.tftest.hcl`, and `infra-live-backend/terraform/tests/stack.tftest.hcl`
checks how the modules are wired together. They run against a **mock** AWS provider: no
credentials, nothing is created.

```bash
cd modules/network && terraform init && terraform test
```

```bash
cd infra-live-backend/terraform && terraform init -backend=false && terraform test
```

Each stack (`infra-live-*/terraform`) also has `tests/envs/<env>.tftest.hcl`: the stack with
that environment's own tfvars and the other inputs as its workflow passes them, so a tfvars
change that breaks one environment fails before it's applied. They need the tfvars file, so
they run one environment at a time:

```bash
cd infra-live-edge/terraform && terraform init -backend=false
terraform test -test-directory=tests/envs -filter=tests/envs/sbx.tftest.hcl -var-file=tfvars/sbx.tfvars
```

CI runs all of them in `check.yml`'s Terraform Test job, `tflint` in Terraform Lint, and checkov
and `trivy config` on `modules/` in the Security Scan; `./check.sh` runs them all too.

## Conventions

- **Keyed resources over numbered copies.** Repeated resources use `for_each` with stable keys
  (`"1"`, `"2"`, `"3"` for AZs; `"cpu"`, `"pending-jobs"` for policies), so adding one never
  renumbers the others.
- **Scanner suppressions live with the resource** (`#checkov:skip=…` / `#trivy:ignore:…`, each
  with its reason), inside the module.
- **Optional container fields are left out, not set to `null`** in task definition JSON
  (`ecs-service`), so the JSON matches what ECS stores and doesn't show a perpetual diff.
- **One-off settings stay in the root.** Things only one caller needs, such as the API's
  environment variables or the worker's queue-depth scaling, are passed in rather than hard-coded
  in a module.
- **The Claude skills name modules.** `diagnose-incident` sends people to the alarms defined in
  `modules/events` and `modules/ecs-service` (each with an `alarm_description`), and
  `add-backend-service` cites this README. Renaming or removing a module, or this file, fails
  `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI), so fix the skills in the same
  change. The check doesn't notice alarms moving into another module: when they do, search
  `.claude/skills/` by hand.
