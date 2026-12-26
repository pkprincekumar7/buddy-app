---
name: rollback-release
description: Guide rolling a Superpower environment back from a bad release, for the frontend, the backend or both. It finds the release to return to, checks what changed between the two commits (API, database validators, events), recommends a revert or a direct rollback, and gives the workflow runs in order. The person runs every workflow and every GitHub write.
---

# /rollback-release

The frontend and the backend roll back differently. The frontend has a rollback workflow that
needs no rebuild. The backend has none: it's rebuilt from an earlier commit, or in prod promoted
from what stg runs. The sources are `docs/infra-operations.md` ("`deploy-live-backend`",
"Rolling the frontend back", "Which workflow to run") and `docs/ci-cd.md`.

```
/rollback-release [env] [frontend|backend|both]
```

## Ground rules

- **The person runs every workflow and every GitHub write** (a revert PR, a tag, a merge). You
  may read the repo and run `git log` / `git diff` locally. Don't commit, push, tag or open PRs.
- **prod gets backend releases only by promote from stg.** A prod backend rollback means stg runs
  the good release first.
- **Deploy, promote and restart share one lock per environment.** Check nothing else is running
  for it.

## 1. Understand what's wrong

Ask, in one message:

1. **Environment**, and **what's broken**: the web app, the API, a worker, or all of it.
2. **The bad release and the last good one**, if known. Otherwise find them:
   - **Frontend:** the `rollback-live-frontend` run log lists the saved releases. The live
     commit is in `/{app}/{env}/edge/deployed_git_sha` (SSM, `us-east-1`).
   - **Backend:** the image tag `<YYYYMMDD>-<short-sha>` on each service's task definition (in
     the deploy run's summary table, or the ECS console). Check whether the deploy left **mixed
     images**: a failed service was already rolled back by the circuit breaker, so only the others
     run the new code.
3. **Is it the release at all?** A secret, a scale limit, Atlas or an LLM provider can break
   things too. If nothing was released just before it broke, use `/restart-environment` or look at
   the logs instead.

## 2. Check what the rollback crosses

With both commits known, run these locally (read-only) and summarise the risk:

```bash
git log --oneline <good>..<bad>
git diff --stat <good> <bad> -- backend/openapi/ frontend/src/api frontend-app/src/api
git diff <good> <bad> -G 'jsonSchema|ensure_validated_collection' -- backend/   # validators, wherever they live
git diff --stat <good> <bad> -- backend/common/events/
```

Look for:
- **API changes.** If the frontend rolls back but the backend doesn't, the old frontend must still
  work with the current API. In the other direction, the current frontend mustn't call routes or
  fields the old backend lacks. Roll both back if they changed together.
- **Database validators.** On startup, each service applies **its own** `$jsonSchema` validators
  (`Runtime.prepare()`). An older backend puts the older validators back. Documents the bad release
  wrote with new fields or values can then fail on their next update. If the diff touches
  validators, say so and plan with the person (often: roll forward with a fix, not back).
- **Events.** A new event type or schema in `backend/common/events/` that the bad release already
  published may sit in queues the old consumers can't handle. Check the DLQs after the rollback.
- **Indexes** added by the bad release stay. That's harmless: an older release builds nothing new
  and only checks its own indexes exist.

## 3. Choose how

**Frontend (any environment, prod included):** `rollback-live-frontend` with the environment and
the good commit's full SHA, or empty for the newest saved release that isn't live. It puts the
saved files back with no rebuild and records the SHA as `deployed_git_sha`, so a later promote
from this environment promotes what's live. Only the last 10 releases are kept. An older one has
to be deployed (or promoted) again.

**Backend: recommend one of these:**

- **Revert and redeploy (usually the right one).** The person reverts the bad commits on `main`
  (a PR), then runs `deploy-live-backend` from `main` for the affected services in every active
  region. The code, the workflows and the infrastructure stay current, and the revert is on record.
- **Deploy the good commit directly (faster, for an outage).** The person creates a tag (or
  branch) at the good commit and runs `deploy-live-backend` with "Use workflow from" set to it.
  Deploys accept a branch or a tag, not a bare SHA. The signature check accepts both. Note: this
  runs **that commit's** workflow and build, so check `git diff <good> <bad> -- .github/ scripts/`
  first. Then revert on `main` anyway, so the next deploy doesn't bring the bad code back.
- **prod:** roll stg back first, by either route above. Then `promote-live-backend` from stg to
  prod for the same services. Promote copies stg's running images by digest.

For both, name the runtimes: `service` = `all`, or the affected services with their workers.
A deploy rebuilds and rescans the image, so it can fail on a newly published CVE. If that blocks an
urgent rollback, tell the person rather than suggesting a way around the scan.

**Both frontend and backend:** roll back the backend first if the API changed in a way the old
frontend needs. Otherwise roll back the frontend first, since it's the faster step and needs no
rebuild.

## 4. Check

- The run's smoke job passed, and its summary table shows every service on the good image (no
  mixed images).
- The original symptom is gone, and the DLQs and the `failed-jobs` / `index-problems` alarms are
  quiet.
- For a direct deploy from a tag: the revert is on `main` before the next ordinary deploy.

## 5. Finish

Summarise:
- what was rolled back, in which environment and regions, from which commit to which
- the risks found in step 2, and anything still to watch
- what's still to do: the revert PR, deleting the tag, a stg-then-prod promote
