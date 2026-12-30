# Code Quality, Security, Testing and Performance Standards

Stack: Python 3.13 / FastAPI backend services (MongoDB Atlas + Valkey), React + TypeScript web frontend
(Vite), React Native app (`frontend-app/`), Terraform infrastructure (AWS, multi-region), GitHub
Actions CI/CD.

This document is a **code-quality analysis**: what the repo enforces today, and the verified
gaps against the target standard, each with how to close it. Status was checked against the code
on **2026-12-20**, and again on 2026-12-23 for the items corrected then (the mypy counts among them; the Ruff count is from 2026-11-30) — re-verify before acting on an item, and update the status when one is closed.

Status legend: ✅ in place · ⚠️ partial · ❌ missing

---

## Table of Contents

1. [Status Summary](#1-status-summary)
2. [GitHub Repository Configuration](#2-github-repository-configuration)
3. [Code Review Standards](#3-code-review-standards)
4. [Backend — Python / FastAPI](#4-backend--python--fastapi)
5. [Frontend — React + TypeScript](#5-frontend--react--typescript)
6. [Infrastructure — Terraform](#6-infrastructure--terraform)
7. [Container Security](#7-container-security)
8. [Testing](#8-testing)
9. [API Quality](#9-api-quality)
10. [Performance](#10-performance)
11. [Security — Cross-Cutting](#11-security--cross-cutting)
12. [Documentation Standards](#12-documentation-standards)
13. [Dependency Management](#13-dependency-management)
14. [Observability and Error Monitoring](#14-observability-and-error-monitoring)
15. [CI/CD Pipeline](#15-cicd-pipeline)
16. [Exception and Suppression Process](#16-exception-and-suppression-process)

---

## 1. Status Summary

### Already enforced

| Area | What runs today | Where |
|---|---|---|
| Backend lint / format / types | `ruff check`, `ruff format --check`, `mypy tools/ common/` and `mypy <service>/` per service (non-strict), import-linter service boundaries | `check.yml` → `backend-lint`, `backend-service` |
| Backend tests | pytest, **99% line + branch coverage gate** on `common` and on each service, real Mongo/Valkey integration tests in CI | `check.yml` → `backend-test`, `backend-service` |
| Frontend lint / types / build | ESLint, Prettier check, `tsc`, build, bundle-size budget (≤ 1.4 MB), both apps' generated API clients in sync | `check.yml` → `frontend-lint` |
| Frontend (web) tests | Vitest component tests; Playwright against a stubbed API, sharded, with a line-coverage floor (92%, a ratchet) | `check.yml` → `frontend-test`, `frontend-e2e-shard`, `frontend-e2e` |
| React Native app | ESLint, Prettier check, `tsc`, Jest unit tests with a coverage floor (a ratchet), Maestro flows on a device | `check.yml` → `frontend-app-lint`, `frontend-app-test`, `maestro` (smoke sets, one call to `maestro.yml`, each platform behind `MAESTRO_ANDROID_SMOKE` / `MAESTRO_IOS_SMOKE`); every flow in `maestro.yml` by hand or weekly, the weekly full run taking the smoke set's place where `MAESTRO_ANDROID_FULL_WEEKLY` / `MAESTRO_IOS_FULL_WEEKLY` is `true` |
| Edge, scripts, scheduler | edge function tests, every `scripts/*.test.sh`, the scheduler dispatcher's tests, ShellCheck, actionlint, the `shared/routing.json` and `shared/service-routes.json` sync checks, the Claude skills' paths | `check.yml` → `lambda-edge-test` |
| Terraform | `terraform fmt -check`, `terraform validate`, tflint with `.tflint.hcl` (AWS ruleset) on all 4 stacks and each shared module, `terraform test` (mock providers, and each stack once per environment) | `check.yml` → `terraform-lint`, `terraform-test` |
| End to end | `scripts/e2e/` journeys (every public route but Google sign-in) against the compose stack in test mode | `check.yml` → `e2e` |
| SAST | Bandit, Semgrep (`p/security-audit`), CodeQL | `check.yml` → `security-scan`, `codeql` |
| Secrets | Gitleaks (full history, `.gitleaks.toml`) | `check.yml` → `security-scan` |
| Dependencies | pip-audit, npm audit, yarn audit, Retire.js, Trivy (deps + licenses), Dependency Review | `check.yml` |
| IaC security | Checkov + `trivy config` on all 4 modules | `check.yml` → `security-scan` |
| Containers | Hadolint (the backend and frontend Dockerfiles; not `local/moto`'s), Trivy image scan, Dockle and an SBOM for every service image; base images pinned by digest | `check.yml` → `security-scan`, `image-scan` |
| DAST / API contract | committed `backend/openapi/<service>.json` drift check per service, Spectral lint, Nuclei against the compose stack's gateway | `check.yml` → `backend-service`, `dast` |
| Pre-commit | Husky: lint-staged (`frontend/src`) + ruff on staged backend files; `pre-commit` framework: file hygiene + ruff | `frontend/.husky/`, `.pre-commit-config.yaml` |
| Auth | Amazon Cognito user pools, one per location: Cognito signs and rotates the tokens, 5-minute access tokens, refresh-token rotation, revocation; every service checks the access token against the pools' JWKS; deny-by-default access policies; Valkey-backed rate limits, signed service-to-service calls | `infra-live-identity/`, `modules/cognito/`, `backend/common/cognito.py`, `backend/common/authz.py`, `backend/common/limiter.py`, `backend/common/internal_client.py` |
| Transport | CloudFront `redirect-to-https`, HTTPS-only origin, ALB HTTPS-only (443), HSTS 2 years + `includeSubDomains` (no `preload`: it takes only an apex domain) | `infra-live-edge`, `infra-live-backend` |
| Deploy safety | ECS circuit breaker with automatic rollback; deploy waits for steady state, then smoke-tests the public path through CloudFront | `modules/ecs-service`, `deploy-live-*`, `promote-live-*`, `restart-live-backend`, `rollback-live-frontend`, `scripts/smoke.sh` |
| prod gates | prod gets backend and frontend releases only by promote from stg; a prod apply needs a successful stg apply of the same commit; a prod `destroy` runs only with `confirm: destroy prod` | `scripts/workflow-inputs.sh` (`check_deploy_environment`, `check_stg_first`, `check_destroy_confirmation`), called by the `terraform-live-*` and deploy workflows |
| Drift | Daily `terraform plan -refresh-only` of every deployed stack (a stack with no state counts as not deployed) | `terraform-drift.yml`, `scripts/drift.sh` |

### Open gaps (priority order)

| # | Gap | Current state | Target | Section |
|---|---|---|---|---|
| 1 | Unit-test coverage threshold (web) | Vitest (9 test files) runs with no coverage threshold; Playwright and the app's Jest have floors | A `--coverage` threshold, once a baseline exists | [8](#8-testing) |
| 2 | mypy strict | `strict = false` — **581 errors** on `tools/ common/` and **711** across the nine services under `--strict` | `strict = true` | [4](#4-backend--python--fastapi) |
| 3 | Ruff `S` + `ANN` rules | Not selected — **139 findings** outside the tests | Selected, findings fixed | [4](#4-backend--python--fastapi) |
| 4 | Readiness endpoint | Only each service's `/health` (liveness) and shared's `/api/health` (build info) | `/health/ready` checking Mongo + Valkey | [4](#4-backend--python--fastapi) |
| 5 | Error monitoring | OpenTelemetry tracing in the backend; no Sentry | Sentry (backend + frontends) | [14](#14-observability-and-error-monitoring) |
| 6 | CODEOWNERS | `.github/CODEOWNERS` missing | Present | [2](#2-github-repository-configuration) |
| 7 | Branch protection | Not verifiable from the repo | 1 review, CI required, no force-push | [2](#2-github-repository-configuration) |
| 8 | Pre-commit secrets + Terraform fmt | Gitleaks and `terraform fmt` run in CI only | Also on commit | [11](#11-security--cross-cutting) |
| 9 | Accessibility lint | No `eslint-plugin-jsx-a11y` (web) or `eslint-plugin-react-native-a11y` (app) | Recommended rules on | [5](#5-frontend--react--typescript) |
| 10 | Conventional Commits / CHANGELOG | Commit messages are free-form (`Updated code.`); no `CHANGELOG.md` | Conventional Commits + release-please | [2](#2-github-repository-configuration), [12](#12-documentation-standards) |
| 11 | READMEs | Missing in `backend/`, `infra-live-*/` (4) and `scripts/` | One per runnable directory | [12](#12-documentation-standards) |
| 12 | ADRs | No `docs/adr/` | MADR records for major decisions | [12](#12-documentation-standards) |
| 13 | RFC 7807 errors | FastAPI `{"detail": ...}` shape | Problem Details (breaking change) | [9](#9-api-quality) |
| 14 | Schemathesis / k6 / Lighthouse | None configured | Advisory runs against staging | [9](#9-api-quality), [10](#10-performance) |
| 15 | Prettier `trailingComma` | Not set in `frontend/.prettierrc` | `"all"` | [5](#5-frontend--react--typescript) |

---

## 2. GitHub Repository Configuration

### CODEOWNERS ❌

Create `.github/CODEOWNERS`:

```
# Auth is security-sensitive
/backend/common/authz.py              @prince-els
/backend/common/cognito.py            @prince-els
/modules/cognito/                     @prince-els
/backend/common/internal_client.py    @prince-els
/infra-live-edge/functions/           @prince-els

# Infrastructure changes require infra owner review
/infra-live-backend/                  @prince-els
/infra-live-frontend/                 @prince-els
/infra-live-edge/                     @prince-els
/infra-live-scheduler/                @prince-els

# CI/CD pipeline changes
/.github/workflows/                   @prince-els
```

### Branch protection rules ⚠️ (GitHub setting — not verifiable from the repo)

Configure on GitHub → Settings → Branches (or a ruleset) for `main`:
- Require 1 approved review before merging
- Dismiss stale reviews on new pushes
- Require status checks, by the jobs' names (which GitHub matches, not the job IDs): Backend Lint,
  Backend Tests, Backend Services, Frontend Lint, Frontend Tests (Vitest), Frontend Browser Tests
  (Playwright), Frontend App Lint, Frontend App Tests (Jest), Lambda@Edge Unit Tests, Terraform
  Lint, Terraform Test, Security Scan, Image Scan, DAST & API Spec, End-to-End Journeys, CodeQL,
  Dependency Review
- No force-push, no deletion

### Dependabot ✅

`.github/dependabot.yml` opens one minor/patch pull request per ecosystem and each major on its
own, every update waiting out a 7-day cooldown (security updates don't wait):
- **Weekly:** GitHub Actions (their SHA pins and version comments), pip (every backend requirements file together, since `requirements-dev.txt` must stay their exact union; a major is one PR per package across all nine folders), npm for `frontend/` and `frontend-app/`, the Dockerfiles' base images and `docker-compose.yml`'s images.
- **Monthly:** the Terraform providers (the committed `.terraform.lock.hcl` files), for every stack and module.

`frontend-app/`'s React Native and Expo packages move as one platform: their patches come in
`mobile-platform-patches`, anything bigger in `mobile-platform`, to upgrade with native builds and
a device test. The Expo SDK 59 pins (`react`, `react-native`, `react-native-gesture-handler`,
`react-native-reanimated`/`react-native-worklets`, `react-test-renderer`) are held with
`@dependabot ignore` comments on their PRs, not in `dependabot.yml`, until an Expo SDK upgrade.
Python and Node take no new major (Python no new minor), nor do the local `mongo` and `valkey`,
which mirror production. `buddy-common` is ignored: it's built from `backend/common`, never
fetched from PyPI.

### Git workflow conventions ⚠️

Branches currently follow `feature/...`. Commit messages do **not** follow a convention (recent
history is `Updated code.`), which blocks automated changelogs (Section 12).

**Branch naming:**

| Prefix | Purpose |
|---|---|
| `feature/<short-description>` | New features |
| `fix/<short-description>` | Bug fixes |
| `refactor/<short-description>` | Code restructuring, no behaviour change |
| `chore/<short-description>` | Maintenance, dependency updates, config |
| `hotfix/<short-description>` | Urgent production fixes |
| `docs/<short-description>` | Documentation only |
| `release/<version>` | Release preparation |

**Commit message format** — [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <short summary>

[optional body]

[optional footer: BREAKING CHANGE, closes #issue]
```

Types: `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `perf`, `ci`, `revert`

**Merge strategy:**
- Feature/fix/refactor/chore → main: squash merge (the squash title must be a Conventional Commit)
- Hotfix → main: merge commit
- Release → main: merge commit

Keep PRs under **400 lines** of non-generated code (generated: `backend/openapi/*.json`, the
apps' `src/api/generated/`, `backend/common/regions_data.py`, `backend/users/app/countries_data.py`,
the frontends' `countries.ts` / `locationHint.ts`, `local/gateway/nginx.conf`, lock files).

### Release tagging ❌

Releases follow [Semantic Versioning](https://semver.org/). Tags created on `main`:
```
git tag -a v1.4.2 -m "Release v1.4.2"
```
Automate with `release-please` once Conventional Commits are in use (Section 12).

---

## 3. Code Review Standards

Approval requirements (depend on branch protection + CODEOWNERS — Section 2):
- Minimum 1 approved review before merge
- PR author cannot approve their own PR
- Stale reviews dismissed on new pushes
- Reviews completed within 1 business day

Open as **Draft** when work is in progress; convert to "Ready for review" when complete.

The project-specific checklists live in `backend/CLAUDE.md`, `frontend/CLAUDE.md`,
`frontend-app/CLAUDE.md`, `modules/CLAUDE.md` (the Terraform rules, imported by each
`infra-live-*/CLAUDE.md`) and `.github/CLAUDE.md` (the workflow rules). `/standards-review`
audits code against them, with an `infra` scope for Terraform and workflows
(`.claude/skills/standards-review/references/infra-checklist.md`). The list below is the
cross-cutting reviewer checklist.

**Correctness**
- [ ] Logic matches intent in the PR description
- [ ] Edge cases handled (empty inputs, null values, async errors)
- [ ] No silent failure paths
- [ ] Async errors properly awaited and caught

**Security**
- [ ] No hardcoded secrets, tokens, or credentials
- [ ] User input validated at all system boundaries (Pydantic models on every route)
- [ ] MongoDB queries use dict literals — no raw string interpolation
- [ ] Every query is scoped by `location` (multi-region data residency) as well as `user_id`
- [ ] Auth dependency present on all new protected routes
- [ ] New auth-related code reviewed against [OWASP Top 10](https://owasp.org/www-project-top-ten/)

**Testing**
- [ ] New logic has tests; the 99% coverage gate still passes
- [ ] At least one failure/edge case tested, not just the happy path
- [ ] DB-touching behaviour also covered by a `live_service` test (real MongoDB, not mocked)
- [ ] A web change has its Playwright tests and its `frontend/e2e/FLOWS.md` row in the same change;
      the coverage floor still passes (raise it when coverage rises, never lower it)
- [ ] An app change has its Maestro flow and its `frontend-app/.maestro/FLOWS.md` row in the same
      change, and the Jest coverage floor still passes (raise it when coverage rises, never lower it)
- [ ] Test doubles behave like the real service (the Playwright stubs in `frontend/e2e/data/`, Jest
      mocks): a mock that differs lets a test pass against behaviour the service doesn't have
- [ ] No unused exports or unreachable branches left behind (e.g. an empty config table with code
      paths behind it)

**API contracts**
- [ ] Response shape changes are backwards-compatible, or documented as a breaking change
- [ ] The service's `backend/openapi/<service>.json` (`tools/export-openapi.py`) and both apps' generated
      clients (`node scripts/sync-api-clients.mjs`) regenerated in the same change (CI fails on drift)
- [ ] A new endpoint has a stub in `frontend/e2e/data/scenarios.ts` (an unstubbed request fails the
      Playwright test, `api.missing`) and a call in `scripts/e2e/full-journey.py`
- [ ] New endpoints have a `description=` on the route decorator (flows into the OpenAPI spec)
- [ ] Web change ported to `frontend-app/` where applicable (`frontend-app/CLAUDE.md`)

**Infrastructure**
- [ ] Terraform changes include `terraform plan` output in the PR description
- [ ] No new public-facing AWS resources without explicit justification
- [ ] Region data changed only in `shared/routing.json` + `node scripts/sync-routing.mjs`
- [ ] A renamed doc section, workflow, script or file that a skill in `.claude/skills/` names is
      updated there too (`grep -rn '<old name>' .claude/skills/`). The skill path check
      (Section 12) fails on paths and workflows; check quoted section titles by hand

Reviewers should NOT block on: style issues that Ruff/Prettier enforce, or subjective naming
preferences without real ambiguity.

---

## 4. Backend — Python / FastAPI

### Package manager ✅

Each service's `requirements.txt` (its runtime pins) plus `backend/requirements-dev.txt` (their
union, kept exact by `tools/tests/test_dev_requirements.py`), `requirements-lint.txt`,
`requirements-test.txt` and `requirements-security.txt` are the single source of truth, installed
with pip in CI, `check.sh` and the Dockerfile. The security tools go in a venv of their own
(`backend/.venv-security`; a job of their own in CI): checkov pins a `boto3` and semgrep an
OpenTelemetry that conflict with the services' pins. If you later move to uv, add a `[project]` table + `[dependency-groups]`, `uv lock`,
switch every install site in one change, then delete the requirements files.

### Python version pin ⚠️

3.13 is pinned in the Dockerfile and each `setup-python` step, but there is no
`backend/.python-version`. Add one (`3.13`) so local venvs, `uv` and `setup-python`
(`python-version-file: backend/.python-version`) all read the same value.

### Ruff — add security and annotation rules ❌

`select` currently has `E, W, F, I, B, UP, C4, RET, SIM, N`. Enabling `S` and `ANN` on
`backend/` outside the tests today reports **139 findings** — 130 × `ANN401` (`Any`),
5 × `S101` (`assert`), and one each of `S104` (bind to all interfaces), `S105` (hard-coded
password string), `S311` (non-cryptographic random) and `S603` (subprocess).

```toml
[tool.ruff.lint]
select = [
    "E", "W", "F", "I", "B", "UP", "C4", "RET", "SIM", "N",
    "S",    # flake8-bandit — security checks
    "ANN",  # flake8-annotations — type annotations on public functions
]

[tool.ruff.lint.per-file-ignores]
"**/tests/**" = ["S101", "ANN"]   # assert and missing annotations are fine in tests
```

Bandit already runs in CI on `backend/tools/`, `backend/common/` and each service directory
(`bandit -r backend/tools/ backend/common/ <services> -ll -q`, the service list from
`tools/services.py --paths backend/`).

### mypy — enable strict mode ❌

Current config: `strict = false`, `disallow_untyped_defs = false`, `warn_return_any = false`,
`check_untyped_defs = true`. Under `--strict` (mypy 2.4.1), `mypy tools/ common/` today reports
**581 errors in 34 files**, and the nine services (each checked on its own, as CI does) **711
errors in 70 files** (2026-12-23).

Target:

```toml
[tool.mypy]
python_version = "3.13"
strict = true
ignore_missing_imports = true
warn_unused_ignores = true
```

Fix incrementally — enable `disallow_untyped_defs` first (it overlaps with Ruff `ANN`), then
`warn_return_any`, then full `strict`. Do not use `# type: ignore` to get there.

### pip-audit ignores ⚠️

The ignore for `PYSEC-2025-183` lives in one place, `scripts/audit-backend-services.sh`, which both
`check.yml` and `check.sh` run. pip-audit has no config-file option for ignores; record the reason
and a review date in a comment next to it (Section 16).

### Structured logging ✅

`common/logging.py` writes one JSON object per line (`time`, `level`, `logger`, `message`,
`service`, and when known `trace_id`, `span_id`, `request_id`). `RequestIdMiddleware` takes
`X-Request-Id` from the gateway (or makes one) and returns it. Personal-data keys passed in
`extra={...}` are dropped and email-like strings in messages are masked. Never log tokens,
passwords, or full emails.

Log levels: `DEBUG` (local only), `INFO` (normal events), `WARNING` (recoverable issues), `ERROR`
(failures needing attention), `CRITICAL` (service-level failures).

### Health check — add readiness endpoint ❌

Current state: each service's `/health` (liveness, unthrottled, on its public port) and shared's
`/api/health` (build metadata, rate-limited at 30/min per IP). Neither checks dependencies.

Add `/health/ready` to each service with a database: ping MongoDB (`db.command("ping")`) and
Valkey, if one is configured. Return 200 only when both respond, or 503 otherwise. Point the ALB
target-group health check at it, keep `/health` for liveness, and use it for the post-deploy smoke
test (Section 15).

### Tokens ✅

Amazon Cognito signs the tokens and rotates its keys; buddy-app holds no signing keys
(`docs/cognito-auth-plan.md` 5). Access tokens last 5 minutes, refresh tokens 30 days with
rotation (`modules/cognito/main.tf`). Every service checks the access token's pool, signature,
`token_use`, `client_id` and the `uid` claim (`backend/common/cognito.py`), and nothing caches
account state: a locked or deleted user loses access when their access token expires. The old
`auth` service's refresh-token family revocation has no Cognito equivalent; the plan records
that risk (section 10).

### MongoDB-specific standards ✅

The current code follows these; enforce them in review:

- **No raw string interpolation in queries.** Use dict literals only.
- Every query is scoped by `location` (multi-region data residency).
- Every query has a supporting index. Each service creates its collections, validators and
  indexes in `ensure_*()` functions in its `app/` modules (`ensure_accounts()` and
  `ensure_users()` in users' `store.py`, `ensure_children()` and so on elsewhere; one database per service),
  never inline in route handlers.
- Every DB call is `await`ed — PyMongo's async client (`AsyncMongoClient`), no synchronous calls in
  async routes.
- List queries are bounded: `.to_list(limit)` (current pattern), or `.limit()`.

---

## 5. Frontend — React + TypeScript

### Prettier — set trailingComma ❌

`frontend/.prettierrc` currently has `plugins`, `tailwindStylesheet`, `singleQuote`, `semi`,
`printWidth`. Add `"trailingComma": "all"` (the Prettier 3 default — making it explicit prevents
churn if the default changes). `frontend-app/.prettierrc.js` already sets it.

### Accessibility — eslint-plugin-jsx-a11y ❌

**Target: WCAG 2.1 Level AA.** Not installed in `frontend/` or `frontend-app/`.

Web (`frontend/eslint.config.ts`):
```bash
npm install -D eslint-plugin-jsx-a11y
```
```ts
import jsxA11y from 'eslint-plugin-jsx-a11y';

// In the config array:
jsxA11y.flatConfigs.recommended,
```

React Native (`frontend-app/`): `eslint-plugin-react-native-a11y`.

Fix all reported violations before enabling — do not suppress with `eslint-disable`. Lighthouse
accessibility score target: ≥ 90 (advisory).

Until the lint is on, review enforces the rule it would catch most: an icon-only control (a
button or link with no visible text) has an accessible name, `aria-label` on the web and
`accessibilityLabel` in the app.

### Dependency scanning ✅

npm audit, yarn audit, Retire.js, Trivy, CodeQL and Dependency Review already run on every PR.
Snyk would be redundant — only add it if you need its reachability analysis.

---

## 6. Infrastructure — Terraform

Modules: `infra-live-backend`, `infra-live-edge`, `infra-live-frontend`, `infra-live-scheduler`
(each under `terraform/`).

### terraform validate and tflint ✅

`check.yml` → `terraform-lint` runs `terraform validate` (`init -backend=false`) on every stack and
module, and tflint with the root `.tflint.hcl` (the `terraform` plugin's recommended preset and
the AWS ruleset, version pinned there; `tflint --init` first) on the 4 stacks and each module.
`check.sh terraform` runs the same. tflint errors block merge.

### Drift detection ✅

`terraform-drift.yml` runs daily (in the window when the scheduled environments are up) and
calls `terraform-drift-env.yml` for each environment: `scripts/drift.sh` runs a read-only
`terraform plan -refresh-only` of every deployed stack and fails, naming the resource, on a change
made outside Terraform. A stack with no state file counts as not deployed; changes the workflows
make on purpose are listed, each with its reason, in `scripts/drift-ignore.json`.

### infracost ❌ (optional)

Advisory cost diff on PRs that touch `infra-live-*`. Cost changes > $50/month must be acknowledged
in the PR description. See `docs/aws-cost-estimate.md` for the current baseline.

### Terraform state and provider locks ⚠️

- ✅ Remote state in S3 with native S3 locking (`use_lockfile = true`) — DynamoDB is not needed.
- ✅ State key per environment, and per region for the backend.
- ✅ Each stack's `.terraform.lock.hcl` is committed (`infra-live-*/terraform/`); Dependabot's
  `terraform` ecosystem updates them monthly. Update them deliberately when provider versions
  change.
- `terraform plan` output goes in the PR description for infrastructure-affecting changes.

---

## 7. Container Security

Already in place ✅: Hadolint on the backend and frontend Dockerfiles (not `local/moto/Dockerfile`,
compose's local Moto build), Trivy image scan, Dockle (CIS benchmark), and
CycloneDX SBOMs.

### Base image digest pinning ✅

Every image is pinned as `tag@sha256:<index digest>`: `python:3.13.18-slim-trixie` (backend,
both stages, with no `apt-get upgrade`), `node:22.24.0-alpine3.24` and `nginx:1.31.10-alpine`
(frontend), docker-compose's `mongo`, `valkey` and gateway `nginx`, compose's local Moto build
(`local/moto/Dockerfile`, its own `python:3.13.18-slim-trixie` digest), CI's `mongo` and `valkey`,
and the ECS collector image (`otel_collector_image`). To read a digest:

```bash
docker buildx imagetools inspect python:3.13.18-slim-trixie   # the "Digest:" line
```

Dependabot's `docker` and `docker-compose` ecosystems (Section 2) bump tag and digest together,
including a new digest of the same tag when the base gets security fixes. CI's copies and the
collector move by hand with the compose PR, and so does `local/moto/Dockerfile` (Dependabot's
`docker` ecosystem covers only `/backend` and `/frontend`). Tags can be moved upstream; a digest can't.

---

## 8. Testing

### Backend — Pytest ✅

- Tests live with their code: `backend/common/tests/`, `backend/tools/tests/` and each service's
  `backend/<service>/tests/`; tooling: pytest, pytest-cov, httpx, Moto (`mock_aws`).
- CI and `check.sh` enforce **99% line + branch coverage** of `common` and of each service:
  `pytest common/tests tools/tests --cov=common --cov-branch --cov-fail-under=99 -q` and
  `pytest <service>/tests --cov=<service> --cov-branch --cov-fail-under=99 -q`. In CI each service
  runs installed alone (`scripts/install-backend-service.sh`).
- `live_service` marker: tests against a real MongoDB/Valkey. They're skipped locally without one,
  but **fail** the run in CI (`REQUIRE_LIVE_SERVICES=1`). Never point `MONGODB_TEST_URI` at a real
  cluster.
- End-to-end runs against the local compose stack in test mode (`docker compose --env-file .env
  --env-file .env.test up -d --build`; `scripts/e2e/stack.py` refuses any other stack):
  `scripts/e2e/full-journey.py`, `account-deletion.py`, `convergence.py` (`./check.sh e2e`, and
  the `e2e` job in CI). `full-journey.py` calls every public route but Google sign-in, so a new
  public route gets a call there; `check()` logs each call it checks, `poll()` doesn't.

Rules:
- **Do not mock the database for DB behaviour** — cover it with a `live_service` test.
  Mocked DB tests hide real query and index failures.
- Optional: add **Hypothesis** for input-parsing and validation functions (e.g. Pydantic schema
  validators):

```python
from hypothesis import given, strategies as st

@given(st.text(min_size=1, max_size=255))
def test_name_validator_never_raises_unexpectedly(name: str) -> None:
    ...
```

### React Native app — Jest ✅

Jest with React Native Testing Library runs in CI (`frontend-app-test`, `yarn test:coverage --ci`):
89 test files, from library units to screen-level flows. `coverageThreshold` in
`frontend-app/jest.config.js` is a ratchet: raise it when coverage rises, never lower it to make a
change pass. The screens are left to the Maestro flows on a device (`frontend-app/.maestro/`, plan
in `docs/mobile-ui-test-plan.md`).

### Frontend (web) — Vitest ⚠️

Vitest (jsdom) runs in CI (`frontend-test`, `npm test`): 9 test files for components and
library code, no coverage threshold. Most of the web app's behaviour is covered by Playwright
instead (below). Add a threshold once a baseline exists.

### Frontend (web) — Playwright ✅

`frontend/e2e/` drives the app (on the Vite dev server) in Chromium against a stubbed API, on every PR
(`frontend-e2e-shard`, merged and gated in `frontend-e2e`; `npm run test:e2e` locally, plan in
`docs/web-ui-test-plan.md`). Rules:
- **Coverage floor:** `e2e/coverage-floor.mjs` fails below 92% of `src/` lines. It is a ratchet:
  raise `FLOOR` when coverage rises, never lower it to make a change pass.
- **Flow inventory:** `e2e/FLOWS.md` lists every flow and its tests; update it in the same change
  as the tests.
- **No unstubbed requests:** a request with no stub fails the test (`api.missing`), so a new
  endpoint needs a stub in `e2e/data/scenarios.ts` (or in the test).
- **Stubs behave like the service:** e.g. the transform stub replaces a map field sent in a save
  whole, as the service does. A stub that differs lets a test pass against behaviour the app
  never sees.

Not covered: the real backend (that is `scripts/e2e/`) and staging; a run against staging on
`main` remains optional.

---

## 9. API Quality

### Error response format — RFC 7807 ❌

Current state: FastAPI's own handlers in every service — `{"detail": ...}` for `HTTPException`
and validation errors (422), with a machine-readable `detail.code` on the errors the apps tell
apart; an unhandled exception is a bare 500, and no stack traces leak. Two errors carry a plain
string with no code: the rate limiter's 429 (`"Too many requests"`, `backend/common/limiter.py`)
and a service's 503 from `runtime_ready` when it runs without configuration.

Target: [RFC 7807 Problem Details](https://datatracker.ietf.org/doc/html/rfc7807)
(`type`, `title`, `status`, `detail`, `instance`; media type `application/problem+json`).
**This is a breaking change** — both `frontend/` and `frontend-app/` read `detail`. Ship it with
the client changes in the same release, or keep `detail` as a compatible field during a deprecation
window.

### Schemathesis — API fuzz testing ❌

The `dast` job already starts the compose stack behind its gateway and runs Spectral on
`backend/openapi/*.json` and Nuclei against `http://localhost:8088`; the `backend-service` jobs
check each spec for drift. The services don't serve their specs (`openapi_url=None`), so point
Schemathesis at the committed files and the gateway. Add it to the same job and to its fail-gate:

```yaml
- name: Schemathesis (API fuzz)
  id: schemathesis
  continue-on-error: true
  run: |
    pip install schemathesis
    for spec in backend/openapi/*.json; do
      schemathesis run "$spec" --base-url http://localhost:8088 --checks all --max-examples 50
    done
```

### Breaking change policy

A **breaking change** is any of:
- Removing or renaming a field in a response body
- Changing the type of a field
- Removing an endpoint
- Changing a required request parameter name

Breaking changes require:
1. `BREAKING CHANGE:` footer in the commit message
2. API version bump (`/api/v1` → `/api/v2`) if it affects a public client contract
3. Both clients (`frontend/`, `frontend-app/`) updated in the same release
4. Deprecation notice in the PR description with a migration guide

### CORS ✅

The services send no CORS headers. CloudFront's response headers policy
(`infra-live-edge/terraform/response_headers.tf`) is the only source: one explicit origin
(`https://<fqdn>`), credentials allowed, no wildcard. Locally the apps call the API on their own
origin through a proxy. Do not add CORS middleware to the services.

---

## 10. Performance

### Service-level objectives (SLOs)

Define and instrument these once metrics exist (Section 14):

| Metric | Target |
|---|---|
| Uptime | 99.9% (≤ 8.7h downtime/year) |
| API p95 latency (non-LLM routes) | < 500ms |
| API p99 latency (non-LLM routes) | < 1000ms |
| Error rate | < 0.1% (5xx responses) |

LLM-backed routes (`/api/v1/llm/*`, background jobs) are bound by the upstream provider's latency.
Track them separately rather than against the API targets.

Alerts fire when any SLO is breached for > 5 consecutive minutes.

### Backend load testing — k6 ❌

Create `k6/thresholds.js` with `p(95)<500`, `p(99)<1000`, `http_req_failed rate<0.01`. Target
`/health/ready` and a representative authenticated read route. Run against staging after deploys
to `main` (advisory). Never load-test the LLM routes against real providers.

### Frontend performance

Already in place ✅: a bundle-size budget in CI (main JS ≤ 1.4 MB).

Missing ❌: Lighthouse CI against staging for Core Web Vitals — LCP < 2.5s, INP < 200ms,
CLS < 0.1. A score drop of > 10 points triggers a review comment (advisory).

---

## 11. Security — Cross-Cutting

### OWASP Top 10 — mitigation table

| Risk | Mitigation | Status |
|---|---|---|
| A01 Broken Access Control | Auth dependency on protected routes; queries scoped by `user_id` + `location` | ✅ |
| A02 Cryptographic Failures | RS256 JWT (keys in Secrets Manager); TLS at CloudFront/ALB; HSTS (2 years, `includeSubDomains`) | ✅ |
| A03 Injection | MongoDB dict queries; Pydantic at all boundaries; Semgrep + Bandit + CodeQL | ✅ |
| A04 Insecure Design | No stack traces in responses; RFC 7807 pending | ⚠️ |
| A05 Security Misconfiguration | Checkov + `trivy config` + tflint on all Terraform; no wildcard CORS; Hadolint/Dockle | ✅ |
| A06 Vulnerable Components | pip-audit, npm/yarn audit, Retire.js, Trivy, Dependency Review, Dependabot | ✅ |
| A07 Auth Failures | Short-lived access JWT; refresh tokens rotated within a family (reuse revokes it); revocation; Valkey-backed rate limits; login throttling | ✅ |
| A08 Integrity Failures | SBOMs generated; actions pinned by commit SHA; downloaded binaries checksum-verified; base images pinned by digest | ✅ |
| A09 Logging Failures | JSON logs with `request_id` and trace ids, personal data dropped; Sentry pending | ⚠️ |

### GitHub Actions — pinned to commit SHAs ✅

Every `uses:` in `.github/workflows/` names a full commit SHA, with the version as a comment:

```yaml
- uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

Dependabot's `github-actions` ecosystem keeps the SHAs and comments current. To check, this prints nothing:

```bash
grep -nE 'uses: [^.][^@ ]*@' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40}([[:space:]]|$)'
```

Every binary CI downloads (gitleaks, actionlint, Dockle, Nuclei and its templates in `check.yml`; the Maestro CLI in `scripts/ci-install-maestro.sh`; cosign in `scripts/install-cosign.sh`; crane in `promote-live-backend.yml`) is checked against a pinned SHA-256 before it runs: bump a version and its digest together. The Android build's Gradle wrapper pins `distributionSha256Sum` too.

### Gitleaks configuration ✅

`.gitleaks.toml` extends the default ruleset and has a narrow allowlist: `frontend-app/ios/Podfile.lock`
(library names that trigger the generic-key rule), the PEM-placeholder shape that the deleted
`docs/jwt-keys-alternate.md` left in git history, plus one known false-positive commit by fingerprint (`commits`). Keep allowlist entries narrow, each with a comment explaining why.

If a real secret is ever committed: **rotate it immediately**, then remediate history with
`git filter-repo` and enable GitHub push protection.

### Pre-commit hooks — add gitleaks and terraform fmt ⚠️

Two hook systems run today:
- **Husky** (`frontend/.husky/pre-commit`): lint-staged for `frontend/src/` and ruff (from
  `backend/.venv`) for staged `backend/` files. `frontend-app/` is not covered.
- **pre-commit framework** (`.pre-commit-config.yaml`): file hygiene (trailing whitespace, YAML/JSON
  checks, large files > 500 KB, LF endings) and ruff.

Add secrets scanning and `terraform fmt` to `.pre-commit-config.yaml`:

```yaml
  - repo: https://github.com/gitleaks/gitleaks
    rev: v8.30.1          # match the CI version
    hooks:
      - id: gitleaks

  - repo: https://github.com/antonbabenko/pre-commit-terraform
    rev: <latest tag>
    hooks:
      - id: terraform_fmt
```

Also extend lint-staged (or add a Husky block) to run ESLint/Prettier on staged `frontend-app/`
files.

### HTTPS enforcement ✅

- CloudFront: `viewer_protocol_policy = "redirect-to-https"` for the web app (the default behaviour)
  and `/app-assets/*`, and `"https-only"` for `/api/*`; the origin connection is `https-only`
- ALB: a single HTTPS listener on 443 (no HTTP listener)
- HSTS response header at CloudFront: `max-age=63072000; includeSubDomains` (no `preload`: preload
  lists take only an apex domain, and this is a subdomain)

---

## 12. Documentation Standards

### FastAPI route descriptions ✅

The convention is the `description=` argument on the route decorator (flows into the OpenAPI spec),
and all routes currently have one. Keep it for every new route; reserve docstrings for
non-obvious internals.

### Type annotations ⚠️

All public functions in services, routers and database modules must be fully annotated. This will
be enforced once Ruff `ANN` and `mypy --strict` are on (Section 4). Every function outside the
tests has its annotations today; what `ANN` would still report is `Any` (`ANN401`).

### Inline comments

Only add a comment when the **why** is non-obvious: a hidden constraint, a library workaround, or a
surprising invariant. Do not comment what the code does.

### README completeness ⚠️

Present: root, `frontend/`, `frontend-app/`, `shared/`, `backend/common/`, `modules/`,
`local/aws-manual/`, plus guides
in `docs/` (`getting-started`, `ci-cd`, `tests`, `code-quality`, `api`, `infra-operations`, infra
architecture).

Missing: `backend/`, `infra-live-backend/`, `infra-live-edge/`, `infra-live-frontend/`,
`infra-live-scheduler/`, `scripts/`. Each should cover how to run locally, required environment
variables (pointing to `.env.example`), and how to test or plan. Linking to the relevant `docs/`
page is enough when the detail already lives there.

### Claude Code guidance and skills ✅

Each part of the repo has a `CLAUDE.md` with the conventions that aren't enforced by tooling,
loaded when work touches that folder: the root, `backend/`, `frontend/`, `frontend-app/`,
`modules/` (imported by each `infra-live-*/CLAUDE.md`) and `.github/`. They point to the
docs here rather than copy them. A `CLAUDE.md` is not a README: the missing READMEs above are
still missing.

Skills in `.claude/skills/` are guided runbooks for the tasks that span several docs and
workflows, started with `/<name>` or when a request matches their description. The same list is
in the root `README.md` ("Working with Claude Code") and the root `CLAUDE.md` ("Skills"); this
one adds the docs each skill wraps, which a change to those docs has to keep in step.

Operating an environment:

| Skill | For | Wraps |
|---|---|---|
| `/new-environment` | Add an environment name, or set one up in a new AWS account | `docs/environments.md`, `docs/stg-first-deploy.md`, `docs/cognito-auth-plan.md` 6.5 (the identity stack) |
| `/restart-environment` | Restart a running environment's services, or bring back one the schedule or a destroy stopped | `docs/infra-operations.md` ("Which workflow to run", "After every apply") |
| `/destroy-environment` | Tear an environment down for now or for good, or drop one backend region | `docs/infra-operations.md` (SSM hand-off, secrets, destroy order) |
| `/scale-service` | Change a service's task range, CPU or memory | `docs/infra-operations.md` ("Scaling"), `docs/environments.md` §3.3 and §5 |
| `/rotate-secret` | Rotate a secret or key in one environment, without handling its value | `docs/infra-operations.md` (secrets, origin-verify, service tokens), `docs/cognito-auth-plan.md` (the Cognito app clients) |
| `/diagnose-incident` | Go from a symptom or alarm to its cause, then to the skill that fixes it | the alarm definitions, `docs/infra-operations.md` (logs, kill switch) |
| `/rollback-release` | Undo a bad frontend or backend release, prod via stg | `docs/infra-operations.md` (deploy, frontend rollback) |

Development:

| Skill | For | Wraps |
|---|---|---|
| `/add-backend-service` | Add a FastAPI service, with every list, test and rollout step it needs | `backend/CLAUDE.md`, `docs/backend-design.md`, `docs/infra-operations.md` ("Adding a backend service") |
| `/standards-review` | Audit backend, frontend, frontend-app or infra code (report only) | the `CLAUDE.md` checklists and `references/*-checklist.md` (backend, frontend, frontend-app, infra) |

Rules for them:
- **They don't act on live systems.** A skill edits the repo and runs local checks. Workflow runs,
  applies, AWS, Atlas and GitHub writes, and commits are left to the person.
- **They never handle secret values or personal data.**
- **They stay in step with what they name.** A change that renames a doc section, workflow,
  script or file a skill points to updates the skill in the same change. The skill path check
  below catches the paths and workflows; section titles are the reviewer's (Section 3).
- **Adding one:** `.claude/skills/<name>/SKILL.md` with `name` and `description` front matter,
  and a row in the right table here, in the root `README.md` ("Working with Claude Code") and in
  the root `CLAUDE.md` ("Skills"). Then `./check.sh scripts`.

#### Skill path check ✅

`scripts/check-skill-paths.py` (standard library only) fails, naming each `file:line`, when a
skill under `.claude/skills/` names something in inline code that doesn't exist:

| Checked | Must exist |
|---|---|
| A path starting with a top-level entry of the repo (`docs/…`, `scripts/…`, `infra-live-backend/…`, `.github/…`), with or without a location after it: a line (`:12`), a range (`:12-20`), a list (`:12,30`) or an anchor (`#section`) | at the repo root |
| A path starting with an entry next to the skill (`references/…`) | next to the skill file |
| A workflow file (`deploy-live-backend.yml`) or name (`terraform-live-all`) | in `.github/workflows/` |

Names must match exactly, case included: `docs/GUIDE.md` fails for `docs/guide.md` on a Mac too,
whose disk ignores case, so the check fails locally where it would fail in CI. One difference
is left: the check looks at the disk, not at git, so a skill naming an untracked or gitignored
file passes locally and fails in CI's fresh checkout.

Skipped: placeholders and patterns (`<env>`, `*`, `{app}`, `$VAR`), anything with a space (a
command), SSM paths (a leading `/`), relative paths that aren't anchored either way
(`app/main.py`), fenced code blocks, and doc section titles. So write paths in a skill in full from
the repo root (`frontend/src/components/shared/…`, not `shared/…`), or they're not checked.

Where it runs: `./check.sh scripts` and `check.yml` → `lambda-edge-test`, together with its
tests, `scripts/check-skill-paths.test.sh` (21 cases against a throwaway repo tree). Run it alone
with `python3 scripts/check-skill-paths.py`.

### CHANGELOG ❌

Create `CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/) format), generated by
[`release-please`](https://github.com/googleapis/release-please). This only works once commits
follow Conventional Commits (Section 2).

### Architecture Decision Records (ADRs) ❌

Create `docs/adr/` using the [MADR template](https://adr.github.io/madr/). ADRs are write-once —
supersede one by adding a new record. Initial records to backfill: RS256 JWT with rotating refresh
sessions, MongoDB Atlas global clusters with `location` routing, multi-region ECS behind one
CloudFront distribution, the Lambda@Edge JWT validator, and building the image once and pushing it
to every region's ECR.

---

## 13. Dependency Management

### Update cadence

| Type | Cadence |
|---|---|
| Security patches (any CVE) | CRITICAL: 24h, HIGH: 3 business days, MEDIUM/LOW: next cycle |
| Minor/patch bumps | Weekly via Dependabot (Section 2) |
| Major version bumps | Quarterly, manual review + smoke test on staging |

Transitive CVE floor pins (e.g. `starlette`, `urllib3` in the services' `requirements.txt`, with
the reasons in `backend/requirements-dev.txt`) must carry a comment with the advisory IDs. Remove
them once the direct dependency's own floor covers the fix.

### Major version upgrade policy

1. Dedicated `chore(deps):` PR — not bundled with feature work
2. Full test suite passing (including `live_service` tests)
3. Manual smoke test on staging before merging to main
4. `CHANGELOG.md` entry

### License compliance ✅

New dependencies must use an OSI-approved license compatible with the project license. AGPL and
SSPL dependencies are not permitted. Trivy license scans run on every PR for backend, frontend
and frontend-app. For a manual review:

```bash
pip-licenses --format=table          # Python
npx license-checker --summary        # Node
```

---

## 14. Observability and Error Monitoring

In place: JSON logs to CloudWatch (`common/logging.py`), OpenTelemetry tracing in every service
and worker (`common/telemetry.py`) exported to a shared collector per environment and region
that tail-samples into X-Ray (`infra-live-backend/terraform/otel_collector.tf`), custom CloudWatch
metrics for scaling and alarms (`common/metrics.py`), and CloudWatch alarms
(`infra-live-backend/terraform/cloudwatch.tf`: ALB 5xx and healthy hosts, pending/stuck jobs,
stale outboxes, Valkey connections, stuck deletions). No error monitoring (Sentry). ⚠️

### Sentry — error monitoring ❌

**Backend:** `sentry-sdk[fastapi]` initialised once for every service, next to
`setup_observability(...)` in `common/serve.py` (and in each worker), with `send_default_pii=False`,
`environment=APP_ENV` and `traces_sample_rate=0.1`. Add a `sentry_dsn` setting to
`common/settings_base.py` and to each service's secret.

**Web frontend:** `@sentry/react` initialised in `src/main.tsx` with `VITE_SENTRY_DSN`. Upload
source maps in `deploy-live-frontend.yml`.

**React Native app:** `@sentry/react-native`. Upload source maps in the APK/IPA build workflows.

Tag each deploy as a Sentry release (`sentry-cli releases`), using the same `<date>-<sha>` image
tag as the backend deploy.

### Metrics and tracing — OpenTelemetry ✅

Tracing uses the FastAPI, PyMongo, httpx, botocore and redis instrumentations, W3C `traceparent`
between services, and links (not parent spans) from event producers to consumers. Keep custom
metrics to the ones an alarm or a scaling policy needs.

### Alert thresholds

- 5xx rate > 1% for > 5 minutes
- p99 latency (non-LLM routes) > 2s for > 5 minutes
- ECS target health check failing for > 2 consecutive checks
- Any CRITICAL Sentry issue with > 10 occurrences in 1 hour

---

## 15. CI/CD Pipeline

### Current pipeline ✅

`check.yml` runs on every PR to `main` or `develop`, on every push to `main`, weekly (for new
CVEs), and on manual dispatch. Jobs: `backend-lint`, `backend-test`, `backend-service-list`,
`backend-service` (one per service, found from the tree), `backend-services` (the stable gate),
`frontend-lint`, `frontend-test`, `frontend-e2e-shard`, `frontend-e2e`, `frontend-app-lint`,
`frontend-app-test`, `maestro` (one call to `maestro.yml`, for each platform whose
`MAESTRO_*_SMOKE` variable is `true`, except on the weekly run where its `MAESTRO_*_FULL_WEEKLY`
is `true`: `maestro.yml`'s own weekly schedule runs every flow then), `lambda-edge-test`, `terraform-lint`, `terraform-test`, `security-scan`,
`image-scan`, `dast`, `e2e`, `codeql`, `code-scanning`, `dependency-review`. pip, npm and yarn
caching is configured through the `setup-*` actions. Node is 22: `check.yml` and the frontend's
deploy and promote workflows use `node-version: "22"` (jsdom needs `^22.22.2`), and the APK, IPA
and Maestro workflows pin `22.13.0` (the app's `engines` floor; no jsdom there). Python 3.13.

Deployment is manual (`workflow_dispatch`):
- `terraform-live-*` — plan, apply, plan-destroy or destroy, per environment and region set. A
  prod `destroy` needs the `confirm` input set to `destroy prod` (`check_destroy_confirmation`);
  `terraform-live-all` checks it before anything is removed.
- `deploy-live-backend` — builds one image per selected service (`--build-arg SERVICE=<service>`;
  a worker runs its service's image), pushes each to that service's ECR repository in every
  selected region, then rolls the selected runtimes out in each region in parallel.
- `promote-live-*` — promotes between environments along fixed paths.
- `restart-live-backend` — restarts ECS services; `rollback-live-frontend` restores a kept
  frontend release.
- `terraform-live-all` (Full Stack) — every stack in order, and optionally a deploy; the
  scheduler dispatches it to start and stop the non-prod environments.
- `terraform-drift` — daily drift check (Section 6).

Deploy, promote and restart share one lock per environment. A call to one of this repository's own
stack workflows (in `terraform-live-all.yml`, `terraform-drift.yml`, `terraform-drift-env.yml`)
passes `secrets: inherit`: without it the called jobs got their environment's variables but empty
secrets. `.github/zizmor.yml` allows it for exactly those three files, with the reason.

### SHA pinning ✅

See Section 11.

### Post-deploy smoke tests ✅

After each deploy, promote, restart or rollback, the workflow sources `scripts/smoke.sh` and checks
the public path through CloudFront, anonymously: `smoke_api` (`/api/health` through the ALB,
gateway and service reports the new commit, and the JWT edge function refuses an anonymous
`/api/v1/users/me`) and `smoke_web` (the version file, the page, an SPA route and the response
headers). `/api/health` only reaches the bootstrap region; the other regions' check is
the rollout's own. Once `/health/ready` exists (Section 4), add it to `smoke_api`.

### Deployment strategy ✅

ECS rolling update with the deployment circuit breaker (`rollback = true`) and a 90s health-check
grace period (`modules/ecs-service`). Minimum healthy is 100%, so capacity never drops during a
deploy; maximum is 150% for a service with a desired count of 2 or more, else 200%
(`infra-live-backend/terraform/services.tf`).

### Missing CI checks ❌

On merge to `main`, against staging (advisory): k6 (Section 10), Lighthouse CI (Section 10),
Schemathesis (Section 9), Sentry release + source maps (Section 14).

---

## 16. Exception and Suppression Process

### How to suppress

Every suppression needs **why** the finding is a false positive or an accepted risk, plus a
**review date**.

**Ruff:**
```python
value = random.choice(options)  # noqa: S311 -- UI shuffle, not security-sensitive. Review: 2027-01-01
```

**Bandit:**
```python
subprocess.run(cmd)  # nosec B603 -- cmd is a hardcoded list, no user input. Review: 2027-01-01
```

**mypy:**
```python
app.add_exception_handler(...)  # type: ignore[arg-type]  # <reason>
```

**ESLint:**
```tsx
// eslint-disable-next-line react-hooks/exhaustive-deps -- stable ref, intentionally omitted
```

**Checkov:**
```hcl
#checkov:skip=CKV_AWS_18:Access logging not required for internal-only bucket
```

**Trivy — `.trivyignore`** ⚠️ exists, with a justification for each entry (e.g.
GHSA-qwww-vcr4-c8h2 RSC mode unused, build-tooling-only DoS CVEs). The entries
are **missing review dates** — add one to each:
```
# GHSA-xxxx-xxxx-xxxx: not exploitable because X. Review: 2027-01-01
GHSA-xxxx-xxxx-xxxx
```

**pip-audit** — `--ignore-vuln <ID>` in `scripts/audit-backend-services.sh`, which both `check.yml`
and `check.sh` run (see Section 4), with the reason in a comment next to it.

### Approval requirements

- Any suppression of a HIGH or CRITICAL finding needs a **second reviewer** to approve the
  suppression explicitly in the PR review
- Suppressions without a justification and review date are rejected in code review
- `.trivyignore`, `.gitleaks.toml` allowlists and pip-audit ignores are audited quarterly to
  remove stale entries
