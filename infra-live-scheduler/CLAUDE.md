# infra-live-scheduler — start and stop the non-prod environments

@../modules/CLAUDE.md

## This stack

- **Only dev, sbx and stg have a scheduler. There is never one for prod** (the `environment` validation and the
  missing `tfvars/prod.tfvars` are deliberate, SEC-03).
- **EventBridge Scheduler invokes the dispatcher Lambda (`lambda/dispatcher.py`)**, which reads a
  GitHub PAT from Secrets Manager and dispatches `terraform-live-all.yml`. EventBridge never
  calls GitHub itself. Changing that workflow's inputs means changing the dispatcher's payload too.
- **The dispatcher is not retried, and it skips a run that already started in the last hour** with
  the same action, environment and regions. Keep it that way so a schedule delivered twice runs
  only once. Its tests are `lambda/test_dispatcher.py` (`./check.sh scripts`).
- **The PAT comes from the `GIT_ACTIONS_PAT` environment secret,** and never reaches Terraform:
  `secrets.tf` makes the secret with no value, and `terraform-live-scheduler.yml` writes the
  token after the apply with `scripts/scheduler-pat.sh` (SEC-01). Never add it back as a
  variable, tfvars value or `secret_string`.
- **Some skills describe how the schedule works, and the skill path check can't see that.** It
  only checks that the files and workflows they name exist. Changing one of these means fixing
  those skills by hand, in the same change: the start and stop times in `tfvars/<env>.tfvars`
  (15:00 and 22:00 IST, `restart-environment`), the `schedule_enabled` input
  (`restart-environment`, `destroy-environment`, `new-environment`), `target_aws_regions` (`destroy-environment`), the
  `scheduler-dispatch-failed` alarm (`diagnose-incident`), and how `GIT_ACTIONS_PAT` reaches
  Secrets Manager (`rotate-secret`).
