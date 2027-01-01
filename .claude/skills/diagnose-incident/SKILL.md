---
name: diagnose-incident
description: Guide finding the cause of a Superpower incident from its symptom (5xx errors, slowness, 401/403s, an alarm email, stuck jobs, missing events, runaway LLM spend). It gives the person the log queries and console checks to run, reads the results, offers the generation kill switch when needed, and hands off to the skill that fixes the cause.
---

# /diagnose-incident

This skill finds the cause, then hands off to the skill that fixes it. The sources are
`docs/infra-operations.md` ("Finding a request in the logs", "Pausing LLM generation",
"Key resource settings", "Scaling"), the alarm definitions themselves
(`infra-live-backend/terraform/cloudwatch.tf`, `infra-live-backend/terraform/canary.tf`,
`infra-live-edge/terraform/alarms.tf`, `infra-live-edge/terraform/log_retention.tf`,
`modules/events`, `modules/ecs-service`, each with an `alarm_description`), and
`CODE_QUALITY_STANDARDS.md` §10 (the SLOs).

```
/diagnose-incident [env] [symptom or alarm name]
```

## Ground rules

- **Read-only, apart from the kill switch.** Give the person the queries and commands to run and
  ask for the results. Don't restart, scale, roll back or change anything yourself. The fix
  belongs to the skill you hand off to.
- **The kill switch is the one change you may suggest straight away**, when LLM spend or a provider
  is the problem (step 4). It's reversible, and the person runs it.
- **No personal data in the chat.** Ask for counts, routes, status codes, `request_id`s and log
  lines with the `user` hash, not emails, names or children's details.
- **Alarms exist only in stg and prod** (`enable_basic_alarms` / `enable_all_alarms` are off in
  dev and sbx). There, go straight to the logs.

## 1. Pin down the symptom

Ask, in one message:

1. **Environment and region(s).** Is every region affected, or one?
2. **What's seen**: the alarm name from the email, or the symptom (errors, slowness, sign-in
   failing, jobs not finishing, data not showing up in another part of the app).
3. **Since when**, and **what changed just before**: a deploy, promote, apply, secret rotation,
   or the scheduled start. A change right before the symptom is the first suspect.
4. **A `request_id`** if there is one: the `X-Request-Id` response header, or the app's error report.

## 2. Match the symptom to where to look

| Symptom / alarm | Look at first | Likely causes |
|---|---|---|
| `alb-5xx`, `cloudfront-5xx`, users see errors | The "failing" Logs Insights query (5xx by route), then the `request_id` trace | A bad release (one route or service), a down dependency (Mongo, Valkey, a provider), tasks crashing |
| `alb-healthy-hosts-<runtime>`, `no-tasks-<runtime>` | The ECS service's events and stopped-task reasons, then that runtime's log group | A task failing at start: a missing secret value, a signing key, Mongo unreachable (dev/sbx: the Atlas IP list after an apply), an image the signature check refused |
| `api-canary` | The canary's runs in the Synthetics console (`api-health-<env>`, that region): the status each run got | A 403 is the origin-verify header (a rotation not applied in that region, `/rotate-secret` C); a 5xx or timeout is the `shared` service or the ALB, so its `alb-healthy-hosts-shared` and `no-tasks-shared` alarms. The canary calls the ALB directly, so CloudFront and Lambda@Edge aren't in its path |
| `alb-slow`, slow pages, the API p95 over 500 ms | The "slowest routes" query; the runtime's CPU and memory; the scaling alarms (`…-high`, `…-sustained`) | At `max_capacity` → `/scale-service`; a slow Mongo query or a missing index (`index-problems`); LLM latency on generating routes (judge those separately) |
| 401s for everyone | Which layer answers: Lambda@Edge logs (`us-east-1` and the edge regions) or the services' `cognito jwks fetch failed` warnings; the pools' JWKS (`https://cognito-idp.<region>.amazonaws.com/<pool id>/.well-known/jwks.json`); the services' `COGNITO_POOLS` and `COGNITO_CLIENT_IDS` (from the identity stack's SSM parameters, `docs/infra-operations.md`) | A pool's issuer or client ID the services don't have (the identity stack changed, the backend not applied and rolled out since); the services unable to reach a pool's JWKS (a 503, not a 401, when they hold no keys at all). At the edge (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`) the same: the pools' issuers, client IDs and keys are built in at the edge apply (`infra-live-edge/terraform/identity.tf`), so an identity change needs a `terraform-live-edge` apply too; a key Cognito rotated is fetched by the function (a 503 when that fetch fails). The web app's refresh and sign-in failing is the token handler (`infra-live-edge/functions/token-handler-lambda.js.tpl`, log group `/aws/lambda/us-east-1.<app>-<env>-token-handler` in the edge region): `refresh_unavailable` is Cognito, a failed secret read is its role or the secret |
| Sign-in or refresh fails in one region's locations, `cognito-pre-token-errors-<region>`, `cognito-pre-token-throttles-<region>` | The Pre token generation trigger's log group (`/<app>/<env>/identity/pre_token`, the pool's region) and its Lambda `Errors`, `Throttles` and `Duration`; the Cognito service health in that region | The trigger failing, timing out or throttled: it runs on every token, so every sign-in and refresh of that region's pools stops (`docs/cognito-auth-plan.md` section 10). In stg and prod the two alarms email `OPS_EMAIL` (`infra-live-identity/terraform/alarms.tf`); a throttle means the account's Lambda concurrency in that region is used up (raise the quota). A Cognito regional outage: nothing to fix, no replicas (decision 5) |
| Google sign-in refused for an invited user | The Pre sign-up trigger's log group (`/<app>/<env>/identity/pre_signup`): the outcome on each line | No invited account with that email in that location's pool (they picked another country, `docs/cognito-auth-plan.md` 4.1, 4.11), or the Google email isn't verified. An expired `COGNITO_GOOGLE_CLIENT_SECRET` fails every Google sign-in (`/rotate-secret` G) |
| `403 account_not_linked` | The user in that pool (`AdminGetUser`): has it a well-formed `custom:uid`? | A user made by hand in the console, not by `users.invite`: the Pre token generation trigger adds no `uid` claim (`modules/cognito/functions/pre_token.py`). Delete it and invite them with `python -m users.invite` |
| `403 location_not_served` | The services' `token for a location this region doesn't serve` warnings (the `location` field) and the region that logged them; the commit the edge (`terraform-live-edge`) and that region's backend were last applied and deployed from | The edge sent a location to a region that doesn't hold its data: the edge and the backend disagree about `shared/routing.json`. Usually `served_from` changed (the switchover in `GLOBAL_ROUTING_MONGO_ATLAS.md`, Step 5) and only one side was applied, or a region runs an older backend image than the edge's commit. Apply the edge and roll out the backend from the same commit (`terraform-live-edge` with the full `backend_regions`, then `deploy-live-backend`, or the promotes in prod). A few at a switchover are expected |
| 403s on `/api/*` | The response body | `country_not_supported` is the WAF geo block, which is expected. A bare 403 from the ALB is the origin-verify header: a rotation half done (`/rotate-secret` C) |
| `jobs-waiting`, `pending-jobs-high`, `processing-stuck`, `failed-jobs` | The generating worker's logs; queue depth; the kill switch's value | Workers at `max_capacity`, a provider failing or slow, the switch left off, Spot reclaims |
| `pending-jobs-missing` | That worker's logs | The worker stopped reporting its metric. Is it running at all? |
| `events-dlq-depth`, `events-oldest-message` | The consumer's logs for the failing event type | A handler failing on a payload (a bad release, or a schema mismatch after a rollback) |
| `outbox-stale`, `outbox-set-aside` | The producing service's worker logs | The relay stopped, SNS refused a publish, or a row was set aside as too large |
| `index-problems` | `db.index_builds.find({status: "failed"})` in that service's database | An option conflict or duplicates under a new unique index (`docs/infra-operations.md`, "MongoDB indexes") |
| `valkey-…`, `valkey-degraded`, `redis-connections` | The Valkey metrics, and the services' logs for Valkey errors | Valkey full (`noeviction` refuses writes) or down. Rate limits and the LLM hourly limit then fall back to counting per task |
| `mongo-unreachable`, `valkey-unreachable` | Logs Insights on the services' log groups for `dependency_unreachable`: the service, the `reason` (timeout or the error) and the log stream (the task) | One task: its network or connection pool, so replace it (`/restart-environment`). Every task: Mongo (Atlas status, PrivateLink in stg/prod, the IP access list in dev/sbx) or Valkey (its alarms) itself. `/health` doesn't check them, so the ALB keeps the tasks in service |
| `valkey-replication_lag` (prod) | The primary's `EngineCPUUtilization`, network and memory | The primary too busy to feed the replica, or a large write burst. A failover now would lose the lagged writes (rate-limit counters) |
| `log-retention-failed` | The sweeper's log (`/<app>/<env>/edge/log-retention`, `us-east-1`): the region and error | A region's API refused (an opt-in region, throttling); it retries the next day. Until then new Lambda@Edge or canary log groups have no retention |
| `llm-tokens` | Generation logs by service and user hash | A loop, abuse, or a large legitimate peak → step 4 |
| `users-deletion-stuck` | users-worker's `users.deletion.stuck` lines: `waiting_for=` names the participants that haven't confirmed (the account record's `deletion.expected` vs `confirmed`), or `cognito` | A participant's consumer failing on `user.deletion_requested`; or Cognito refusing `AdminDeleteUser` (`waiting_for=cognito`) |
| `users-deletion-not-started` | users' (the API's) `users.deletion.not_started` lines: the user id and location, and `error_type` (an `IdentityError`: Cognito didn't answer; `DeletionUnavailable`: the ledger) | A person deleted their Cognito user themselves and `GET /users/me` couldn't start the account deletion. Once Cognito or the ledger answers again, start it with `python -m users.delete <location> <uid>` (`docs/infra-operations.md`); it's safe to repeat |
| `scheduler-dispatch-failed` | The dispatcher Lambda's log group | An expired `GIT_ACTIONS_PAT` (`/rotate-secret` E). The environment didn't start or stop |

For any alarm not in the table, read its `alarm_description` in the Terraform files above and
start from what it measures.

## 3. Run the checks

Give the person the exact commands, filled in for the environment, and read the results with them:
- **Logs Insights**, across `/ecs/<app>/<runtime>/<env>` for the runtimes involved: the queries in
  `docs/infra-operations.md` ("Finding a request in the logs"). These trace a `request_id`, list
  the slowest routes and count 5xx responses by route. A `request_id` follows the work through
  internal calls, jobs and events.
- **ECS**: the service's events, desired and running counts, stopped-task reasons, and which image each
  service runs. Mixed images after a failed deploy mean one service was rolled back.
- **Recent changes**: the Actions runs for the environment in the last day.
- **The dashboard** (prod, and stg if enabled) for the overall picture.

Narrow it down one step at a time: which region, which runtime, which route or event, which
change. Say what each result rules in or out.

## 4. Stop the bleeding, if needed

- **LLM spend running away, or a provider misbehaving:** pause generation with the kill switch,
  in every backend region of the environment (`docs/infra-operations.md`, "Pausing LLM
  generation"). Give the exact `aws ssm put-parameter … --value false` command. New generations get
  `503 generation_paused`, and running jobs finish. Note when it was paused. It never resets by
  itself, so resuming is part of finishing.
- **A bad release that broke things for everyone:** go to `/rollback-release` straight away. Don't
  wait for the full diagnosis.

## 5. Hand off

Once the cause is clear, name the fix and the skill:

| Cause | Next |
|---|---|
| A bad release | `/rollback-release` |
| A stuck or crashed task, a secret just changed | `/restart-environment` (A) |
| At capacity, out of memory | `/scale-service` |
| A secret wrong, expired or half rotated | `/rotate-secret` |
| The environment stopped or half up | `/restart-environment` (B) |
| A code bug in a service | A fix on a branch, following `backend/CLAUDE.md`, then a deploy (or a promote in prod) |

## 6. Finish

Summarise:
- the symptom, the cause, and the evidence (queries and results, with no personal data)
- what was done to stop the impact (the kill switch: when, and whether it's resumed)
- the fix and who runs it
- anything worth a follow-up: a missing alarm, a runbook gap, a test that would have caught it
