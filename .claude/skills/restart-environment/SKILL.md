---
name: restart-environment
description: Guide either restarting the running ECS services of a Superpower environment (after a secret change, a stuck task, a collector change) or bringing back an environment that the nightly schedule or a destroy has stopped. It asks which, checks that a restart is the right fix, and gives the steps in order. The person runs every workflow.
---

# /restart-environment

"Restart" means one of two different things here, so ask first. The sources are
`docs/infra-operations.md` ("Which workflow to run", "After every apply of an environment",
"Queued runs") and `docs/ci-cd.md` (the workflow table).

```
/restart-environment [env] [services|start]
```

## Ground rules

- **The person dispatches every workflow.** Give the inputs and wait for each result.
- **One environment at a time, with its full set of backend regions.** Ask for the regions.
  Don't guess them.
- **Deploy, promote and restart share one lock per environment.** A third run started while one
  is queued replaces the queued one without an error (`docs/infra-operations.md`, "Queued runs").
  Check nothing else is running for the environment first.

## 1. Which restart?

Ask, unless it's already clear:

- **A. Restart the running services**: the environment is up, and its tasks need to start
  again.
- **B. Bring a stopped environment back**: the nightly schedule stopped it (dev, sbx, stg), or
  it was destroyed "for now" (`/destroy-environment`).

## 2A. Restart the running services

**First check that a restart is the fix.** `restart-live-backend` restarts each service **on its
current task definition**, with no new build:

| What changed | Is a restart enough? |
|---|---|
| A secret value in Secrets Manager (`/rotate-secret` procedure A) | **Yes**, for the services that hold it |
| The collector's image or config | **Yes**, after the `terraform-live-backend` apply: `service = otel-collector` moves it to the latest revision |
| A failed index build (`index_problem`) after fixing its cause | **Yes**, for that service |
| A stuck or unhealthy task | Often, but find the cause in its logs first (`docs/infra-operations.md`, "Finding a request in the logs"). A task that fails at start will fail again |
| An env var, model, CPU or memory (tfvars, or a GitHub value that feeds an env var) | **No.** Run `terraform-live-backend` apply, then `deploy-live-backend` (dev, sbx, stg) or `promote-live-backend` from stg (prod) |
| Application code | **No.** That's a deploy (or a promote in prod) |
| Service-token keys | **No.** Follow `/rotate-secret` D, which needs a rollout |
| A change to the identity stack (a pool, an app client) | **No.** The backend and the edge read its SSM parameters at apply time: run `terraform-live-backend` apply, then a deploy (or a promote in prod), then `terraform-live-edge` apply with the full `backend_regions` (its Lambda@Edge functions carry the pools' client IDs) |

Then give the run:
1. `restart-live-backend`: `environment`; `service` = `all` or a comma-separated list of
   runtimes. Name both a service and its worker when both hold the changed value (e.g.
   `discover,discover-worker`). `aws_regions` = every active region.
2. It restarts the services in parallel, waits for them to be stable, then runs the smoke job
   (`/api/health` and the anonymous `/users/me` check). Ask for the result. If a service doesn't
   become stable, the ECS circuit breaker rolls it back. Look at that service's logs before trying
   again.

prod is allowed here: a restart starts no new build.

## 2B. Bring a stopped environment back

1. **Check the state.** A plan shows what's missing:
   `terraform-live-all` with `action = plan`, the environment and the full `backend_regions`. On a
   fully stopped environment, edge and frontend show *Partial plan* until the backend exists.
2. **Mind the schedule** (dev, sbx, stg). The scheduled start runs the same thing from the default
   branch (`terraform-live-all`, `apply`, `deploy = true`). Today dev, sbx and stg all start at
   15:00 and stop at 22:00 IST. Confirm in `infra-live-scheduler/terraform/tfvars/<env>.tfvars`.
   - If the next scheduled start is soon, waiting may be simplest.
   - **A start outside the window is stopped again by the next scheduled stop.** For a longer
     window, run `terraform-live-scheduler` with `action = apply`, `schedule_enabled = false`
     and the **full** `target_aws_regions` first (its default is `ap-south-1`). Afterwards, the
     same with `schedule_enabled = true`.
3. **Start it:** `terraform-live-all` with `action = apply`, the full `backend_regions`, the same
   `bootstrap_region` as before (`auto` unless one was named), and `deploy = true`. It runs
   backend (all regions) → edge → frontend → deploy backend → deploy frontend. The destroy deleted
   the ECR images, so the deploy builds them again.
   - The run first checks each region's identity stack (`terraform-live-identity`) and stops if
     one is missing. A destroy never removes it, so this only fails for a region never applied
     there: apply `terraform-live-identity` for that region first.
   - **prod** (only after a "for now" destroy, since it's never scheduled): the run applies only
     infrastructure. Every prod apply needs a successful stg apply of the same commit first. Then
     run `promote-live-backend` and `promote-live-frontend` from stg. That copies stg's images, so
     **stg must be up** with the release you want.
4. **After the apply:**
   - **dev and sbx:** the NAT gateways have new IPs. Put them in the Atlas IP access list and
     remove the old ones (`docs/infra-operations.md`, "After every apply"). Until then, the
     services can't reach MongoDB and their health checks fail.
   - **stg and prod:** nothing to do for Atlas. Terraform re-creates the PrivateLink endpoint.
   - If you rotated a secret by hand while the environment was down: the secrets were re-filled from
     GitHub on apply, so check that GitHub has the current value (`/rotate-secret` procedure A).
5. **Check:** the run's smoke job passed, `https://<host>` loads and sign-in works.

## 3. Finish

Summarise:
- which runs were made, in which environment and regions, and their results
- anything left: Atlas IPs, the schedule turned off and to turn back on, a service that didn't
  become stable
