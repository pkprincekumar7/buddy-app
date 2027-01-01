---
name: scale-service
description: Guide changing how much a Superpower backend service runs with, in one environment. That covers its task count range, CPU and memory, or a short-term bump during an incident. It explains that sizes are set per tier, not per service, checks the MongoDB connection budget and the Fargate quota, edits the tfvars, and gives the apply and rollout steps.
---

# /scale-service

Sizes are set **per tier**, not per service. A change to one tier changes every runtime in it.
The sources are `docs/infra-operations.md` ("Scaling", "Which workflow to run", "Atlas clusters")
and `docs/environments.md` §3.3 (`runtime_sizes`, `mongodb_connection_budget`, `worker_spot`) and
§5 (quotas).

```
/scale-service [service or tier] [env]
```

## Ground rules

- **Edit tfvars and run local checks only.** Don't run applies, deploys, promotes or
  `aws ecs` / `aws application-autoscaling` commands. Give them to the person and wait for each
  result. Leave changes uncommitted.
- **prod changes go through stg first.** Every prod apply needs a successful stg apply of the
  same commit, and prod rolls out by promote, not deploy.

## 1. Understand the request

Ask what isn't clear, in one message:

1. **Which service or runtime** (e.g. `grow-worker`), and **which environment**.
2. **Why**: slow or saturated (CPU, memory, queue depth, pending jobs), out-of-memory kills,
   cost, or an expected peak.
3. **For how long**: right now during an incident, or from now on.

Then say which tier it's in (`runtime_tier` in `infra-live-backend/terraform/services.tf`) and
what else shares that tier. Today the tiers are:

| Tier | Runtimes |
|---|---|
| `http` | the HTTP runtime of every service |
| `worker` | the workers of services that don't generate (users, children, onboarding) |
| `generating-worker` | the workers of `generating_services` (discover, grow, transform, release) |
| `collector` | `otel-collector` |

Read the lists from `services.tf` rather than this table. If only one runtime needs a different
size, that needs a new tier, which is a code change (step 4).

## 2. Check what's limiting it

Before changing sizes, check with the person whether scaling would help:
- **Autoscaling already scales between `min_capacity` and `max_capacity`.** If the service sits at
  its `max_capacity`, raise the range. If it's well below and still slow, more tasks won't help.
  Look at CPU and memory per task, the database, or LLM latency instead.
- **Workers** scale out on queue depth (over 100 messages), and the generating ones on
  `PendingJobCount` too. A deep queue with few tasks may mean failing jobs: check the
  `failed-jobs` alarm and the DLQ.
- **Out-of-memory kills** call for more `memory` (and maybe `cpu`), not more tasks.

## 3. Choose the change

**A. Right now, during an incident.** This is a short-term step, and the person runs it:
- Raise the running count within the current range:
  `aws ecs update-service --cluster <cluster> --service <service> --desired-count <n>`. The
  cluster and service names are in the `/{app}/{env}/backend/{region}/ecs_cluster_name` and
  `ecs_services` SSM parameters. Autoscaling can move it again, but only within
  `min_capacity`–`max_capacity`. Terraform never reverts it, and a later apply doesn't restore it
  either, so scale back on purpose afterwards.
- To go above `max_capacity`, there's no shortcut that's safe for the connection budget. Do B.

**B. From now on: edit `runtime_sizes`** in `infra-live-backend/terraform/tfvars/<env>.tfvars`
(you make this edit):
- **The range** (`min_capacity`, `max_capacity`) is what changes the running count. **`desired_count`
  is used only on the first apply** (ECS ignores it afterwards), but it still sets the deploy surge
  (150% at 2 or more, else 200%) and the connection maths.
- Keep `1 <= min_capacity <= desired_count <= max_capacity`. The variable's validation refuses
  anything else.
- **`cpu` / `memory`** must be a valid Fargate pair (for example 256/512–2048, 512/1024–4096,
  1024/2048–8192, 2048/4096–16384).
- **Workers' Spot share** is `worker_spot` (`on_demand_base`, `spot_weight`). Use
  `spot_weight = 0` to run them all on demand.

**Then check the limits before any apply. Show the numbers:**
1. **MongoDB connections:** the peak is the sum over every runtime but the collector of
   `max(max_capacity, floor(desired_count × surge% / 100)) × (mongodb_max_pool_size + 6)`. It must
   stay at or under `mongodb_connection_budget`, and the plan fails if it doesn't. Count every
   runtime in the tier, not just one. A region with an entry in `region_capacity` (same tfvars)
   uses that entry's budget, pool size and `max_capacity` instead, since it has its own Atlas
   cluster: check each region against its own values, and change only the region that needs it. If it doesn't fit, use a smaller `mongodb_max_pool_size`,
   a lower range elsewhere, or a larger Atlas tier plus a new budget (`docs/infra-operations.md`,
   "Growing prod past M10"). Keep the peak at or under 70% of the Atlas limit.
2. **Fargate vCPU quota** for the account and region: Σ `min_capacity × cpu/1024` over the 18
   runtimes, times the deploy surge, and more at `max_capacity`. If it's over, the person raises the
   quota in Service Quotas first (`docs/environments.md` §5).
3. **Cost:** say roughly what the change adds, and whether it's over $50 a month
   (`docs/aws-cost-estimate.md`).

Run `terraform fmt` on the file and the environment's test:
`cd infra-live-backend/terraform && terraform init -backend=false && terraform test -test-directory=tests/envs -filter=tests/envs/<env>.tftest.hcl -var-file=tfvars/<env>.tfvars`.

**C. Only one runtime needs a different size:** that's a new tier in `services.tf`
(`runtime_tier`), and every environment's `runtime_sizes`, the variable's validation (the list
of required tiers) and the tests have to change with it. Plan it with the person before
editing. Don't do it as part of an incident.

## 4. Roll it out

Give the person, per environment:
- **Range only (min/max):** `terraform-live-backend` apply, every active region. The autoscaling
  target changes straight away. No rollout is needed.
- **`worker_spot`:** `terraform-live-backend` apply, then read the plan to see whether the ECS
  services change in place. Then check in the ECS console that the workers' tasks moved. If they
  didn't, follow with `restart-live-backend` for the workers.
- **`cpu` / `memory` (or anything in the task definition):** `terraform-live-backend` apply, then
  `deploy-live-backend` (dev, sbx, stg) or `promote-live-backend` from stg (prod) for the runtimes
  in that tier. The apply only registers the new revision, and `restart-live-backend` isn't enough.
- **prod:** commit, apply and roll out to stg first, then the same commit to prod.
- Afterwards, check the service is stable and its alarms are quiet. In case A, put the count back
  once the incident is over.

## 5. Finish

Summarise:
- the tier changed and every runtime it affects
- the old and new values, and the connection and vCPU numbers
- the runs made and still to make, per environment
- any count raised by hand that still has to come back down
