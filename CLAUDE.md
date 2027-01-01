# Superpower — Claude Code Instructions

## Working directory

Always make changes directly in this repository's checkout.
Do **not** use git worktree isolation (`isolation: "worktree"`) — edits must land here, not in a throwaway worktree.

## Working rules

- **Don't commit.** Leave changes uncommitted in the working tree and say what's uncommitted at
  the end; the person commits. Don't offer to commit either.
- **Don't write to GitHub.** No push, PR, comment, review, merge, update-branch or settings change,
  even when `gh` is signed in: it may be a different account from the one the person uses for
  this repository. Give them the `git` / `gh` commands to run. Read-only queries (PR state,
  checks, run logs) are fine.
- **Run the narrow checks for what changed** (the `./check.sh` groups a change touches, or
  `terraform test` / `terraform fmt` in one stack). Run the full `./check.sh` only when asked, and
  say that it hasn't been run.

## Operating model

Design fixes and docs for how the project is actually run:

- **One operator.** One person is the GitHub admin and owns every AWS account, so there are no
  approvers: don't propose CI approvals, required reviews or required-checks rulesets.
- **One AWS account per environment** (dev, sbx, stg, prod), so every promote crosses accounts
  (`ecr_pull_account_ids`).
- **Whole environments are applied and destroyed**, account services included. There's no
  long-lived baseline stack, with one exception: under the Amazon Cognito plan
  (`docs/cognito-auth-plan.md` 6.1–6.6; phases 1a and 1b built, not yet applied; no replicas
  for now, decision 5) every environment gets an
  `infra-live-identity` stack (the user pools with their app clients, domains, SES,
  Google provider, WAF in stg and prod, the Pre sign-up and Pre token generation triggers, the
  deletion ledger, and Security Hub and AWS Config in stg and prod) that the environment workflows and the scheduler never destroy, plus a
  `local` identity environment, for the local stack, in dev's AWS account.
- **Database:** stg and prod each have one Atlas M10 cluster in `ap-south-1`, reached by the
  PrivateLink endpoint Terraform makes (`atlas.tf`), and are served from `ap-south-1` only
  (`served_from` in `shared/routing.json`). prod's connection budget is 1050 (70% of M10); move to
  M20 to grow. dev and sbx use Atlas M0 over the public endpoint, and the NAT IPs go into their
  Atlas IP access list by hand after each apply. Per-location storage (Cognito plan phase 5) is
  one Atlas cluster per region (decided 2026-12-30, DB-01 option B), not a Global Cluster.
- **No environment holds data to keep yet,** so changes need no data migrations or legacy
  compatibility. Change this line once one does.
- **Deferred production-readiness findings:** the ones marked ⏸ Deferred in
  `docs/production-readiness-review.md` (DR-01, CI-02, CI-05, SEC-04, SEC-08, SEC-09, MOB-01,
  TF-02, and CI-01's `main`-only branch rule) and the open parts of WAF-01 and CI-13 are the owner's
  decision to do later. Don't propose them as next work unless asked; mention them only as
  deferred.

## Project structure

- `frontend/` — React app (Vite; each page is registered in `src/pages.config.ts`)
- `frontend-app/` — React Native app: a phone-width port of `frontend/` (same pages/colors; palette
  generated from `frontend/src/index.css` via `yarn theme:sync`). Conventions in
  `frontend-app/CLAUDE.md` — port web page changes there too.
- `backend/` — the FastAPI services (`users`, `children`, `onboarding`, `discover`, `grow`,
  `transform`, `release`, `shared`; `python backend/tools/services.py` lists them), each but `shared`
  with its own MongoDB database (PyMongo async) and a worker; `backend/common/` is the package
  they share (`buddy-common`). Conventions in `backend/CLAUDE.md`
- `infra-live-backend/` — Terraform for AWS backend (ECS, ALB, ECR, ElastiCache)
- `infra-live-frontend/` — Terraform for S3 frontend hosting
- `infra-live-edge/` — Terraform for CloudFront + WAF + DNS
- `infra-live-scheduler/` — Terraform for the schedules and Lambda that start and stop the
  non-prod environments (by dispatching the Full Stack workflow)
- `infra-live-identity/` — Terraform for the long-lived Amazon Cognito stack (user pools,
  triggers, SES, deletion ledger, and the compliance evidence: Security Hub, Config), never destroyed by a workflow; `modules/` holds the modules
  the stacks share
- `scripts/` — the deploy, drift and smoke helpers the workflows source (each with a
  `*.test.sh`), the sync scripts, the end-to-end runs (`scripts/e2e/`), the mobile app's Maestro
  runner (`maestro.sh`), the CI helpers (`ci-start-mongo.sh`, `ci-wait-stack.sh`,
  `ci-install-maestro.sh`, `install-backend-service.sh`, `audit-backend-services.sh`), the repo
  consistency checks (`check-service-lists.sh`, `check-skill-paths.py`) and the
  local stack's setup and checks (`local-keys.py`, `local-aws-setup.py`, `check-local-stack.py`)
  — a change to a helper that has a `*.test.sh` updates that test in the same change
  (`./check.sh scripts` runs them and shellcheck)

## Coding standards

- `backend/CLAUDE.md`, `frontend/CLAUDE.md` and `frontend-app/CLAUDE.md` hold this project's
  specific coding-standards checklists (FastAPI conventions; React/Tailwind conventions; React
  Native/NativeWind port conventions) — loaded automatically whenever work touches those
  directories, so new code follows them from the start.
- `modules/CLAUDE.md` holds the Terraform rules for every stack and module; each
  `infra-live-*/CLAUDE.md` imports it and adds that stack's notes. `.github/CLAUDE.md` holds the
  GitHub Actions workflow rules.
- Run `/standards-review` to audit *existing* code against those same checklists on demand
  (after a batch of changes, or a periodic sweep). It reports and changes nothing.

## Skills

Skills (`.claude/skills/<name>/SKILL.md`) are guided workflows, started with `/<name>` or when a
request matches their description. They edit the repo and run checks, but they don't commit, and
they leave workflows, applies and AWS, Atlas and GitHub writes to the person.

Operating an environment:

| Skill | For |
|---|---|
| `/new-environment` | Add an environment name, or set one up in a new AWS account: walks through `docs/environments.md`, makes the code changes, lists the manual steps |
| `/restart-environment` | Restart a running environment's services, or bring back one the schedule or a destroy stopped; checks a restart is the right fix |
| `/destroy-environment` | Tear an environment down for now or for good, or drop one backend region; lists what's lost, then the plan-destroy and destroy steps |
| `/scale-service` | Change a backend service's task range, CPU or memory: shows the tier it affects, checks the MongoDB connection budget and Fargate quota, edits the tfvars |
| `/rotate-secret` | Rotate a secret or key in one environment (service secret, origin-verify, service-token, PAT, Atlas key, Google client, Cognito web client), without handling the values |
| `/diagnose-incident` | From a symptom or alarm to its cause: log queries and checks, the LLM kill switch when needed, then the skill that fixes it |
| `/rollback-release` | Undo a bad frontend or backend release: compares the two commits (API, validators, events), then the revert-or-redeploy steps, prod via stg |

Development:

| Skill | For |
|---|---|
| `/add-backend-service` | Add a FastAPI service: settles the design, builds the package and every list that names the services (routes, events, deletion, compose, Terraform, workflows), runs the narrow checks, lists the rollout |
| `/standards-review` | Audit backend, frontend, frontend-app or infra code against the checklists (report only) |

Keeping them current:

- **Skills name real paths, and a check keeps them honest.** `scripts/check-skill-paths.py`
  fails when a repo path, reference file or workflow named in inline code in `.claude/skills/`
  doesn't exist (`./check.sh scripts`, and CI's `lambda-edge-test` job; its tests are
  `scripts/check-skill-paths.test.sh`). So a change that renames or moves a doc, script, workflow
  or Terraform file also updates every skill that names it (`grep -rn '<old name>'
  .claude/skills/`).
- **Write paths in a skill in full from the repo root** (`frontend/src/…`, not `shared/…`) so
  they're checked. A line, range or anchor after a path is fine (`:12`, `:12-20`, `#a-heading`).
  Names must match exactly, case included, as on Linux CI.
- **The check doesn't cover doc section titles** a skill quotes, or what a skill says: update
  those by hand.
- **Adding a skill:** its row in the right table here, in the root `README.md` ("Working with
  Claude Code") and in `CODE_QUALITY_STANDARDS.md` §12, then `./check.sh scripts`.

## Common commands

Backend (run from `backend/`, with the dev venv: `python3.13 -m venv .venv && .venv/bin/pip install
-r requirements-dev.txt -r requirements-lint.txt -r requirements-test.txt`; `requirements-dev.txt`
is exactly the union of every service's `<svc>/requirements.txt`. The security tools in
`requirements-security.txt` go in a venv of their own, `.venv-security`, since checkov and semgrep
pin packages the services can't share; `check.sh` makes both):

```
python -m common.serve <svc>                # a service (the containers' command): public app on 8000,
                                            #   internal app on 8001
python -m <svc>.worker                      # its worker (every service but shared)
ruff check .                                # lint (ruff format . to auto-format)
mypy tools/ common/ && mypy <svc>/          # type check
python tools/import_contracts.py            # import-linter: common never imports a service,
                                            #   services never import each other
pytest                                      # common/tests + tools/tests (CI: --cov=common --cov-branch
                                            #   --cov-fail-under=99)
pytest <svc>/tests --cov=<svc> --cov-branch --cov-fail-under=99   # one service's tests
MONGODB_TEST_URI="mongodb://localhost:27017/?directConnection=true" REDIS_URL=redis://localhost:6379 pytest
                                            # + real-Mongo/Valkey tests (CI always runs these;
                                            #   never point MONGODB_TEST_URI at a real cluster)
python tools/export-openapi.py --service <svc> > openapi/<svc>.json   # after changing a route
```

Locally the services run in Docker Compose, not from the venv. After a spec changes, run
`node scripts/sync-api-clients.mjs` (regenerates both apps' clients; CI runs it with `--check`):
a route change updates the spec and both clients together. `scripts/e2e/full-journey.py` calls
every public route but Google sign-in and the email change (Moto can't run it); add a new
route there too.

Frontend (run from `frontend/`):

```
npm run dev         # Vite dev server
npm run build       # production build
npm run lint        # eslint (lint:fix to auto-fix)
npm run typecheck   # tsc --noEmit: app, node and e2e configs, and frontend-app/e2e-stand-in
npm test            # vitest
npm run test:e2e    # Playwright against a stubbed API (frontend/e2e/FLOWS.md, coverage floor)
```

Mobile app (run from `frontend-app/`; its commands and conventions are in
`frontend-app/CLAUDE.md`). Its Maestro flows run from the repo root on a booted emulator or
simulator, against the stand-in API (`frontend-app/e2e-stand-in/`), which `maestro.sh` starts:

```
bash scripts/maestro.sh android|ios        # the smoke set, on a debug build (Metro)
MAESTRO_SUITE=full bash scripts/maestro.sh ios               # every flow
MAESTRO_BUILD=release bash scripts/maestro.sh android        # a Release test build, as CI
MAESTRO_FLOWS="flows/kids/KID-03-order-game-won.yaml" bash scripts/maestro.sh ios   # only these
```

The flows and pitfalls are in `docs/mobile-ui-test-plan.md`; running them like CI, locally and on
CI, in `docs/maestro-runs.md`.

Every check CI runs, locally: `./check.sh <group>...` (`./check.sh --list` names the groups;
`--parallel` runs them side by side, each into `.check-logs/<group>.log`). The `e2e` group runs
only when named or with `RUN_E2E=1`, and `maestro-android` / `maestro-ios` only when named or with
`RUN_MAESTRO_ANDROID=1` / `RUN_MAESTRO_IOS=1`. The full run is slow; run the groups a change
touches. Details in `docs/code-quality.md`.

Full stack, from the repo root (no profiles: Moto starts with the rest), in one of two modes
(`docs/getting-started.md`, "Manual and test modes"): `docker compose up -d --build` is the manual
mode (`.env`'s Atlas URIs and real S3 bucket); `docker compose --env-file .env --env-file .env.test up -d --build` is
the test mode (the `mongo` container and Moto), the only one the e2e scripts accept. Laying
`docker-compose.cognito.yml` over either (`-f docker-compose.yml -f docker-compose.cognito.yml …
--force-recreate`) signs in on the `local` identity environment's real pools instead of Moto's
(mode 2, `docs/getting-started.md`; the e2e scripts refuse it).

Country/region routing data: edit only `shared/routing.json`, then run
`node scripts/sync-routing.mjs` (regenerates `backend/common/regions_data.py`,
`backend/users/app/countries_data.py` and the frontends' `countries.ts`/`locationHint.ts`; CI runs it with `--check`). See `shared/README.md`.

## Environment & ports

- Copy `.env.example` → `.env` (root, read by Docker Compose; the committed `.env.test` is
  layered on it for the test mode) and fill in secrets — see the inline comments for the
  LLM-provider, Google and S3 setup (signing in locally needs no key: Moto's Cognito).
  Tests don't read it: they use `MONGODB_TEST_URI`/`REDIS_URL`.
- Host ports: gateway (the API, `http://localhost:8088/api/v1/...`) `8088`, frontend (Vite dev
  server, or nginx behind the Compose `frontend` service) `5173`, MongoDB `27017`, Valkey `6379`,
  Moto `5050`: the defaults, each changed in `.env` with `GATEWAY_PORT`, `FRONTEND_PORT`,
  `MONGO_PORT`, `VALKEY_PORT` or `MOTO_PORT` (`check.sh` follows the Mongo and Valkey ones). The
  services' own ports (8000 public, 8001 internal) stay inside the containers.
- `docker-compose.yml` (project `superpower`) starts `mongo` (single-node replica set), `valkey`,
  `local-keys` (one-shot: service-token keys), each service and its worker (with the
  heartbeat health check ECS uses, the `x-worker-healthcheck` anchor), the `gateway` (nginx; `local/gateway/nginx.conf` is generated from
  `shared/service-routes.json` by `node scripts/sync-gateway.mjs`, plus a local-only `/auth/*`
  route to `local-signin`, the dev-only sign-in, `backend/tools/local_signin.py`), `frontend`,
  and Moto (SNS, SQS, S3, SES, Cognito): the `moto` service, built from `local/moto/Dockerfile`
  (Moto with the token trigger's claims, `backend/tools/moto_server.py`), and the one-shot
  `moto-setup` (`scripts/local-aws-setup.py`: topics, queues, buckets, a user pool per location,
  the deletion ledgers, SES; it writes the services' Cognito settings to the `local_cognito`
  volume, which each command sources), which every service waits for.
- Each service but `shared` has its own database, named after it. Make a local user with
  `printf '%s' "$PASSWORD" | docker compose exec -T users sh -c '. /cognito/cognito.env; exec
  python -m users.seed "$@"' - in you@example.com`, then sign in at
  `http://localhost:8088/auth/signin` (`docs/cognito-auth-plan.md` 6.3, mode 1).
- Without `REDIS_URL` (or while Valkey is down), rate limits and the LLM hourly limit are
  counted per task.
- A workflow that calls one of this repository's own stack workflows passes `secrets: inherit`;
  without it the called jobs got their environment's variables but empty secrets
  (`.github/zizmor.yml` allows it for those three callers only).
