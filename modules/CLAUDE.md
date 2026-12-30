# Terraform — rules for every stack and module

These rules cover `modules/` and the five stacks (`infra-live-{backend,edge,frontend,scheduler,identity}/terraform`).
Each stack's `CLAUDE.md` imports this file and adds its own notes. Module structure, calling a
module and running the tests are in `modules/README.md`. Operations (state, SSM hand-off,
recovery) are in `docs/infra-operations.md`, and adding an environment is in `docs/environments.md`.
fmt, validate, tflint, `terraform test`, checkov and trivy enforce a lot already
(`./check.sh terraform security`). The rules below are the ones they don't catch.

## How this project runs infrastructure

- **One AWS account per environment** (`dev`, `sbx`, `stg`, `prod`). An environment is applied and
  destroyed as a whole, including the account-level services. dev, sbx and stg are started and
  stopped on a schedule, so nothing may depend on state that a destroy loses unless it is
  re-created on apply.
- **Changes reach AWS only through the `terraform-live-*` workflows** (`plan`, `apply`,
  `plan-destroy`, `destroy`). Never run `terraform apply` or `destroy` against real state
  from here. Locally use `init -backend=false`, `validate` and `test`.
- **prod applies only a commit stg applied first** (the workflows enforce it). Don't plan a
  change that only works in prod.
- **Stacks never read each other's state.** They hand values over through SSM parameters in
  `us-east-1` (`docs/infra-operations.md`, "SSM Parameter Store"). A new hand-off adds a
  parameter there and updates that table. Apply order is backend → edge → frontend, and destroy is
  the reverse.

## Writing Terraform

- **Shared logic goes in a module.** A module declares provider *requirements* only, never a
  `provider` block. Settings that only one caller needs are passed in, not hard-coded in the module.
- **`for_each` with stable keys, not `count` or numbered copies**, so adding one never
  renumbers the others.
- **Don't rename a resource's AWS name or `Name` tag** unless the change means to replace it.
  When an address changes, add `moved {}` blocks until `plan` shows 0 to destroy.
- **Scanner suppressions sit on the resource** (`#checkov:skip=…` / `#trivy:ignore:…`), each with
  its reason. Never suppress a check for a whole directory.
- **A new environment-specific value goes in each environment's `tfvars/<env>.tfvars`**, not as
  a default that suits one of them. The `environment` variable's `validation` lists the allowed
  names. The scheduler has no prod, and that is deliberate.
- **`ignore_changes` is for attributes something other than Terraform owns** (a workflow,
  autoscaling, a manual switch). Each one also gets an entry in `scripts/drift-ignore.json`
  saying why, or the daily drift check fails.
- **No secret values in Terraform code or tfvars.** Secrets come in as workflow variables, or
  Terraform writes a placeholder and a script fills it in (`scripts/fill-service-secrets.sh`).
- **Renaming, moving or removing a module or a stack file** (`modules/ecs-service`,
  `infra-live-backend/terraform/services.tf`, `infra-live-edge/terraform/waf.tf`, …) breaks the
  Claude skills that name it (`.claude/skills/`). `scripts/check-skill-paths.py` fails on each one
  (`./check.sh scripts`, and in CI). Fix the skills in the same change.
- **Lambda zips are built by `archive_file` on each plan and are gitignored.** Change the source
  (`infra-live-edge/functions/`, `infra-live-scheduler/lambda/`), never the zip.

## Tests and locks

- **Every module and stack has `tests/*.tftest.hcl`** (mock provider). Each stack also has
  `tests/envs/<env>.tftest.hcl`, which runs it with that environment's tfvars. A new variable, resource or
  `validation` needs an assertion, and a tfvars change must still pass every environment's test.
- **Each stack's `.terraform.lock.hcl` is committed**, with hashes for `linux_amd64`,
  `darwin_arm64` and `darwin_amd64`, and CI runs `init -lockfile=readonly`. Modules' lock
  files are gitignored. To change a provider version, run
  `terraform init -upgrade -backend=false && terraform providers lock -platform=linux_amd64 -platform=darwin_arm64 -platform=darwin_amd64`
  in the stack and commit the result.

## Before you finish

- Run `terraform fmt -recursive` on what you changed, then `./check.sh terraform` (and
  `security` for new resources, and `scripts` if you renamed, moved or removed a file).
- The PR description gets the `terraform plan` output, from the stack's `plan` workflow run for
  each affected environment. If no run was possible, say so.
- If the change adds an SSM parameter, a workflow input, an environment or a cost of over
  $50 a month (`docs/aws-cost-estimate.md`), update the doc that lists it.
