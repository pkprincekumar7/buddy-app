---
name: destroy-environment
description: Guide tearing down a Superpower environment, either for now (it comes back on the next apply) or for good (decommissioning the name), or removing one backend region from it. It checks what would be lost, gives the steps in order, and leaves every destroy to the person.
---

# /destroy-environment

A destroy here is real and partly irreversible: service secrets are hard-deleted, ECR images
go with their repositories, and queued events go with their queues. This skill makes sure the
person knows what's lost, runs the plan first, and follows the destroy order. The workflows already
enforce some of that order. The source docs are `docs/infra-operations.md` ("SSM Parameter
Store", "Secrets Manager — service secrets", "`terraform-live-backend` (destroy)") and
`docs/environments.md`.

```
/destroy-environment [env] [for-now|for-good|region <region>]
```

## Ground rules

- **The person runs every destroy.** Don't dispatch workflows, don't run `terraform destroy` or AWS,
  Atlas or GitHub deletes, and don't commit. Give the steps and wait for each result.
- **Always `plan-destroy` before `destroy`**, and read the plan summary with the person.
- **prod:** the workflows refuse a prod `destroy` unless the `confirm` input is exactly
  `destroy prod` (`check_destroy_confirmation` in `scripts/workflow-inputs.sh`). Before giving
  any prod destroy step, still state that real users lose the site, and ask the person to confirm
  in their own words that they mean prod. If they haven't, stop. Don't put `destroy prod` in a
  step until they have.
- **Never print or ask for secret values** while backing them up. Point to where each one comes from.

## 1. Understand the request

Ask whatever isn't given, in one message:

1. **Which environment**, and **which regions** it runs in now (`backend_regions` of its last
   apply). The edge stack needs the full set.
2. **What kind:**
   - **For now**: tear it down, and it comes back on the next `apply`. This is what the nightly
     schedule does for dev, sbx and stg.
   - **For good**: decommission it, with no further applies.
   - **One region**: keep the environment and drop one backend region.
3. **Anything in it worth keeping?** Messages waiting in its queues, and values rotated by hand.

## 2. Say what's lost and what stays

Show this before any step:

| Lost on destroy | Stays |
|---|---|
| Service secrets: **hard-deleted**, no recovery window (`recovery_window_in_days = 0`) | MongoDB data: the Atlas project and cluster are outside Terraform |
| Service-token key pairs (the workflow deletes them after the destroy) | The buckets, made by hand: assets, SPA, uploads (user files), logging |
| ECR repositories and their images (`force_delete`). An environment promoted *from* this one keeps its own copies | The Terraform state files (empty), in `STATE_BUCKET` |
| SNS topics, SQS queues and DLQs, **with any messages still in them** | The GitHub Environment, its variables and secrets |
| Valkey (cache, rate-limit counts), ECS task definitions, CloudWatch log groups | The account setup: OIDC role, hosted zone, certificates |
| GuardDuty and CloudTrail (stg, prod): the account's 90-day Event history still records the destroy | The scheduler stack. `terraform-live-all` doesn't touch it |
| The `deployed_git_sha` SSM parameter (edge destroy deletes it) | |

Then the checks:
- **A value rotated by hand but not updated in GitHub is lost for good.** Ask whether each
  rotated value is also in the GitHub Environment (`/rotate-secret` procedure A updates both).
  If one isn't, the person updates GitHub first. Don't read the value.
- **Queues:** if the person cares about pending events, check the DLQ and queue depths first
  (one queue and DLQ per consuming service, from `backend/common/events/catalogue.json`; `docs/infra-operations.md`, "Key resource settings"). An unpublished
  outbox row survives in Mongo, but a message already in SQS doesn't.
- **dev or sbx tier:** the NAT IPs go too. The next apply needs new Atlas IP list entries
  (`docs/infra-operations.md`, "After every apply").

## 3. Steps

**For now:**
1. If the environment has an enabled schedule, the next scheduled start re-applies it. That's
   fine for an overnight stop. For a longer pause, run `terraform-live-scheduler` with
   `action = apply`, `schedule_enabled = false` and the **full** `target_aws_regions` first
   (its default is `ap-south-1`).
2. `terraform-live-all`: `action = plan-destroy`, the environment, the **full**
   `backend_regions`. Read the summary.
3. `terraform-live-all`: `action = destroy`, same inputs (prod: plus `confirm = destroy prod`).
   It runs frontend → edge → backend
   (every region in parallel), then deletes the task definitions and service-token keys.
   The identity stack (`infra-live-identity/`: the user pools, so every account) is never
   destroyed by a workflow and stays, so users can sign in again once the environment is back.
4. Bringing it back means `terraform-live-all` with `apply` (and `deploy = true` outside prod;
   prod is then promoted from stg).

**For good**, after the "for now" steps:
1. **Scheduler** (dev, sbx, stg): `terraform-live-scheduler` with `plan-destroy`, then `destroy`.
   Otherwise its Lambda keeps starting the environment.
2. **Identity stack** (only when its accounts are to go too): the manual sequence in
   `docs/cognito-auth-plan.md` 6.2. No workflow destroys it: the pools and the deletion ledger
   have `prevent_destroy`, and deleting a pool deletes every account and credential in it for
   good. Confirm with the person before giving the steps.
3. **Outside the repo**, listed for the person (`docs/environments.md` §4–§7 in reverse): the
   Atlas project and cluster (**this is the user data**, so take a backup or export first and
   confirm before deleting), the Google OAuth origin, the GitHub Environment, the buckets
   (uploads hold user files), the certificates and hosted zone records, the state files, and
   finally the deploy role and OIDC provider if the account hosts nothing else.
4. **Code (optional), for a name that won't be used again:** remove it from every list in
   `docs/environments.md` §3, the reverse of `/new-environment` step 3, including the promotion
   paths, the tfvars and the `tests/envs` files. Don't do this for dev, sbx, stg or prod:
   other code relies on those names. Run `./check.sh terraform scripts` and leave the changes uncommitted.

**One region** (`docs/regions.md`, "Removing a region from an environment", and `docs/infra-operations.md`, "SSM Parameter Store" notes). Its identity stack and pools stay, so its locations stay live: in dev and sbx their API calls get a 503 once the edge stops routing there.
1. Apply `terraform-live-edge` with `backend_regions` **without** the region, and the same
   `bootstrap_region` as the last edge apply. If the region being dropped *is* the bootstrap
   region, pick the new one with the person first. Login moves there. In prod, this apply needs
   the same commit applied to stg's edge first.
2. `terraform-live-backend` `plan-destroy`, then `destroy`, for that region only (prod: plus
   `confirm = destroy prod`). It refuses while edge still routes to the region, which is what
   step 1 avoids.
3. Remove the region from the GitHub region maps (`ACM_CERTIFICATE_ARNS`,
   `UPLOADS_BUCKET_NAMES`, `REGIONAL_LOGGING_BUCKET_NAMES`), and from the scheduler's
   `target_aws_regions` if it's scheduled. Re-apply the scheduler (`action = apply`, the
   remaining regions as `target_aws_regions`, and the same `schedule_enabled` as its last apply,
   since the default is `false`) so the next start doesn't bring the region back.
4. Recompute `mongodb_connection_budget` for the remaining regions if they share the cluster
   (`docs/environments.md` §3.3). A larger share per region is now possible. A region with its
   own cluster (`region_capacity`, option B) is unaffected; remove the dropped region's entry.

## 4. Finish

Summarise:
- what was destroyed, in which environment and regions
- what still exists and costs money (buckets, the Atlas cluster, the state bucket)
- what the person still has to delete by hand
- any code change left uncommitted
