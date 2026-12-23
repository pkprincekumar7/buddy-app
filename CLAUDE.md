# Superpower — Claude Code Instructions

## Working directory

Always make changes directly in this repository's checkout.
Do **not** use git worktree isolation (`isolation: "worktree"`) — edits must land here, not in a throwaway worktree.

## Project structure

- `frontend/` — React app (Vite; each page is registered in `src/pages.config.ts`)
- `frontend-app/` — React Native app: a phone-width port of `frontend/` (same pages/colors; palette
  generated from `frontend/src/index.css` via `yarn theme:sync`). Conventions in
  `frontend-app/CLAUDE.md` — port web page changes there too.
- `backend/` — the FastAPI services (`auth`, `users`, `children`, `onboarding`, `discover`, `grow`,
  `transform`, `release`, `shared`; `python backend/tools/services.py` lists them), each but `shared`
  with its own MongoDB database (PyMongo async) and a worker; `backend/common/` is the package
  they share (`buddy-common`). Conventions in `backend/CLAUDE.md`
- `infra-live-backend/` — Terraform for AWS backend (ECS, ALB, ECR, ElastiCache)
- `infra-live-frontend/` — Terraform for S3 frontend hosting
- `infra-live-edge/` — Terraform for CloudFront + WAF + DNS
- `infra-live-scheduler/` — Terraform for the schedules and Lambda that start and stop the
  non-prod environments (by dispatching the Full Stack workflow); `modules/` holds the modules
  the stacks share
- `scripts/` — the deploy, drift and smoke helpers the workflows source (each with a
  `*.test.sh`), the sync scripts, the end-to-end runs (`scripts/e2e/`), the mobile app's Maestro
  runner (`maestro.sh`), the CI helpers (`ci-start-mongo.sh`, `ci-wait-stack.sh`,
  `ci-install-maestro.sh`, `install-backend-service.sh`, `audit-backend-services.sh`) and the
  local stack's setup and checks (`local-keys.py`, `local-aws-setup.py`, `check-local-stack.py`)

## Coding standards

- `backend/CLAUDE.md`, `frontend/CLAUDE.md` and `frontend-app/CLAUDE.md` hold this project's
  specific coding-standards checklists (FastAPI conventions; React/Tailwind conventions; React
  Native/NativeWind port conventions) — loaded automatically whenever work touches those
  directories, so new code follows them from the start.
- Run `/standards-review` to audit *existing* code against that same checklist on demand (e.g.
  after a batch of changes, or a periodic sweep) — see
  `.claude/skills/standards-review/SKILL.md`.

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
every public route but Google sign-in; add a new route there too.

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
the test mode (the `mongo` container and Moto), the only one the e2e scripts accept.

Country/region routing data: edit only `shared/routing.json`, then run
`node scripts/sync-routing.mjs` (regenerates `backend/common/regions_data.py`,
`backend/auth/countries_data.py` and the frontends' `countries.ts`/`locationHint.ts`; CI runs it with `--check`). See `shared/README.md`.

## Environment & ports

- Copy `.env.example` → `.env` (root, read by Docker Compose; the committed `.env.test` is
  layered on it for the test mode) and fill in secrets — see the inline comments for JWT,
  `EMAIL_HMAC_PEPPER`, LLM-provider, Google and S3 setup.
  Tests don't read it: they use `MONGODB_TEST_URI`/`REDIS_URL`.
- Host ports: gateway (the API, `http://localhost:8088/api/v1/...`) `8088`, frontend (Vite dev
  server, or nginx behind the Compose `frontend` service) `5173`, MongoDB `27017`, Valkey `6379`,
  Moto `5050`: the defaults, each changed in `.env` with `GATEWAY_PORT`, `FRONTEND_PORT`,
  `MONGO_PORT`, `VALKEY_PORT` or `MOTO_PORT` (`check.sh` follows the Mongo and Valkey ones). The
  services' own ports (8000 public, 8001 internal) stay inside the containers.
- `docker-compose.yml` (project `superpower`) starts `mongo` (single-node replica set), `valkey`,
  `local-keys` (one-shot: service-token keys and `JWT_PUBLIC_KEYS` from `JWT_PRIVATE_KEY`), each
  service and its worker (with the heartbeat health check ECS uses, the `x-worker-healthcheck`
  anchor), the `gateway` (nginx; `local/gateway/nginx.conf` is generated from
  `shared/service-routes.json` by `node scripts/sync-gateway.mjs`), `frontend`, and Moto (SNS,
  SQS, S3): the `moto` service, built from `local/moto/Dockerfile`, and the one-shot `moto-setup`
  (`scripts/local-aws-setup.py`: topics, queues, buckets), which every service waits for.
- Each service but `shared` has its own database, named after it. Allow-list a local email with
  `docker compose exec auth python -m auth.seed` (reads `LOCAL_ALLOWED_EMAIL`).
- Without `REDIS_URL` (or while Valkey is down), rate limits are counted per task and the
  authorization check falls back to asking auth, with a local cache.
- A workflow that calls one of this repository's own stack workflows passes `secrets: inherit`;
  without it the called jobs got their environment's variables but empty secrets
  (`.github/zizmor.yml` allows it for those three callers only).
