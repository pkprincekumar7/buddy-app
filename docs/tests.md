# Tests

The test suites in this repo:

| Suite | Where it runs (`check.sh` group; `check.yml` job) |
|---|---|
| Backend (pytest) | `backend-test`; `backend-test`, `backend-service` |
| Web frontend, component tests (Vitest) | `frontend`; `frontend-test` |
| Web frontend, browser tests (Playwright) | `playwright`; `frontend-e2e-shard`, `frontend-e2e` |
| Mobile app (Jest) | `app`; `frontend-app-test` |
| Mobile app on a device (Maestro) | `maestro-android`, `maestro-ios`; `maestro` (calls `maestro.yml`) |
| Lambda@Edge and CloudFront Function (Node's test runner) | `scripts`; `lambda-edge-test` |
| Script tests (`scripts/*.test.sh`) and the scheduler's `test_dispatcher.py` | `scripts`; `lambda-edge-test` |
| Terraform (`terraform test`) | `terraform`; `terraform-test` |
| End to end on the local stack (`scripts/e2e`) | `e2e`; `e2e` |

The groups are listed in `check.sh` (`ALL_GROUPS`, line 68; `./check.sh --list`). `e2e`
and the two Maestro groups are opt-in: they run only when named, or with `RUN_E2E=1`,
`RUN_MAESTRO_ANDROID=1` or `RUN_MAESTRO_IOS=1`.

## Backend (pytest)

The backend is `common` (the shared package) plus one package per service (users,
children, onboarding, discover, grow, transform, release, shared; `python
backend/tools/services.py` lists them). `common`'s and the tools' tests run together; each
service's tests run on their own, with their own coverage gate.

Install the dev venv (once): `requirements-dev.txt` is the union of every service's pins
(`tools/tests/test_dev_requirements.py` keeps it exact):

```bash
cd backend && python3.13 -m venv .venv && \
  .venv/bin/pip install -r requirements-dev.txt -r requirements-test.txt
```

Run `common`'s and the tools' tests, then one service's:

```bash
cd backend && .venv/bin/pytest common/tests tools/tests --cov=common --cov-branch --cov-report=term-missing --cov-fail-under=99 -q
cd backend && .venv/bin/pytest children/tests --cov=children --cov-branch --cov-report=term-missing --cov-fail-under=99 -q
```

To install one service alone, the way its image does (`buddy-common` from a wheel built from
this tree, then its own `requirements.txt`), use a fresh venv and run
`bash scripts/install-backend-service.sh <service> backend/requirements-test.txt`.

### Live tests (MongoDB, Valkey)

Tests marked `live_service` need a real MongoDB replica set and Valkey. They run against
`MONGODB_TEST_URI` (never `MONGODB_URI`) and `REDIS_URL`, and skip without them. Point them at
the compose services — never a real cluster; each test uses throwaway databases:

```bash
docker compose up -d mongo valkey
cd backend && MONGODB_TEST_URI="mongodb://localhost:27017/?directConnection=true" \
  REDIS_URL=redis://localhost:6379 .venv/bin/pytest common/tests tools/tests -q
```

`REQUIRE_LIVE_SERVICES=1` turns a skipped `live_service` test into a failure, so a run can't
pass without exercising the real servers.

### Coverage

Gated at 99% line + branch coverage: `common` in the `common/tests tools/tests` run, and each
service in its own run. The pytest settings (test paths, `pythonpath`, the `live_service`
marker, warning filters) are in `backend/pyproject.toml`.

### CI

In [`check.yml`](../.github/workflows/check.yml), after `backend-lint` passes:
- `backend-test` runs `common`'s and the tools' tests with the dev venv;
- `backend-service` is a matrix with one job per service (found by `tools/services.py
  --json`): it installs the service alone with `scripts/install-backend-service.sh`, then runs
  mypy, its tests with the 99% gate, and checks `backend/openapi/<service>.json` is up to date;
- `backend-services` is the one stable check name over the matrix.

Each job starts real MongoDB 8.0 (a single-node replica set, started by
`scripts/ci-start-mongo.sh` because service containers can't pass `--replSet`) and Valkey 8.0
— no mocking. Locally, `docker compose up -d mongo valkey` gives the same, and Moto for SNS,
SQS and S3 runs from the venv (docs/getting-started.md); `scripts/check-local-stack.py` checks
all three.

### End to end (the local stack)

`scripts/e2e/full-journey.py`, `account-deletion.py` and `convergence.py` run against the
compose stack in test mode (`docker compose --env-file .env --env-file .env.test up -d`)
through the gateway (`journey.py` is the journey they share, and runs on its own too). They
refuse a stack on Atlas or a real bucket. They make real LLM calls with the keys in `.env`.
`./check.sh e2e` runs the three (`RUN_E2E=1 ./check.sh` runs them after the other checks);
see [getting-started.md](getting-started.md). CI runs them too, in
check.yml's `e2e` job, with an LLM key of its own from the `ci` environment
([ci-cd.md](ci-cd.md)).

---

## Lambda@Edge functions (Node test runner)

Two suites, one per function ([cognito-auth-plan.md](cognito-auth-plan.md) 5.1, 5.2):

- [`jwt-validator-lambda.test.js`](../infra-live-edge/functions/jwt-validator-lambda.test.js):
  the Cognito access-token check on `/api/*` against pools signed with keys generated per run
  (issuer, `kid`, `token_use`, `client_id`, expiry and its leeway, `alg`, tampering, a key from
  another pool), routing by the pool to its region (503 for a region with no backend), the
  runtime JWKS fetch for an unknown `kid` (once a minute per pool; 503 when it fails), the
  CSRF rule (`Origin`, `Sec-Fetch-Site`), the `__Host-access` cookie and the mobile
  `Authorization: Bearer` path, and the `X-Origin-Verify` carry-over.
- [`token-handler-lambda.test.js`](../infra-live-edge/functions/token-handler-lambda.test.js):
  the web token handler on `/auth/*` with Secrets Manager and Cognito faked: the sign-in
  redirect (PKCE, `state`), the callback's checks and code exchange, the refresh
  (`GetTokensFromRefreshToken`, 401 and 503 cases), sign-out, each cookie's attributes, and
  the CSRF rule.

Both render the actual `.tpl` through a real `terraform apply`
([`render-template.js`](../infra-live-edge/functions/render-template.js), not a hand-rolled
reimplementation of HCL's `templatefile()`), so they exercise exactly what gets deployed.

Run locally (needs `terraform` on `PATH` and Node 22+):

```bash
node --test infra-live-edge/functions/jwt-validator-lambda.test.js infra-live-edge/functions/token-handler-lambda.test.js
```

[`spa-rewrite.test.js`](../infra-live-edge/functions/spa-rewrite.test.js) covers the
CloudFront Function's SPA fallback (plain Node, no Terraform):

```bash
node --test infra-live-edge/functions/spa-rewrite.test.js
```

### CI

Runs in the `lambda-edge-test` job ("Lambda@Edge Unit Tests") in
[`check.yml`](../.github/workflows/check.yml) — sets up Node 22 and Terraform, then runs the
commands above, and the token handler's local stand-in's tests
(`node --test local/token-handler/server.test.js`, the local stack's mode 2). The same job also runs the script tests and the dispatcher test (below), the
routing and gateway sync checks (`scripts/sync-routing.mjs --check`,
`scripts/sync-gateway.mjs --check`), the service-list check, ShellCheck and actionlint. This
job has no `needs:` dependency on the lint jobs, so it runs in parallel with them. Locally,
`./check.sh scripts` runs the same set.

---

## Script tests and the scheduler dispatcher

Nine `scripts/*.test.sh` files test the deploy, drift, smoke and release scripts against fake
CLIs (no AWS, nothing real changed). Each runs on its own:

```bash
bash scripts/ecs-services.test.sh     # likewise drift, smoke, valkey-capacity, …
for t in scripts/*.test.sh; do bash "$t" || break; done
```

The scheduler's dispatcher Lambda has a plain Python test:

```bash
python3 infra-live-scheduler/lambda/test_dispatcher.py
```

Both run in CI in the `lambda-edge-test` job, and locally in `check.sh`'s `scripts` group.

---

## Terraform (`terraform test`)

Each module (`modules/*`) and the five stacks (`infra-live-backend`, `-edge`, `-frontend`,
`-scheduler`, `-identity`, each under `terraform/`) run `terraform test` against a mock AWS provider: no
credentials, nothing created. Then each stack runs once per environment with that
environment's tfvars and `tests/envs/<env>.tftest.hcl`:

```bash
cd modules/<name> && terraform init -backend=false && terraform test
cd infra-live-backend/terraform && terraform init -backend=false && \
  terraform test -test-directory=tests/envs -filter=tests/envs/dev.tftest.hcl -var-file=tfvars/dev.tfvars
```

The environments are dev, sbx, stg and prod; the scheduler has no prod. CI runs them in the
`terraform-test` job in [`check.yml`](../.github/workflows/check.yml); locally, `./check.sh
terraform` (with fmt, validate and tflint).

---

## Mobile app (`frontend-app`) — Jest

About 90 test files under `frontend-app/__tests__/` (`App.test.tsx`) and `frontend-app/src/`,
run with Jest 30 + React Native Testing Library (`@testing-library/react-native`;
`jest.config.js` maps `.css` imports to a stub, so components that pull in NativeWind's
`global.css` load):

```bash
cd frontend-app && yarn test
```

### CI

Runs as `yarn test:coverage --ci` in the `frontend-app-test` job ("Frontend App Tests (Jest)", once `frontend-app-lint` passes) in
[`check.yml`](../.github/workflows/check.yml), and in `check.sh`'s `app` group. It fails
below `jest.config.js`'s `coverageThreshold` (lines 87%, statements 85%, functions 79%,
branches 72%).

---

## Mobile app on a device — Maestro

73 flows in `frontend-app/.maestro/flows/` drive the app on an emulator or simulator against a
stand-in API. `scripts/maestro.sh` starts the stand-in, builds and installs the test build,
and runs the flows (the smoke set by default; `MAESTRO_SUITE=full` runs every flow):

```bash
bash scripts/maestro.sh android   # or ios (macOS only)
```

In `check.sh` they're the opt-in `maestro-android` and `maestro-ios` groups (named, or
`RUN_MAESTRO_ANDROID=1` / `RUN_MAESTRO_IOS=1`), with a booted emulator or simulator. In CI,
`check.yml`'s `maestro` job calls `maestro.yml` with the smoke suite on each platform whose
`MAESTRO_ANDROID_SMOKE` / `MAESTRO_IOS_SMOKE` variable is `true`; `maestro.yml` also runs every
flow on Mondays where `MAESTRO_*_FULL_WEEKLY` is `true`. See
[mobile-ui-test-plan.md](mobile-ui-test-plan.md) and [maestro-runs.md](maestro-runs.md).

---

## Web frontend (`frontend/`) — Vitest and Playwright

**Component tests**: Vitest + Testing Library in jsdom (`frontend/vitest.config.ts`), files
`src/**/*.test.{ts,tsx}` next to the code. No browser, server or API:

```bash
cd frontend && npm test
```

**Browser tests**: Playwright in `frontend/e2e/`, the real app served by Vite against a
stubbed API (`e2e/fixtures.ts`), so no backend, database or account is needed. Chromium only.
`frontend/playwright.config.ts` has a `phone` project (375 px, the flow tests) and three
layout projects at 375, 768 and 1280 px (`layout.spec.ts` only). About 520 tests:

```bash
cd frontend && npm run test:e2e        # npm run test:e2e:ci: coverage and its floor
```

Coverage is gated: at least 93% of `src` lines (`e2e/coverage-floor.mjs`).

### CI

In [`check.yml`](../.github/workflows/check.yml): `frontend-test` runs `npm test` once
`frontend-lint` passes. The browser tests run in 4 shards side by side
(`frontend-e2e-shard`, `npm run test:e2e:shard`), then `frontend-e2e` merges their coverage
(`npm run test:e2e:merge`) and checks the floor (`node e2e/coverage-floor.mjs`). Locally,
`check.sh`'s `frontend` group runs `npm test` and its `playwright` group runs
`npm run test:e2e:ci`.

See [`frontend/TESTING.md`](../frontend/TESTING.md), [`frontend/e2e/FLOWS.md`](../frontend/e2e/FLOWS.md)
(the flow inventory) and [web-ui-test-plan.md](web-ui-test-plan.md).
