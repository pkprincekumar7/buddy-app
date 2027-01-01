# Infra checklist (Terraform stacks and modules, GitHub Actions workflows)

These are the rules that fmt, validate, tflint, `terraform test`, checkov, trivy, actionlint and zizmor
don't enforce. The ambient rules are in `modules/CLAUDE.md`, `infra-live-*/CLAUDE.md` and
`.github/CLAUDE.md`. Read the code to confirm each item. Don't infer it from passing CI.

## Terraform (`modules/`, `infra-live-*/terraform/`)

1. **No cross-stack state reads.** No `terraform_remote_state`. Values pass between stacks
   only through the `us-east-1` SSM parameters, and every parameter is listed in
   `docs/infra-operations.md` ("SSM Parameter Store").
2. **Modules have no `provider` blocks** and no settings that suit only one caller. Each module
   declares only `required_providers`.
3. **Stable keys.** Repeated resources use `for_each` with stable keys, not `count` indexes or
   numbered copies (`count = var.flag ? 1 : 0` for an optional resource is fine).
4. **Addresses move safely.** A renamed or re-keyed resource has a `moved {}` block, or the change
   explains why replacement is intended. AWS names and `Name` tags don't change by accident.
5. **Every `ignore_changes` has a matching `scripts/drift-ignore.json` entry**, with the same
   resource type and attributes, and a `why` that names who owns the attribute. Every entry still
   matches an `ignore_changes` in the code.
6. **Suppressions are narrow and explained.** Each `#checkov:skip` / `#trivy:ignore` sits on the
   resource with a reason that is still true. Nothing is suppressed for a whole directory.
7. **Environment differences live in tfvars.** No `var.environment == "prod"` style branching where
   a tfvars flag exists or should exist. The scheduler stays without prod.
8. **No secrets in code or tfvars.** Secret inputs are `sensitive = true` and come from
   workflow variables, or from a placeholder that `scripts/fill-service-secrets.sh` fills in.
9. **Tests keep up.** A new variable `validation`, resource or module input has an assertion in
   `tests/`. Every `tfvars/<env>.tfvars` has its `tests/envs/<env>.tftest.hcl`.
10. **Destroy and re-apply are safe.** Nothing relies on a value that a full destroy of the
    environment loses (manual console edits, a hand-set IP, a pre-existing resource that isn't a
    documented per-account prerequisite).

## Workflows (`.github/workflows/`)

11. **Expressions stay out of `run:` scripts.** No `${{ … }}` in a `run:` body. Values are mapped
    through the step's `env:` and used quoted.
12. **Secrets are scoped to steps.** No secret in a workflow- or job-level `env:` or written to
    `$GITHUB_ENV`, and only the steps that use a secret receive it.
13. **Permissions are least privilege.** `id-token: write` appears only on jobs that use AWS,
    together with `contents: read`, and never at workflow level. Every `actions/checkout` sets
    `persist-credentials: false`.
14. **Reusable workflows validate first.** Every `workflow_call` workflow starts with a job
    without `environment:` that calls `scripts/workflow-inputs.sh`. It's named `validate`, except
    in `terraform-live-all.yml` (`regions`). The one exception is `maestro.yml`: its two inputs
    are only compared with fixed values in the jobs' `if:`, so an unexpected value runs nothing.
    New input kinds have a check and a test case there.
15. **`secrets: inherit` appears only in the three files `zizmor.yml` allows.** Their reason
    still holds (every secret is an environment secret).
16. **prod gates are intact.** `deploy-live-*` still refuse prod, `terraform-live-all` still skips
    its prod deploy, prod applies still call `check_stg_first`, and every workflow that can
    destroy prod calls `check_destroy_confirmation` (and passes `confirm` on to the stacks).
17. **Every job has `timeout-minutes`.** Terraform and deploy workflows keep their per-environment
    concurrency group with `cancel-in-progress: false`.
18. **Downloads are verified.** Every downloaded binary is checked against a pinned SHA-256 before it
    runs, and the version and digest change together.
19. **Lists stay in step.** Environment choice lists, the region checks and the `service` help
    text match `docs/environments.md` §3, `shared/routing.json` and `services.tf`.
    `scripts/check-service-lists.sh` checks only the last of these.
20. **Smoke test after every change to a live environment.** Every deploy, promote, restart and
    rollback job ends by sourcing `scripts/smoke.sh`.
