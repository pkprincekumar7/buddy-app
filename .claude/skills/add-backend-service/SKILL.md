---
name: add-backend-service
description: Guide adding a new FastAPI service to Superpower's backend, from design questions through the service package, its routes, events, deletion handling, local stack, Terraform, workflows and tests, to the checks and the per-environment rollout. It makes the repo changes, runs the narrow checks, and gives the person the Atlas, GitHub and workflow steps.
---

# /add-backend-service

A service is listed in more places than CI can find from the tree. This skill makes every
change, then catches anything missed with a grep. The sources are `backend/CLAUDE.md` (how a
service is built), `docs/backend-design.md` (the design: events §7, deletion §10.3, internal
calls §13), `docs/infra-operations.md` ("Adding a backend service") and `modules/README.md`.
Follow `backend/CLAUDE.md`, `modules/CLAUDE.md` and `.github/CLAUDE.md` while editing.

```
/add-backend-service [name]
```

## Ground rules

- **Plan before writing code.** Settle the design questions (step 1) with the person first.
- **Edit the repo and run the narrow checks only.** Don't commit, run the full `./check.sh` unless
  asked, or run applies, deploys or AWS, Atlas or GitHub writes. Hand those to the person.
- **Never hand-edit generated files.** `local/gateway/nginx.conf`, the apps' API clients and the
  OpenAPI specs come from scripts.

## 1. Design questions

Ask, in one message:

1. **Name and purpose.** The name must be lowercase letters and digits, starting with a letter:
   a Python package that is also used in AWS names. It can be **at most 10 characters**. The
   longest AWS name is a target group, `<APP_NAME>-<service>-<env>-xxxx`, which has a 32-character
   limit, and `docs/environments.md` §2 budgets for `onboarding` (10) as the longest name. A longer
   name means re-checking every environment's `APP_NAME` + environment length.
2. **HTTP or worker-only?** Does it serve public routes (`app/main.py`), internal routes
   (`/internal/*`, Cloud Map), or both?
3. **Database:** does it own data? If it has no database, it has no worker either (like `shared`).
4. **Events:** what does it publish (each event type has one producer), and what does it consume?
5. **User data:** does it hold anything personal? Then it must take part in account deletion.
6. **LLM jobs:** does it generate? Then it's a generating service, with the LLM keys and the
   generation switch.
7. **Who calls it:** the web and mobile apps (public routes), other services (internal calls), or
   neither.
8. **Closest existing service** to copy the shape from: `users` (a plain CRUD service with a
   database), `discover` (generating), or `shared` (no database).

## 2. The service package

Create `backend/<svc>/` by the layout in `backend/CLAUDE.md`:
- `app/main.py` (two apps, `PolicyRouter` with a policy on every route),
  `app/runtime.py` (`ServiceSettings` subclass, `Runtime`), `app/store.py` (collections,
  validators, `ensure_*`), `worker.py` (outbox relay, consumer, heartbeat) unless it has no
  database, `requirements.txt` (with exactly one `buddy-common[...]==X.Y.Z` line), `tests/`.
- `backend/tools/services.py` finds it from the tree, so CI's service matrix, `check.sh` and the import
  contracts pick it up with no list to edit. Run `python tools/services.py --check`.
- `backend/requirements-dev.txt` must stay exactly the union of every service's
  `requirements.txt`.
- Tests at the 99% coverage floor: `pytest <svc>/tests --cov=<svc> --cov-branch --cov-fail-under=99`.

## 3. Cross-cutting wiring

| Concern | What to change |
|---|---|
| **Public routes** | `shared/service-routes.json` (priority, target, 1–3 path patterns; the ALB allows 5 condition values per rule). Then `node scripts/sync-gateway.mjs`. Export the spec with `python tools/export-openapi.py --service <svc> > openapi/<svc>.json`, then `node scripts/sync-api-clients.mjs`. Add the routes to `scripts/e2e/full-journey.py`. Large request bodies may need `large_body_paths` in `infra-live-edge/terraform/waf.tf`, and a new method may need the CORS list in `response_headers.tf` |
| **Access** | Every route declares a policy from `backend/common/authz.py` (`signed_in()`, `require_self(...)`) or `public()` from `backend/common/routers.py`. There are no roles: a route reaches only the caller's own data, filtered by `{location, user_id}`: `user_id` is the token's `uid` claim and `location` its pool (`Caller` in `backend/common/authz.py`; `docs/cognito-auth-plan.md` 4.10, 5.3) |
| **Events** | `backend/common/events/catalogue.json`, plus a schema per event in `backend/common/events/schemas/`. Handlers must be safe to run twice (§7.4). Topics, queues and local Moto setup all follow from the catalogue |
| **Deletion** | A service with user data goes in `PARTICIPANTS` in `backend/common/deletion.py`, in `data_services` and `user.deletion_requested`'s consumers in `backend/common/events/catalogue.json`, in `DELETION_PARTICIPANTS` on the `users` service in `docker-compose.yml`, and in `deletion_participants` in `infra-live-backend/terraform/services.tf`. It also registers its export part with `add_export_route` from `backend/common/export.py` on its internal router, naming every collection it owns (not its copies), with a test that calls `assert_exports_only_the_users_own` from `backend/common/export_testing.py`; `users` asks every participant for it. Otherwise it goes in `NOT_PARTICIPANTS` with a reason. A test checks this |
| **Local stack** | Its service (and worker) in `docker-compose.yml`, copied from the closest service (`SERVICE`, `MONGODB_DB_NAME`, `INTERNAL_SIGNING_KID`, the heartbeat health check for the worker), and its name in `SERVICES` in `scripts/local-keys.py` |
| **Dependabot** | Its folder in the pip `directories` in `.github/dependabot.yml`, and the folder count in that file's comment and in `CODE_QUALITY_STANDARDS.md` ("all nine folders") |

## 4. Infrastructure and workflows

Follow `docs/infra-operations.md` → "Adding a backend service":
- `local.split_services` in `infra-live-backend/terraform/services.tf`. Its place is its deploy
  order. Add it to `generating_services` if it generates. `worker_services` and
  `internal_services` are derived (every service but `shared`), so exclude it there the same way
  if it has no worker or no internal routes.
  Add its extras to `service_http_environment`, `service_worker_environment`, `secret_keys` and
  `task_policies`.
- The `runtime_sizes` tier it falls into follows from its kind. Re-check the MongoDB connection
  budget in **every** environment's tfvars, because a new service adds tasks (see `/scale-service`
  step 3). A plan fails if one environment's budget is exceeded.
- `infra-live-backend/terraform/tests/stack.tftest.hcl`: the runtime, target-group and ingress
  lists name every service.
- The `service` help text in `deploy-`, `restart-` and `promote-live-backend.yml`, in deploy order
  (`scripts/check-service-lists.sh` checks it).
- The worker tier description in `variables.tf`'s `runtime_sizes`, if the tier membership changed.

## 5. Catch what's missed

Grep for a sibling service and compare each hit with the new one:

```bash
git grep -n -w '<closest service>' -- ':!docs/' ':!backend/<closest service>/' ':!frontend*/src/' ':!*.lock' ':!sbom-*'
```

Every list that names all the services should now name the new one too. Then update the docs
that describe the set of services (`docs/backend-design.md`, `docs/data-residency.md`,
`docs/infra-operations.md`). Don't hand-edit generated files.

## 6. Checks

Run the groups the change touches, not the full `./check.sh`:
- `./check.sh backend-lint api scripts terraform` (service tree, import contracts, OpenAPI in
  sync, gateway and service lists, Terraform tests)
- the new service's tests (above) and `backend-test` for `common` if `common` changed
- `./check.sh frontend app` if the API clients changed

Leave everything uncommitted.

## 7. Rollout, for the person

Per environment, in order (`docs/infra-operations.md`, "Adding a backend service"):
1. **Atlas:** a database user `<APP_NAME>-<env>-<svc>` with `readWrite` plus `collMod` on its own
   database only. Add its connection string to the `MONGODB_URIS` GitHub secret. Where that
   secret is keyed by region (an environment with one Atlas cluster per region,
   `GLOBAL_ROUTING_MONGO_ATLAS.md`), make one user per region instead,
   `<APP_NAME>-<env>-<svc>-<region>`, restricted to that region's cluster, and add each string to
   its region's entry. The backend apply refuses to fill any secret if a service is missing from
   the region's entry.
2. GitHub: any new secret or variable, documented in `docs/ci-cd.md`.
3. `terraform-live-backend` apply in every active region. It creates the ECR repository, secret,
   service-token keys, queues and target group. Then `terraform-live-edge` apply if `waf.tf` or
   `response_headers.tf` changed, with the **full** `backend_regions` and the same
   `bootstrap_region` as its last apply. In prod, each apply needs the same commit applied to
   stg first, through the same stack.
4. `deploy-live-backend` with `service` = the new runtimes and `aws_regions` = every active
   region (dev, sbx, stg), or for prod, `promote-live-backend` from stg the same way. The
   `aws_regions` default is only `ap-south-1`.
5. Check `/api/health` and one of its routes.

## 8. Finish

Summarise:
- the files created and changed, grouped as in steps 2–4
- the check results
- the per-environment rollout steps still to run
- any design question left open
