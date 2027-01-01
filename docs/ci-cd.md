# CI/CD

The quality gate in one page (triggers, jobs, what runs in parallel and in sequence, the Maestro variables, times and cost): [check-yml.md](check-yml.md). Running the same checks locally: [check-sh.md](check-sh.md).

## GitHub Actions workflows

Nineteen workflows live under [`.github/workflows/`](../.github/workflows/). Deployment and infrastructure workflows authenticate to AWS via **OIDC** — no long-lived access keys are stored anywhere in GitHub.

| Workflow | Trigger | Purpose |
|---|---|---|
| `check.yml` | Push to `main`; PR to `main` or `develop`; weekly; Manual (`workflow_dispatch`) | Code quality gate — lint, format, types, build, bundle size, tests + coverage, Terraform lint, secret detection, Dockerfile lint, SAST, IaC security, CVE scan, license compliance, Docker image scan, SBOM, OpenAPI lint, DAST, dependency review (PRs), CodeQL |
| `terraform-live-all.yml` | Manual; also started by the scheduler's Lambda through the `workflow_dispatch` API (it has a `workflow_call` trigger, but no workflow calls it) | Full-stack orchestrator — provisions or tears down all infra, then optionally deploys (never for prod: there it applies infrastructure only and says so in the run). A plan or apply first checks each region's identity stack is applied (`terraform-live-identity`): either stops when one is missing, with the region named. It never applies or destroys the identity stack |
| `terraform-live-scheduler.yml` | Manual; called by `terraform-drift-env.yml` (`action: drift`) | Provisions per-environment AWS EventBridge Scheduler resources; `environment` input selects dev/sbx/stg (there is no prod scheduler); `schedule_enabled` input enables or disables the schedules; `target_aws_regions` input selects the full region set the daily schedules apply/destroy. EventBridge invokes a Lambda function (the "GitHub dispatcher"), which reads a GitHub PAT from Secrets Manager and calls `terraform-live-all.yml`'s `workflow_dispatch` REST endpoint directly — EventBridge itself never talks to the GitHub API. PAT sourced from `GIT_ACTIONS_PAT` environment secret |
| `terraform-live-identity.yml` | Manual; called by `terraform-drift-env.yml` (`action: drift`) | The long-lived identity stack (`infra-live-identity`): each region's Cognito user pools, triggers, SES identity, deletion ledger, SSM hand-off and, in stg and prod, Security Hub, AWS Config and (prod) Audit Manager, one job per region in `aws_regions`. `environment` is `local` (the local stack's pools, dev's account and GitHub environment, ap-south-1 only), dev, sbx, stg or prod. Actions `plan`, `apply` and `drift` only: no workflow destroys it ([cognito-auth-plan.md](cognito-auth-plan.md) 6.2). A prod apply needs a successful stg apply of the same commit by this workflow. Apply it before an environment's first full stack: `terraform-live-all` stops an apply when a region's is missing |
| `terraform-live-backend.yml` | Manual / called | VPC, ECS, ALB, Valkey, ECR, Cloud Map, SNS/SQS, Secrets Manager — applied once per region: by hand, the `aws_regions` input (comma-separated, default `ap-south-1`, regions from `shared/routing.json`) runs one job per region in one run; a `workflow_call` passes a single `aws_region`. On an apply it fills each service's secret the first time (`scripts/fill-service-secrets.sh`). When Valkey's new group fails because its zone had no capacity, the apply deletes the failed group and plans again with the other zones first (`scripts/valkey-capacity.sh`, tested by `scripts/valkey-capacity.test.sh`) |
| `terraform-drift.yml` | Daily (11:17 UTC); Manual | Drift detection for dev, sbx, stg and prod (or the `environments` given): for each, `terraform-drift-env.yml` runs every deployed stack's workflow with `action: drift`, a read-only `terraform plan -refresh-only` (`scripts/drift.sh`, tested by `scripts/drift.test.sh`). Fails, naming each resource, when one was changed or deleted outside Terraform. See [infra-operations.md](infra-operations.md#drift-detection) |
| `terraform-drift-env.yml` | Called | One environment's drift check: finds the regions with a deployed backend, then checks the backend (per region), edge, frontend and, outside prod, scheduler stacks, and the identity stack in every region (in dev also `local`'s). A stack that isn't deployed is skipped with a notice |
| `terraform-live-frontend.yml` | Manual / called | S3 bucket policy for frontend assets (always `us-east-1`) |
| `terraform-live-edge.yml` | Manual / called | CloudFront distribution, WAF, Lambda@Edge JWT validator, DNS (always `us-east-1`); `backend_regions` input selects which regions' uploads buckets get CloudFront origins and which regions the JWT validator can route to; `bootstrap_region` input (default `auto` = first of `backend_regions`) picks the region that serves login, Google sign-in and health — consumes a pre-existing ACM cert ARN, does not create one |
| `deploy-live-backend.yml` | Manual / called | dev, sbx and stg only (prod gets `promote-live-backend`). Builds one image per selected service (`--build-arg SERVICE=<service>`; a worker runs its service's), in parallel, scans each with Trivy (HIGH/CRITICAL fails before any push), pushes each to that service's ECR repository in every selected region, signs it with cosign (keyless) and attaches its SBOM as a signed attestation (CI-03), checks the signature and registers the task definitions by digest, and rolls out the selected runtimes (`service`: `all` or a comma-separated list such as `users,users-worker`) in parallel; a failed one doesn't stop the others, and the run fails naming it. The collector runs a pinned public image, so `all` skips it. A service added in `infra-live-backend/terraform/services.tf` needs no workflow logic change, only its runtimes added to the help text of the `service` input (CI checks it matches). Then a `smoke` job checks the public path, and that the new `shared` image answers `/api/health` when it was deployed (`scripts/smoke.sh`, see [Smoke tests after a deploy](#smoke-tests-after-a-deploy)). |
| `deploy-live-frontend.yml` | Manual / called | Builds frontend, uploads to S3, invalidates CloudFront, then smoke-tests the live site (`scripts/smoke.sh`). dev, sbx and stg only: prod gets `promote-live-frontend` |
| `promote-live-backend.yml` | Manual | Promotes a verified backend image from one environment to the next (`dev↔sbx`, `dev→stg`, `sbx→stg`, `stg→prod`) without a rebuild — for the selected services (`service`: `all` or a comma-separated list), all in parallel. An export job (source environment's `ROLE_ARN`) pulls the image each one runs live in the source environment; a service still rolling out or rolling back there stops the run (only one `COMPLETED` deployment counts), and so do source regions running different tags (the `same_release` job). Then the promote job (target's `ROLE_ARN`) copies each by digest with `crane` (a checksum-pinned release), registry to registry, into its service's repository in the target under the same tag, with its signature and SBOM attestation, checks the target digest equals the source's, checks the signature, and updates each target ECS service by digest. No image tarballs: the artifacts hold only the image list. The collector isn't promoted. Works across AWS accounts (e.g. stg and prod in different accounts) once the source environment's `ecr_pull_account_ids` grants the target account pull (`docs/infra-operations.md`). Then a `smoke` job checks the public path: `/api/health` through CloudFront, the edge function and the ALB, and a 401 for `/api/v1/users/me` with no token (`scripts/smoke.sh`, see [Smoke tests after a deploy](#smoke-tests-after-a-deploy)). |
| `rollback-live-frontend.yml` | Manual | Puts an earlier frontend release back live in an environment (prod included), with no rebuild: one of the last 10 builds each deploy and promote keeps under `releases/<sha>/` in the bucket (CI-07). Empty `git_sha` means the release before the one live now; see [infra-operations.md](infra-operations.md#rolling-the-frontend-back-rollback-live-frontendyml). Ends with a smoke test of the restored site |
| `promote-live-frontend.yml` | Manual | Promotes the frontend to the next environment (`dev↔sbx`, `dev→stg`, `sbx→stg`, `stg→prod`) — reads the deployed git SHA from SSM and rebuilds with the target environment's variables (VITE_API_URL is baked into the bundle at build time, so a full rebuild is required), then smoke-tests the live site (`scripts/smoke.sh`) |
| `maestro.yml` | Manual (`platform`: android (default) or ios; `suite`: full or smoke; `shards`: default or 1–5); called by `check.yml`; Mondays 04:00 UTC (Android) and 04:05 (iOS) | The mobile app's Maestro flows on an Android emulator and an iOS simulator, against the stand-in API. `check.yml` calls it for the smoke sets; the weekly runs are every flow on 1 shard, one run per platform, when its variable is on |
| `build-android-apk.yml` | Manual | Builds a React Native (Expo) Android APK (arm64-v8a only) for the selected environment (`dev`, `sbx`, `stg`, `prod`) and points `latest.json` (what `/api/v1/downloads/apk` serves) at it. A first `validate` job, with no environment, refuses `prod` unless the run is on the default branch (`main`); it doesn't check that CI passed on the commit, so merge only green commits |
| `build-ios-ipa.yml` | Manual | Builds a React Native (Expo) iOS IPA for the selected environment, on a fixed `xcode-27` image with Xcode 27.3 pinned (`DEVELOPER_DIR`), as `maestro.yml` and local builds use. The same `validate` job: `prod` only from the default branch |
| `restart-live-backend.yml` | Manual | Force-restarts ECS tasks on their current task definition, without a new build: picks up rotated Secrets Manager values. The collector, whose image Terraform pins, goes onto its latest revision instead: this is how a change to `otel_collector_image` or its config rolls out. A changed env var or size from Terraform isn't picked up: `terraform-live-backend` apply registers it, `deploy-live-backend` rolls it out. `service`: `all` or a comma-separated list, resolved from the `ecs_services` SSM list; services restart in parallel. Then a `smoke` job checks the public path: `/api/health` through CloudFront, the edge function and the ALB, and a 401 for `/api/v1/users/me` with no token (`scripts/smoke.sh`, see [Smoke tests after a deploy](#smoke-tests-after-a-deploy)). |
| `invite-user.yml` | Manual | Invites one person to an environment (`environment`, `location`, `email`): runs `python -m users.invite` once as a one-off task of the running `users` service in the region that serves the location (`served_from` in stg and prod, else the location's own region; `scripts/workflow-inputs.sh`, `run_one_off` in `scripts/ecs-services.sh`), and fails unless it exits 0. Cognito emails the temporary password. The email stays out of the logs and the run's name, since the repository is public: the steps read it from the event file and mask it. It's still in the task's command override, so in the account's CloudTrail `RunTask` record. Needs `ROLE_ARN` and `APP_NAME`, and the backend deployed in that region ([infra-operations.md](infra-operations.md), "Inviting users to an environment") |

### Smoke tests after a deploy

The rollouts already wait for each task's own `/health` and roll back containers that won't start (the ECS circuit breaker). The smoke tests check what those can't: the path a user's request takes. They're anonymous HTTPS requests to the environment's public host (`SUBDOMAIN`/`DOMAIN_NAME`, as the edge names it), retried for up to 2 minutes while CloudFront and the ALB catch up, in [`scripts/smoke.sh`](../scripts/smoke.sh) (tested by `scripts/smoke.test.sh`, which `check.sh` and `check.yml` run).

| After | Checks |
|---|---|
| `deploy-live-backend`, `promote-live-backend`, `restart-live-backend` (a `smoke` job, once every region has rolled out) | `GET /api/health` answers 200 with `status: ok`. On a deploy that included `shared`, the region that answered must serve this commit when it's one of the regions just deployed. `GET /api/v1/users/me` with no token answers **401**: the edge function still refuses a request without a valid JWT |
| `deploy-live-frontend`, `promote-live-frontend`, `rollback-live-frontend` (a step after the invalidation, before the deploys prune old assets) | `GET /version.json` names the commit just published (written into the build after `npm run build`; a rollback to a release saved before it existed skips this). `GET /` is HTML with HSTS, CSP, `X-Content-Type-Options` and `X-Frame-Options`; the page's main script loads as JavaScript; a client route gets the page (the SPA rewrite) |

A failure fails the run with an `::error::` naming the check and what it got; nothing is rolled back automatically. Roll back with `rollback-live-frontend`, or redeploy or promote the previous backend release. The backend `smoke` job runs in no GitHub environment, so a target with required reviewers isn't asked twice; it reads the host from the job that ran there.

**What they don't reach:** `/api/health` is a bootstrap path, so the edge function always sends it to the bootstrap region (`terraform-live-edge`'s `bootstrap_region`). A deploy that skips that region checks only the 200 and the 401. Other regions are reached only with a signed-in user located there, which these anonymous checks don't have.

### Rules every workflow follows

A change to a workflow keeps to these (production-readiness review SEC-06, SEC-07, CI-13):

- **No `${{ }}` inside a `run:` script.** Map the value in the step's `env:` and use it quoted (`"$ENVIRONMENT"`), so an input, variable or step output can't inject shell. `run-name:`, `with:`, `if:` and `env:` may use expressions.
- **Secrets only on the steps that need them.** Never in a job- or workflow-level `env:` (every step would see them, third-party actions included), and never written to `$GITHUB_ENV`. The Terraform secrets (`ORIGIN_VERIFY_SECRET`, `ORIGIN_VERIFY_SECRET_NEXT`, `MONGODB_ATLAS_PUBLIC_KEY`, `MONGODB_ATLAS_PRIVATE_KEY`) are set on the `terraform plan` steps and the drift steps, plus the backend's `apply` (it plans again for the Valkey zone retry); the backend's `destroy` gets the Atlas keys only. The edge and frontend `apply tfplan.bin` read them from the plan. `GIT_ACTIONS_PAT` never reaches Terraform: the scheduler's secrets check and the step after its `apply` that writes it to Secrets Manager (`scripts/scheduler-pat.sh`, SEC-01) are the only steps that get it. `hashicorp/setup-terraform` runs with `terraform_wrapper: false`, so no Node wrapper sees them either.
- **`id-token: write` only on the jobs that use AWS.** The workflow-level `permissions:` never grants it; each job that runs `configure-aws-credentials` (or, in `terraform-live-all`, calls a workflow that does) sets its own `permissions:`, which replaces the workflow's, so list `contents: read` there too. Every `actions/checkout` sets `persist-credentials: false`: no job pushes with git. zizmor checks both.
- **Reusable workflows check their inputs first.** A `workflow_call` input is free text, so the reusable workflows (`terraform-live-backend`, `-edge`, `-frontend` and `-scheduler`, `terraform-drift-env`, `deploy-live-backend` and `-frontend`) start with a `validate` job with no `environment:` (so no secrets), as do `promote-live-backend` and `-frontend`, `restart-live-backend` and `rollback-live-frontend` (the mobile builds' own `validate` job only refuses `prod` off `main`; `terraform-live-all` checks its regions in a `regions` job): `environment` must be `dev`, `sbx`, `stg` or `prod`, `action` one of `plan`, `apply`, `plan-destroy`, `destroy` and `drift`, and every region must be in `shared/routing.json`'s `regions`. The checks are in [`scripts/workflow-inputs.sh`](../scripts/workflow-inputs.sh), tested by `scripts/workflow-inputs.test.sh` (`check.sh` and `check.yml` run it).
- **prod only runs what was promoted from stg** (CI-03). `deploy-live-backend` and `deploy-live-frontend` refuse prod (no dropdown choice, and their `validate` job refuses it through `workflow_call`), and `terraform-live-all` skips its deploy steps for prod. **prod infrastructure applies only a commit stg applied first:** a prod `apply` of `terraform-live-backend`, `-edge` or `-frontend` (on its own or through `terraform-live-all`) checks, in its `validate` job, that the same commit has a successful stg apply of that stack, on its own or in a full-stack run, and refuses otherwise (`check_stg_first` in `scripts/workflow-inputs.sh`, read from this repo's run history with `actions: read`). Apply a commit to stg first, then the same commit to prod; a newer commit needs its own stg apply. Every backend image is scanned with Trivy in the deploy before it's pushed and gets a `<tag>-scanned` ECR tag on the same digest; `promote-live-backend` promotes only marked images and marks them in the target. **A prod `destroy` needs a typed confirmation:** `terraform-live-all`, `-backend`, `-edge` and `-frontend` refuse one unless the `confirm` input is exactly `destroy prod` (`check_destroy_confirmation`). `terraform-live-all` checks it before anything is removed, and the stacks check it again. `plan-destroy` and the other environments' destroys (the nightly schedule) need nothing.
- **No AWS credentials while package code runs.** The frontend deploy and promote run `npm ci --ignore-scripts` and the build first, then configure AWS credentials for the S3 sync, invalidation and SSM steps. A missing edge apply therefore fails after the build, not before it. The job still has `id-token: write`, so a build step could in principle request its own OIDC token; only a separate build job without that permission would close it (see the review, CI-13).

## Code quality workflow (check.yml)

**Region inputs.** Every workflow that takes regions (`aws_regions`, `backend_regions`, `target_aws_regions`) takes them as free text: one region or a comma-separated list, such as `ap-south-1,eu-west-1`. A calling workflow may pass a JSON array instead. The first job checks each region against `shared/routing.json`'s regions and turns the list into the JSON array the later jobs read (`regions_json`, `scripts/workflow-inputs.sh`); `bootstrap_region` is free text too (`auto` or one of those regions). Terraform's region validations read the same file, so allowing a new region is one entry in `shared/routing.json` (TF-01); each environment still needs that region's own values (`vpc_cidrs`, its ACM certificate and buckets). Adding and removing a region in an environment, identity stack first, is in [regions.md](regions.md).

[`check.yml`](../.github/workflows/check.yml) runs on pushes to `main`, on pull requests targeting `main` or `develop`, and weekly (Monday 03:23 UTC, against `main`); it can also be triggered manually via `workflow_dispatch` from the GitHub Actions UI. It has twenty-three jobs, arranged so the longest ones start first (a run takes about as long as its slowest job). `backend-lint`, `backend-service-list`, `frontend-lint`, `frontend-app-lint`, `lambda-edge-test`, `terraform-lint`, `terraform-test`, the four `frontend-e2e-shard` jobs (Playwright) and `e2e` start in parallel immediately; the other tests start once their lint passes: `backend-test` after `backend-lint`, and the `backend-service` matrix once `backend-lint` and `backend-service-list` pass; `frontend-test` (Vitest) after `frontend-lint`; `frontend-app-test` (Jest) after `frontend-app-lint`, and with it `maestro-android` and `maestro-ios` (one call to `maestro.yml` each, for that platform's smoke set, when its variable is on); `backend-services` waits for the matrix and `frontend-e2e` for the shards; `image-scan` starts once `backend-lint` passes; `security-scan`, `dast`, and `codeql` once `backend-lint`, `frontend-lint`, and `frontend-app-lint` pass; `dependency-review` runs only on pull requests and starts independently of the other jobs. A concurrency guard cancels an in-progress run when a newer one of the same kind starts (the group is the workflow, the event and the pull request number, or the branch for push, scheduled and manual runs), avoiding redundant CI minutes; a pull request never cancels `main`'s push run, even when its source branch is `main`. A workflow-level `permissions: contents: read` baseline is set; individual jobs declare their own elevated permissions only when needed (`codeql` and `code-scanning` need `security-events: write`; `dependency-review` needs `pull-requests: write`).

### `backend-lint` (Python 3.13)

The install step runs `pip install -r requirements-dev.txt -r requirements-lint.txt -r requirements-test.txt`, picking up `ruff`, `mypy` and `import-linter` versions from `backend/requirements-lint.txt` — the single source of truth shared with `check.sh`. `requirements-dev.txt` is the union of the services' pins, so every runtime package is present when mypy runs — giving it full type resolution rather than treating third-party imports as `Any`. The test tools are there because mypy checks the tests too. The pip cache key covers all three files so a change to any of them invalidates the cache.

| Step | Tool | What it checks |
|---|---|---|
| `ruff check` | ruff 0.17.7 | Linting — unused imports, bugbear, naming, isort, … |
| `ruff format --check` | ruff 0.17.7 | Formatting (black-compatible, line-length 100) — fails if any file is unformatted |
| `mypy` | mypy 2.4.1 | Static type checking of `tools/` and `common/` against real package stubs (Python 3.13, `check_untyped_defs`); each service is type-checked in its own `backend-service` job |
| Service tree valid | `tools/services.py --check` | Every directory under `backend/` with a `requirements.txt` is a well-formed service, and no spec in `backend/openapi/` is orphaned |
| import-linter | `tools/import_contracts.py` | Service import boundaries: `common` never imports service code, and services never import each other (contracts generated from the services in the tree) |
| Install common | `pip install ./common './common[generation,uploads]'` | The shared `buddy-common` package installs on its own and with each extra, the way every service image installs it |

### `frontend-lint` (Node.js 22)

| Step | Tool | What it checks |
|---|---|---|
| API clients in sync | `scripts/sync-api-clients.mjs --check` | Both apps' typed API files (`frontend/src/api/generated`, `frontend-app/src/api/generated`) match `backend/openapi/*.json` |
| `eslint` | ESLint (via `npm run lint`) | React/hooks rules, unused imports, security (`eslint-plugin-security`) — covers `src/**` excl. `components/ui/` |
| `prettier --check` | Prettier (devDependency) | Formatting of `src/**/*.{ts,tsx,css}`, `e2e/**/*.ts`, `playwright.config.ts` and `vitest.config.ts` — fails if any file is unformatted or has unsorted Tailwind classes (`prettier-plugin-tailwindcss`) |
| `typecheck` | tsc (via `npm run typecheck`) | `tsc --noEmit` over four tsconfigs: the app, the Node config, the e2e tests and `../frontend-app/e2e-stand-in` |
| `build` | Vite (via `npm run build`) | Production build — catches import errors and missing assets |
| bundle size | bash + `wc` | Ensures the main JS bundle stays ≤ 1.4 MB (current: ~1.08 MB) |

### `frontend-test` (needs: frontend-lint)

| Step | Tool | What it checks |
|---|---|---|
| Component tests | Vitest (via `npm test`) | Components and logic in jsdom, no server or API (`src/**/*.test.{ts,tsx}`) |

### `frontend-e2e-shard` (4 shards) and `frontend-e2e`

The browser tests took about 13 minutes on one runner, the workflow's longest path, so they run in 4 shards side by side (`--shard=N/4`, no lint gate), and `frontend-e2e` (the check a ruleset names, "Frontend Browser Tests (Playwright)") passes only when every shard did and their merged coverage is over the floor.

| Job | Tool | What it checks |
|---|---|---|
| `frontend-e2e-shard` | Playwright (`npm run test:e2e:shard -- --shard=N/4`) | A quarter of the tests: the app in Playwright's Chromium against a stubbed API (`e2e/`), at phone, tablet and desktop widths. Each keeps its raw coverage (`COVERAGE_RAW=1`, `coverage/raw`) as an artifact; screenshots and traces are uploaded on a failure. Chromium is cached by Playwright's version |
| `frontend-e2e` | `e2e/coverage-merge.mjs`, then `e2e/coverage-floor.mjs` | Every shard passed; their raw coverage merged with the settings a single run uses (`e2e/coverage-options.mjs`, shared with `playwright.config.ts`), and the merged lines over the 93% floor. The merged report is uploaded |

Locally, `npm run test:e2e:ci` (and `check.sh`) still runs the suite in one go, with the same coverage settings and floor.

### `frontend-app-lint` (Node.js 22)

| Step | Tool | What it checks |
|---|---|---|
| `eslint` | ESLint (via `yarn lint`) | React Native/hooks rules, unused imports, security — covers `frontend-app/src/**` |
| `prettier --check` | Prettier (devDependency) | TS/TSX formatting across `src/**/*.{ts,tsx}` — fails if any file is unformatted |
| `typecheck` | tsc (`--noEmit`) | TypeScript type checking across `frontend-app/src/**` |

The stand-in API the Maestro flows run against (`frontend-app/e2e-stand-in/server.mts`) is type-checked by `frontend-lint`'s `typecheck` (`frontend/package.json`), with the web app's packages: it imports the web suite's test data.

### `frontend-app-test` (needs: frontend-app-lint)

| Step | Tool | What it checks |
|---|---|---|
| Jest (unit tests) | Jest (via `yarn test:coverage --ci`) | The `frontend-app` unit tests (`__tests__/`, `src/__tests__/`), with a coverage floor (`coverageThreshold` in `jest.config.js`) |

### `maestro` (needs: frontend-app-lint): `maestro.yml`

The mobile app on a device, with [Maestro](https://maestro.dev): the flows in `frontend-app/.maestro` (`FLOWS.md` lists them) against the stand-in API (`frontend-app/e2e-stand-in`), so no backend, no secrets and nothing real is written. See [mobile-ui-test-plan.md](mobile-ui-test-plan.md), section 12.

The steps live in [`maestro.yml`](../.github/workflows/maestro.yml), once per platform. `check.yml`'s `maestro-android` and `maestro-ios` jobs only call it, one each, for that platform's smoke set (tag `smoke`), each when its variable is on; each passes or fails on its own. GitHub lists a called workflow's skipped jobs too, so each call also shows the other platform's job as skipped. Every flow runs from `maestro.yml` itself, by hand (one platform a run) or on Mondays.

| Variable | When `true` |
|---|---|
| `MAESTRO_ANDROID_SMOKE` | `check.yml` runs the Android smoke set (15 flows) on pull requests, pushes to `main` and manual runs; on its weekly run only if `MAESTRO_ANDROID_FULL_WEEKLY` isn't `true` |
| `MAESTRO_IOS_SMOKE` | the same on iOS |
| `MAESTRO_ANDROID_FULL_WEEKLY` | `maestro.yml` runs every flow on Android, on 1 shard, on Mondays at 04:00 UTC (its own run) |
| `MAESTRO_IOS_FULL_WEEKLY` | the same on iOS, at 04:05 UTC (a second run) |

Repository variables (Settings → Secrets and variables → Actions → Variables), not environment
ones; unset, or anything but `true`, is off. No secrets.

| `maestro.yml` job | Runs on | What it does |
|---|---|---|
| `android` | `ubuntu-latest` | Builds the Release test build (`ENVFILE=.env.e2e`, JavaScript bundled in, x86_64 APK: `MAESTRO_BUILD_ONLY=1 scripts/maestro.sh android`), then installs the API 35 system image (retried 3 times, since a cut-short download used to fail the shard), starts an API 35 emulator with KVM (`reactivecircus/android-emulator-runner`) and runs the flows on it (`MAESTRO_APP=… scripts/maestro.sh android`); meanwhile the script closes any other app's "isn't responding" dialog (a stalled Pixel Launcher's dialog used to cover the app); after a failure it prints the runner's memory and any out-of-memory kills, and keeps the emulator's crash reports |
| `ios` | `xcode-27`, Xcode 27.3 (`DEVELOPER_DIR`) | `pod install`, boots the newest iPhone on the newest iOS no newer than that Xcode's simulator SDK (iOS 27.2 for 27.3) and turns its Reduce Motion on, as the Android job turns animations off, then `MAESTRO_BUILD=release scripts/maestro.sh ios`. Xcode 27.3, the Mac's build, because Expo SDK 59's generated `ExpoModulesProvider.swift` uses Swift 6.3 module selectors, which need Xcode 26.4 or newer (26.3 fails on them); pinned, so an image update can't change it |

The flows run as shards in parallel, each building the app (a `shard` matrix; `MAESTRO_SHARD=<i>/<n>` makes `scripts/maestro.sh` run every n-th flow file by path): Android 5 for every flow and 3 for the smoke set, iOS 3 for every flow and 1 for the smoke set (every case is in the table below). A run by hand can pick 1–5 shards instead with the `shards` input, for the platform it runs; each option shows its approximate minutes a shard, full / smoke (from the measured runs). `check.yml`'s smoke calls keep the default counts; the Monday runs use 1 shard, one run per platform (Android at 04:00 UTC, iOS at 04:05), told apart by their cron line. The run's title shows the shard count when a number was picked (not with `default`), for example `Maestro (ios, full, 1 shard, manual)` or `Maestro (android, full, 1 shard, weekly)`; a Monday run whose variable is off is `Maestro (<platform>, off, weekly)` and does nothing. Timeouts: Android 90 min a smoke shard and 180 a full one; iOS 150 for the smoke set (it took 97½ min, and 77 in the latest run) and 300 a full shard (every flow on 1 shard took 216 in run 51636025883, and a retry of failed flows can add about 25). The limits are the same whatever the shard count. Each job has its own concurrency group (`maestro-<platform>-<suite>-<shard>-<ref>`), not one built from `github.workflow`, which in a called workflow is the caller's and would clash with `check.yml`'s group: a newer smoke run cancels an older one, a second full run waits. The two platforms never cancel each other: a manual Android run and a manual iOS run go side by side. The manual run and the Monday run exist only once `maestro.yml` is on the default branch (`main`); before that, only `check.yml`'s smoke calls run it, from the pull request's own copy. Maestro is the pinned release, checked against its SHA-256 (`scripts/ci-install-maestro.sh`). The JUnit report, the stand-in's and build's logs and the screenshots of failed flows are uploaded as one artifact a job: `maestro-android-<shard>` and `maestro-ios-<shard>` (`-1` for a single job). Locally: `./check.sh maestro-android`, `./check.sh maestro-ios`.

Shards a run uses, a platform:

| Case | Android | iOS |
|---|---|---|
| Monday run (no inputs) | 1 | 1 |
| Manual, default, full | 5 | 3 |
| Manual, default, smoke | 3 | 1 |
| Manual, 1 shard, full or smoke | 1 | 1 |
| Manual, 2 shards, full or smoke | 2 | 2 |
| Manual, 3 shards, full or smoke | 3 | 3 |
| Manual, 4 shards, full or smoke | 4 | 4 |
| Manual, 5 shards, full or smoke | 5 | 5 |
| `check.yml`'s smoke call (pull request, push to `main`, manual or its own Monday run) | 3 | 1 |

A manual run is one platform, so only its column applies. A Monday run is one run per platform (Android at 04:00 UTC, iOS at 04:05), each only when its `MAESTRO_*_FULL_WEEKLY` variable is on, always every flow. `check.yml`'s call runs only when that platform's `MAESTRO_*_SMOKE` is on (on its own Monday run, not when that platform's `MAESTRO_*_FULL_WEEKLY` is).

The Release test build may use plain HTTP to the stand-in on the host (`10.0.2.2`, `localhost`, `127.0.0.1`) and nowhere else: `frontend-app/android/app/src/e2e/`, which `app/build.gradle` adds only when the env file sets `E2E=1`. Every other build, the store build's included, allows no plain HTTP. On iOS the app's `NSAllowsLocalNetworking` already allows `localhost` only.

### `terraform-lint`

| Step | Tool | What it checks |
|---|---|---|
| `terraform fmt -check -recursive` | Terraform 1.16.4 | Formatting from the repo root: the five stacks (`infra-live-backend/`, `infra-live-edge/`, `infra-live-frontend/`, `infra-live-scheduler/`, `infra-live-identity/`) and `modules/` — fails if any `.tf` file is unformatted |
| `terraform validate` | Terraform 1.16.4 | Every stack and module (`init -backend=false`, no credentials): misspelled arguments or attributes, wrong types, missing references (CI-15) |
| `tflint --init` | tflint 0.62.1 | Installs the plugins [`.tflint.hcl`](../.tflint.hcl) names: the AWS ruleset (`tflint-ruleset-aws` 0.49.0) |
| `tflint (infra-live-backend)` | tflint 0.62.1 + AWS ruleset | Deprecated syntax, unused variables, wrong argument types and best-practice violations, plus AWS values Terraform can't check itself (invalid instance and node types, engine versions, enum values) in backend infra |
| `tflint (infra-live-edge)` | tflint 0.62.1 + AWS ruleset | Same for edge infra (CloudFront / WAF / DNS) |
| `tflint (infra-live-frontend)` | tflint 0.62.1 + AWS ruleset | Same for frontend infra (S3 bucket policy) |
| `tflint (infra-live-scheduler)` | tflint 0.62.1 + AWS ruleset | Same for scheduler infra (EventBridge Scheduler) |
| `tflint (infra-live-identity)` | tflint 0.62.1 + AWS ruleset | Same for identity infra (Cognito user pools, triggers, SES, deletion ledger) |
| `tflint (modules)` | tflint 0.62.1 + AWS ruleset | Each shared module under `modules/` on its own |

### `terraform-test`

Runs alongside `terraform-lint`, so the tests don't wait for validate and tflint. Both jobs keep the Terraform providers in an Actions cache between runs, keyed by the lock files.

| Step | Tool | What it checks |
|---|---|---|
| `terraform test` (modules + stacks) | Terraform 1.16.4 | Each module's tests plus all five stacks' own tests, against mock providers (no credentials, nothing created) |
| `terraform test` per environment | Terraform 1.16.4 | All five stacks once per environment with its own tfvars (`tests/envs`), against mock providers; the scheduler has no prod, and the identity stack also runs `local` |

### `lambda-edge-test` (Node.js 22)

Renders each Lambda@Edge template (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`, `token-handler-lambda.js.tpl`) through a real `terraform apply` in a temp directory (`render-template.js`, not a hand-rolled reimplementation of HCL's `templatefile()` syntax), so the tests exercise exactly what gets deployed to Lambda@Edge.

| Step | Tool | What it checks |
|---|---|---|
| Routing data in sync | `scripts/sync-routing.mjs --check` | The generated copies of `shared/routing.json` (backend and both frontends) and the frontends' time zone table from `shared/time-zones.json` are up to date |
| Gateway config in sync | `scripts/sync-gateway.mjs --check` | `local/gateway/nginx.conf` matches `shared/service-routes.json`, and every public path in `backend/openapi/*.json` reaches its own service under those rules |
| `node --test jwt-validator-lambda.test.js` | Node's built-in test runner | The Cognito access-token check against every pool, routing by the token's pool (cookie or Bearer), the runtime JWKS fetch, the CSRF rule, 401/503 fail-closed behaviour |
| `node --test token-handler-lambda.test.js` | Node's built-in test runner | The web token handler on `/auth/*`: sign-in with PKCE, the callback's checks and code exchange, refresh, sign-out, the cookies' attributes and the CSRF rule, with Cognito and Secrets Manager faked |
| `node --test local/token-handler/server.test.js` | Node's built-in test runner | The token handler's stand-in for the local stack's mode 2 (docs/cognito-auth-plan.md 6.3): its fill of the template against Terraform's render, the local cookie names, a sign-in, refresh and sign-out with Cognito faked |
| `node --test spa-rewrite.test.js` | Node's built-in test runner | The SPA-rewrite CloudFront Function |
| `scripts/*.test.sh` | bash, against fakes (`aws`, `curl`, `terraform`) | `ecs-services`, `fill-service-secrets`, `service-token-keys`, `valkey-capacity`, `smoke`, `drift`, `frontend-publish`, `frontend-release` and `workflow-inputs` (no AWS access) |
| `test_dispatcher.py` | python3 (standard library) | The scheduler's GitHub dispatcher (`infra-live-scheduler/lambda/`), with no AWS or GitHub access |
| `test_pre_signup.py`, `test_pre_token.py` | python3 (standard library) | The Cognito triggers (`modules/cognito/functions/`): Google linking to an invited account and the refusals, and the `uid` claim, against a fake Cognito |
| Service lists match services.tf | `scripts/check-service-lists.sh` | The runtimes named in the deploy / restart / promote `service` input help text match `services.tf`, in `deploy_order` |
| Skill paths exist | `scripts/check-skill-paths.py`, python3 (standard library); its own tests first, `scripts/check-skill-paths.test.sh` | Every repo path, reference file and workflow named in inline code in `.claude/skills/` exists, so a rename can't leave a skill pointing at nothing (placeholders, patterns and unanchored relative paths are skipped). Locally: `./check.sh scripts` or `python3 scripts/check-skill-paths.py` |
| ShellCheck | shellcheck | Every tracked shell script (`git ls-files '*.sh'`), `check.sh` included |
| actionlint | actionlint v1.7.12 (release tarball, SHA-256 checked) | Every workflow: expressions, job and step references, inputs and outputs, and each `run:` script through ShellCheck |

### `backend-test` (Python 3.13, needs: backend-lint)

Runs after `backend-lint` passes, for the shared package and the tools (each service has its own job below). Valkey runs as a service container; MongoDB 8.0 is started as a single-node replica set by `scripts/ci-start-mongo.sh` (a service container can't pass `--replSet`, and change streams and transactions need a replica set), the same way `docker-compose.yml` runs it.

| Step | Tool | What it checks |
|---|---|---|
| `pytest common/tests tools/tests --cov=common --cov-branch --cov-report=term-missing --cov-fail-under=99` | pytest 9.2.0 + pytest-cov 7.1.0 | `backend/common/` and `backend/tools/` tests, with `common`'s line + branch coverage gated at 99%. `MONGODB_TEST_URI` and `REDIS_URL` point the live Mongo/Valkey tests at the instances above, and `REQUIRE_LIVE_SERVICES=1` makes a skipped one fail the job instead of passing silently |

Coverage reports are printed to the job log with `--cov-report=term-missing` so uncovered lines are visible without downloading an artifact.

### `backend-service-list`, `backend-service`, `backend-services` (Python 3.13)

`backend-service-list` finds the services from the tree (`tools/services.py --json`), so a new service gets its job without editing the workflow. `backend-service` is a matrix with one job per service (`fail-fast: false`), each with its own Valkey container and replica-set MongoDB. Each installs only its own `requirements.txt` plus the test and lint tools (`scripts/install-backend-service.sh`), the way its image does, which proves the file is complete.

| Step | Tool | What it checks |
|---|---|---|
| `mypy <service>/` | mypy 2.4.1 | The service's own code, with only its own packages installed |
| `pytest <service>/tests --cov=<service> --cov-branch --cov-fail-under=99` | pytest + pytest-cov | The service's tests, line + branch coverage gated at 99% |
| OpenAPI spec up to date | `tools/export-openapi.py --service <service>` + `git status` | Regenerates `backend/openapi/<service>.json` from the code and fails if the committed copy is missing or differs, i.e. someone changed an endpoint without regenerating and committing it. A service without an `app/main.py` would be skipped (every service has one today) |

`backend-services` is one stable check name for branch protection: it passes only if the list job succeeded and every matrix job passed.

### `dast` (needs: backend-lint + frontend-lint + frontend-app-lint)

Runs dynamic application security testing against the local stack (`docker-compose.yml`) started in the job, fronted by its nginx gateway the way the ALB fronts the services: every service and worker, Mongo, Valkey and Moto. The job writes a `.env` with nothing in it but a comment: everything is compose's defaults, the test values (the `mongo` container, and the `moto` service for every AWS call, S3 included), so it never reaches Atlas or AWS. It runs `docker compose up -d --build`, which builds Moto and creates its topics, queues and buckets (`moto-setup`) before the services start. It waits up to 3 minutes for `http://localhost:8088/gateway/health` and each service's `/health` (read inside its container) before running any scan (`scripts/ci-wait-stack.sh`, which `e2e` uses too). Both scan steps carry `continue-on-error: true`; a final gate step collects outcomes and fails the job after all tools complete.

| Step | Tool | What it checks |
|---|---|---|
| Spectral (service OpenAPI specs) | spectral-cli 6.17.1 (devDependency in `frontend/package.json`) | Lints the committed `backend/openapi/*.json` against `.spectral.yaml` — every operation must declare a security scheme and have a unique `operationId` (errors); tags, descriptions and `info.contact` are warnings. The `backend-service` jobs check each spec matches its code |
| Nuclei (DAST) | nuclei v3.3.9, with nuclei-templates v10.1.3 (pinned archive, SHA-256 checked; `-duc`: no download or update check at run time) | Probes the gateway at `http://localhost:8088` with `http/misconfiguration`, `http/exposures`, and `http/technologies` templates at medium/high/critical severity — detects missing security headers, exposed debug endpoints, dangerous HTTP methods |

### `e2e`

Runs the end-to-end journeys in `scripts/e2e` against the local stack, as `RUN_E2E=1 ./check.sh` does: `full-journey.py` (every endpoint through the gateway and every kind of generation), `account-deletion.py` (nothing of a deleted account is left in Mongo, Valkey or Moto) and `convergence.py` (killed workers, late events and finishing jobs converge). The job writes a `.env` with only the `ci` environment's `OPENAI_API_KEY` (signing in is Moto's Cognito), then starts the stack in test mode (`docker compose --env-file .env --env-file .env.test up -d --build`: every service on the `mongo` container and Moto), which `scripts/e2e/stack.py` requires. It waits for the stack with `scripts/ci-wait-stack.sh`. The three scripts are separate steps; the second and third run even if an earlier one failed, and on a failure the job prints the containers' state and their last 200 log lines.

The generations are real provider calls, about 20 a run (cents with `gpt-5.4-mini`). At about 8 minutes it's one of the longest jobs, so it starts at once rather than after the backend's tests (a broken backend spends a few cents). It's skipped where GitHub gives no secrets (fork and Dependabot pull requests). It fails at once, naming the setting, if the `ci` environment has no `OPENAI_API_KEY`.

**Setup, once:** Settings → Environments → **New environment** `ci`, then add the secret `OPENAI_API_KEY`. Use a key of its own (an OpenAI project for CI) with a low monthly budget limit, not a deployed environment's key: it reaches pull requests from this repository's branches, and a separate key can be revoked or capped without touching dev, stg or prod. No deployment protection rules on `ci`: a required reviewer would hold every PR's checks.

### `security-scan`

All steps run without cloud credentials. The checkout uses `fetch-depth: 0` so gitleaks can scan the full commit history, not just the current working tree. Gitleaks is installed from the upstream release tarball with SHA-256 checksum verification before extraction. Every security-check step carries `continue-on-error: true` so all tools complete even if an earlier one fails; a final gate step (`if: always()`) collects the outcome of every step and fails the job — printing the full list of which checks failed — only after all tools have run. The service images are scanned in a job of their own, `image-scan` (below), so the two run side by side. Steps are grouped by the runtime they require.

| Step | Tool | What it checks |
|---|---|---|
| Gitleaks | gitleaks v8.30.1 (CLI) | Full git history — accidentally committed secrets, API keys, private keys, tokens |
| Hadolint | hadolint-action 3.5.0 | `backend/Dockerfile` and `frontend/Dockerfile` — Dockerfile best practices: running as root, `latest` tag, insecure instructions |
| Bandit | bandit 1.9.4 | `backend/tools/`, `backend/common/` and each service directory — Python SAST: hard-coded secrets, injection, insecure API calls (medium+ severity) |
| Semgrep | semgrep 1.189.0 (`p/security-audit`) | `backend/tools/`, `backend/common/`, each service directory, `frontend/src/`, `frontend-app/src/` — advanced Python and JavaScript/React SAST patterns |
| pip-audit | pip-audit 2.10.1 | Each service's `requirements.txt` (`scripts/audit-backend-services.sh`; the `buddy-common` line is left out) — dependency CVE scan (PyPA/OSV DB); PYSEC-2025-183 suppressed (disputed, no fix) |
| zizmor | zizmor 1.33.1 (`backend/requirements-security.txt`) | `.github/` (the workflows and `dependabot.yml`), offline — script injection through `${{ }}`, broad token permissions, persisted checkout credentials, unpinned actions, Dependabot cooldown. Exceptions, each with its reason, are in `.github/zizmor.yml` |
| Checkov | checkov 3.4.14 | Every Terraform root and module (`infra-live-*/terraform/`, `modules/`), in one scan from the repo root (given several `-d`, this version scans only the first) — Terraform IaC misconfigurations (open S3 buckets, missing encryption, overly permissive IAM). Also written as SARIF |
| npm audit / yarn audit | npm, yarn | `frontend/` and `frontend-app/` — dependency CVE scans (high/critical only, known no-fix dev-tooling advisories ignored) |
| Retire.js | retire (devDependency) | `frontend/` and `frontend-app/` — browser library CVEs not always caught by npm audit |
| Trivy (fs) | trivy-action 0.36.0 | `backend/`, `frontend/`, `frontend-app/` — HIGH/CRITICAL CVEs in Python and npm packages using the Trivy advisory DB (complements pip-audit / npm audit) |
| Trivy (license) | trivy-action 0.36.0 | `backend/`, `frontend/`, `frontend-app/` — HIGH/CRITICAL license violations (GPL, AGPL, LGPL) |
| Trivy (frontend SBOMs) | trivy-action 0.36.0 | `frontend/` and `frontend-app/` — generate `sbom-frontend.cyclonedx.json` and `sbom-frontend-app.cyclonedx.json` (CycloneDX), uploaded as 90-day workflow artifacts |
| Trivy config (infra-live-backend) | trivy (CLI) | `infra-live-backend/terraform/` — IaC security misconfigurations using Trivy's built-in Terraform rule set (tfsec successor); complements Checkov with a second rule database; `trivy config` accepts one directory at a time |
| Trivy config (infra-live-edge) | trivy (CLI) | `infra-live-edge/terraform/` — same |
| Trivy config (infra-live-frontend) | trivy (CLI) | `infra-live-frontend/terraform/` — same |
| Trivy config (infra-live-scheduler) | trivy (CLI) | `infra-live-scheduler/terraform/` — same |
| Trivy config (infra-live-identity) | trivy (CLI) | `infra-live-identity/terraform/` — same |
| Trivy config (modules) | trivy (CLI) | `modules/` — same |
| Trivy config (SARIF report) | trivy (CLI) | The whole repo, HIGH/CRITICAL, as SARIF for code scanning; reporting only (the six steps above gate) |
| Build the service images (`image-scan` job) | docker | Builds `superpower-<service>:scan` for every service (`--build-arg SERVICE=<service>`); shared by the three image-level checks below |
| Trivy (service image scans) (`image-scan` job) | trivy (CLI) | Each service image — OS-level HIGH/CRITICAL CVEs in the Debian base layer packages (fixed ones only, `--ignore-unfixed`); the error names the failing services |
| Dockle (`image-scan` job) | dockle (installed from release tarball) | Each service image — CIS Docker Benchmark: root user check, secrets baked into layers, missing `HEALTHCHECK`, unnecessary `setuid`/`setgid` bits |
| SBOMs (service images) (`image-scan` job) | trivy (CLI) | One `sbom-backend-<service>.cyclonedx.json` per service image, uploaded together as the `sbom-backend` 90-day workflow artifact |

### `image-scan` (needs: backend-lint)

Builds one image per service (`backend/Dockerfile` with `--build-arg SERVICE=<service>`, services found by `backend/tools/services.py`), then scans each: Trivy for OS-level HIGH/CRITICAL CVEs in the Debian base layer (fixed ones only), Dockle for the CIS Docker Benchmark, and a CycloneDX SBOM per image (the `sbom-backend` artifact). Trivy is the version `security-scan`'s steps use (`aquasecurity/setup-trivy`). Like `security-scan`, both scans run to the end and a final step fails the job naming the ones that failed. It was the last part of `security-scan` (the builds were about 3 of its 9 minutes).

### `codeql`

Runs two matrix jobs in parallel after `backend-lint`, `frontend-lint`, and `frontend-app-lint` pass. Results are uploaded to the GitHub Security tab and are visible under **Security → Code scanning**. `fail-fast: false` ensures both languages complete independently — a failure in one does not abort the other.

| Matrix | Language | What it checks |
|---|---|---|
| `python` | Python 3.13 | The repository's Python (the backend services, `backend/common/`, `backend/tools/`, `scripts/`) — dataflow and taint analysis, injection flaws, insecure API usage (`security-extended` query suite) |
| `javascript-typescript` | JavaScript/TypeScript | `frontend/src/` and `frontend-app/src/` — XSS, prototype pollution, unsafe regex, DOM-based vulnerabilities (`security-extended` query suite) |

CodeQL requires `security-events: write` permission (set at the job level) to upload SARIF results. It cannot be run locally — it runs only in GitHub Actions CI.

### `code-scanning`

Uploads the security scan's SARIF reports (semgrep, checkov, trivy config: the `sarif-reports` artifact, kept 7 days) to **Security → Code scanning**, one category per tool, next to CodeQL's, so findings keep a triage history (production-readiness review, CI-08). It's a separate job so `security-events: write` never reaches the job that runs the scanners. It runs even when the scan failed, and is skipped where GitHub gives a read-only token: pull requests from forks and Dependabot.

**Repository settings that would make these results gate merges** (Settings → Rules → Rulesets, on `main`; they live in GitHub, not in this repo). Not set today: with one maintainer, the results are read before merging instead. Add them when more people work on the repo:
- **Require status checks to pass:** the `Check` workflow's jobs (at least `Security Scan`, `CodeQL`, the backend and frontend jobs).
- **Require code scanning results:** CodeQL, with security alerts at High or higher (and alerts at Error) blocking. Add semgrep, checkov and trivy-config too once their first results have been triaged.

### `dependency-review`

Runs only on pull requests (`if: github.event_name == 'pull_request'`). Uses the GitHub-native `dependency-review-action@v5` to detect any newly introduced dependency with a known HIGH or CRITICAL vulnerability, comparing the PR's lockfile changes against GitHub's vulnerability database. When it fails, it posts a summary comment on the PR (`comment-summary-in-pr: on-failure`, CI-17); otherwise the summary is in the job log. It runs independently of other jobs and does not block push pipelines.

| Step | Tool | What it checks |
|---|---|---|
| Dependency Review | dependency-review-action v5 | Newly added or changed dependencies (e.g. `package-lock.json`, `yarn.lock`, the services' `requirements.txt`) that have HIGH/CRITICAL CVEs — blocks merge if any are found |

## One-time AWS setup: GitHub OIDC identity provider

Done once per AWS account.

### Step 1 — Add GitHub as an OIDC provider in IAM

In the [AWS IAM console](https://console.aws.amazon.com/iam/) go to **Identity providers → Add provider**:

| Field | Value |
|---|---|
| Provider type | OpenID Connect |
| Provider URL | `https://token.actions.githubusercontent.com` |
| Audience | `sts.amazonaws.com` |

Click **Get thumbprint**, then **Add provider**.

### Step 2 — Create the IAM role

Go to **IAM → Roles → Create role**:

1. Trusted entity type: **Web identity**
2. Identity provider: `token.actions.githubusercontent.com`
3. Audience: `sts.amazonaws.com`
4. Scope it to the environment that lives in this account:
   - Condition key: `token.actions.githubusercontent.com:sub`
   - Operator: `StringLike`
   - Value: `repo:YOUR_GITHUB_ORG/buddy-app:environment:<env>`, e.g. `…:environment:stg` in stg's account and `…:environment:prod` in prod's. Every job that assumes the role runs in a GitHub environment, so this is the token's `sub`. In an account that hosts several environments, list each one. ([environments.md](environments.md), section 4, is the full per-account setup.)
5. Attach the `AdministratorAccess` managed policy (or a scoped policy covering ECS, ECR, ELB, VPC, CloudFront, WAF, S3, Route 53, ACM, Secrets Manager, SSM, IAM, GuardDuty, CloudTrail, EventBridge Scheduler, and Lambda).
6. Name the role and copy the **Role ARN** — this becomes the `ROLE_ARN` environment variable.

## Required GitHub environment variables and secrets

Configure both under **Settings → Environments → `<env>`**, one set per environment: `dev`, `sbx`, `stg`, `prod`.
- **Variables** (`vars.*`): everything that isn't a credential, such as names, IDs, ARNs, model names and public keys. They're readable in the UI and show unmasked in logs, so a run is easy to check.
- **Secrets** (`secrets.*`): credentials only. They're write-only and masked in logs.

Both are scoped to the environment the same way, so each job sees its own environment's values. In promote, the export job sees the source environment and the promote job the target. A missing value fails the run up front; the error tags each missing variable with `(variable)`.

Each environment has its own AWS account. If environments ever share an account, each must still point at its **own** S3 buckets (`ASSETS_BUCKET_NAME`, `SPA_BUCKET_NAME`, and their `UPLOADS_BUCKET_NAMES` entries). The edge and frontend stacks replace each bucket's whole policy with one that trusts only that environment's CloudFront distribution, so a shared bucket breaks the other environment with 403s. For the same reason `GLOBAL_LOGGING_BUCKET_NAME` must be a different bucket from the `us-east-1` entry of `REGIONAL_LOGGING_BUCKET_NAMES`.

### Variables — per-region values (TF-01)

Each is a single-line JSON map keyed by AWS region, with an entry for every region the environment uses (`backend_regions`). Adding a region means adding one key to each map; no workflow changes. A missing or empty entry fails the run before Terraform, naming the variable and region.

| Variable | Value | Used by |
|---|---|---|
| `ACM_CERTIFICATE_ARNS` | `{"ap-south-1": "arn:aws:acm:ap-south-1:…", "us-east-1": "arn:aws:acm:us-east-1:…"}`: one ACM cert per region for that region's backend ALB. The **`us-east-1` entry is always required**, because it's also CloudFront's viewer certificate (CloudFront needs its cert in `us-east-1`), so it must cover the public domain too. | `terraform-live-backend` (that region's entry), `terraform-live-edge` (`us-east-1`) |
| `UPLOADS_BUCKET_NAMES` | `{"ap-south-1": "<uploads bucket>", …}`: the pre-existing, private uploads bucket per region | `terraform-live-backend` (CORS, lifecycle, IAM), `terraform-live-edge` (CSP `connect-src`) |
| `REGIONAL_LOGGING_BUCKET_NAMES` | `{"ap-south-1": "<logging bucket>", …}`: pre-existing bucket per region for CloudTrail and/or ALB access logs. An entry is **required for every region**, even where `enable_cloudtrail` / `enable_alb_access_logs` are off. | `terraform-live-backend` |

They replace the old per-region secrets `ACM_CERTIFICATE_ARN_<REGION>`, `UPLOADS_BUCKET_NAME_<REGION>` and `REGIONAL_LOGGING_BUCKET_NAME_<REGION>`.

### Variables — infrastructure (Terraform + deploy workflows)

| Variable | Value |
|---|---|
| `ROLE_ARN` | ARN of the IAM OIDC role. Not a credential: the role's trust policy decides who can assume it. It does show the AWS account ID in logs. |
| `APP_NAME` | App identifier used as resource-name and SSM parameter prefix, e.g. `superpower` |
| `STATE_BUCKET` | S3 bucket name for Terraform remote state |
| `ASSETS_BUCKET_NAME` | Pre-existing S3 bucket name (in `us-east-1`) used to store static assets under `app-assets/` and to hold any backend-generated files. Used by `terraform-live-backend` (ECS env var `ASSETS_BUCKET_NAME`), `terraform-live-edge` (CloudFront origin + bucket policy) and the mobile builds. |
| `DOMAIN_NAME` | Root domain, e.g. `example.com` |
| `SUBDOMAIN` | Frontend subdomain prefix, e.g. `app`. The backend/internal subdomain (`{subdomain}-internal`) is derived from this at workflow runtime; there is no separate value for it. |
| `HOSTED_ZONE_ID` | Route 53 hosted zone ID for this environment's `DOMAIN_NAME`. The zone must be in the **same AWS account** as this environment's `ROLE_ARN` (both the public CloudFront record and the internal ALB records are written into it), so prod's zone lives in the prod account. A subdomain zone needs NS delegation from its parent zone. |
| `SPA_BUCKET_NAME` | Pre-existing S3 bucket name for the compiled frontend assets — used by `terraform-live-edge` to configure the CloudFront origin pointing to the frontend S3 bucket. |
| `GLOBAL_LOGGING_BUCKET_NAME` | Pre-existing S3 bucket in `us-east-1` for the edge module's CloudTrail trail and/or WAF Firehose logs (`terraform-live-edge` only; required on prod, and whenever `enable_cloudtrail` or `enable_waf_logging` is true) |
| `OPS_EMAIL` | Operator (preferably team/distribution-list) email for the CloudWatch alarm SNS subscriptions: the backend's (`enable_ops_email = true`), the edge stack's us-east-1 topic (`enable_alarms = true`), the identity stack's topic in each region for the Pre token generation trigger's errors and throttles (`enable_alarms = true`, `infra-live-identity/terraform/alarms.tf`) and the scheduler's dispatcher alerts (`enable_alarms = true`, stg only). The first three are on in stg and prod, so set it in both environments; Terraform's own validation enforces this, the workflow does not. Confirm each subscription email SNS sends after the first apply. Shows in logs, so keep it a team address. |
| `ATLAS_PROJECT_ID` | The environment's Atlas project ID, for the PrivateLink endpoint `terraform-live-backend` makes (DEC-02). Set in stg and prod; unset in dev and sbx. When it's set, `MONGODB_ATLAS_PUBLIC_KEY` and `MONGODB_ATLAS_PRIVATE_KEY` are required. See [environments.md](environments.md). |

### Variables — application config (injected into ECS task environment by `terraform-live-backend.yml`)

| Variable | Value |
|---|---|
| `COGNITO_GOOGLE_CLIENT_ID` | Optional: the Google OAuth Web client the environment's Cognito user pools sign in with ([cognito-auth-plan.md](cognito-auth-plan.md) 6.1), with `COGNITO_GOOGLE_CLIENT_SECRET`. Its authorised redirect URIs are each pool's `https://<auth domain>/oauth2/idpresponse`. Empty: no Google sign-in. Used by `terraform-live-identity.yml` |
| `LOCAL_COGNITO_GOOGLE_CLIENT_ID` | dev's environment only, optional: the same for the `local` identity environment (its own Google client), with `LOCAL_COGNITO_GOOGLE_CLIENT_SECRET` |
| `OPENAI_MODEL` | Required, e.g. `gpt-5.4-mini` |
| `ANTHROPIC_MODEL` | Required, e.g. `claude-sonnet-4-6` |

### Variables — frontend build (baked into the bundle by `deploy-live-frontend.yml` / `promote-live-frontend.yml`)

None. The web app's sign-in is managed login's, so it needs no Google client ID (the
`VITE_GOOGLE_CLIENT_ID` variable went in [cognito-auth-plan.md](cognito-auth-plan.md) phase 2c:
delete it from each GitHub environment). `VITE_API_URL` is **not** configured: it's computed in the workflow from `SUBDOMAIN` and `DOMAIN_NAME` and injected into the build environment at runtime.

### Secrets — credentials only

| Secret | Value |
|---|---|
| `MONGODB_URIS` | JSON object, service → that service's own connection string, on **this environment's own Atlas cluster** (never shared between environments: the database names are the same everywhere). One database user per service, `<APP_NAME>-<env>-<service>` with `readWrite` plus the `collMod` action on its own database only (a custom role: each service keeps its collections' `$jsonSchema` validators current with `collMod`, which `readWrite` lacks), e.g. `{"users": "mongodb+srv://superpower-sbx-users:<pass>@<cluster-host>/?retryWrites=true&w=majority&appName=superpower-sbx-users", "children": "…"}`. Needs every service with a database: `users`, `children`, `onboarding`, `discover`, `grow`, `transform`, `release` (not `shared`); `terraform-live-backend` refuses to fill any secret if one is missing. No database name in the path: each service uses `MONGODB_DB_NAME`, its own name. URL-encode special characters in passwords. stg and prod: the cluster's private-endpoint (`-pl-0`) host. **One Atlas cluster per region** (Cognito plan phase 5, [GLOBAL_ROUTING_MONGO_ATLAS.md](../GLOBAL_ROUTING_MONGO_ATLAS.md)): key the object by region instead, region → that service object, e.g. `{"ap-south-1": {"users": "…", …}, "eu-west-1": {"users": "…", …}}`, each with that region's cluster host. Each region's apply fills its secrets from its own entry and refuses to run without one; a flat object is used in every region. |
| `MONGODB_ATLAS_PUBLIC_KEY` | Public half of a project-scoped Atlas API key, for the PrivateLink endpoint. Required whenever `ATLAS_PROJECT_ID` is set (stg and prod). Used by `terraform-live-backend`. |
| `MONGODB_ATLAS_PRIVATE_KEY` | Private half of that Atlas API key (see `MONGODB_ATLAS_PUBLIC_KEY`). |
| `OPENAI_API_KEY` | OpenAI key — at least one of `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` is required (the generating services refuse to start without one); an unset one stays `REPLACE_ME` in their secrets |
| `ANTHROPIC_API_KEY` | Anthropic key (see `OPENAI_API_KEY`) |
| `ORIGIN_VERIFY_SECRET` | Shared secret CloudFront attaches as the `X-Origin-Verify` header on every request to the backend ALB; the ALB listener rules reject anything without a matching header, so a request that reaches the ALB via CloudFront's shared IP range but bypassed this app's own distribution (and therefore its Lambda@Edge JWT check) gets a fixed 403. **Must be identical** between `terraform-live-backend` and `terraform-live-edge` — both read it from this same secret. |
| `ORIGIN_VERIFY_SECRET_NEXT` | **Optional — set only during a rotation.** While set, every ALB accepts it as well as `ORIGIN_VERIFY_SECRET`, and CloudFront sends it instead. See [infra-operations.md](infra-operations.md#rotating-the-origin-verify-secret). |
| `COGNITO_GOOGLE_CLIENT_SECRET` | Optional: the client secret of the Google OAuth client the environment's user pools sign in with (`COGNITO_GOOGLE_CLIENT_ID`). Unset with the ID unset: no Google sign-in. Used by `terraform-live-identity.yml` on its plan, apply and drift steps only, as a sensitive Terraform variable (it's in the identity stack's state, as Cognito keeps it). |
| `LOCAL_COGNITO_GOOGLE_CLIENT_SECRET` | dev's environment only, optional: the same for the `local` identity environment's pools (a separate Google client, whose redirect URIs are the `local-auth-<location>` domains). |
| `GIT_ACTIONS_PAT` | A **fine-grained** GitHub token for the scheduler's Lambda dispatcher, which lists `terraform-live-all`'s recent runs and starts one. Repository access: only this repository; permission: **Actions: Read and write**, nothing else (Metadata: Read is added automatically). Don't use a classic token: its `repo` + `workflow` scopes reach every repository the account can (SEC-03). It expires (up to a year): renew it, update the secret, and run `terraform-live-scheduler` (apply). Used by `terraform-live-scheduler.yml`, which writes it to Secrets Manager after Terraform (`scripts/scheduler-pat.sh`), so it's never in state; needed by `apply` only. |

### Mobile build (`build-ios-ipa.yml`)

Both mobile builds read the user pools they build in from the identity stack's SSM parameters
(`/<app>/<env>/identity/<location>/user_pool_id`, `client_ids` and `domain`), in a job of their
own with `ROLE_ARN`'s credentials and no package code (`scripts/mobile-pools.sh`;
[cognito-auth-plan.md](cognito-auth-plan.md) decision 13.1 item 3), so they need
`APP_NAME` and the identity stack applied first, and no client ID of their own: Google sign-in
is on managed login. The `GOOGLE_CLIENT_ID` and `IOS_CLIENT_ID` variables went in phase 2d:
delete them from each GitHub environment. The Team ID is an environment **variable**: it
appears in every app the team signs. Only the signing material is secret. The signing Team ID comes from the provisioning profile itself
(its `TeamIdentifier`), so the two can't disagree; `IOS_APPLE_TEAM_ID` is optional, and when set
the build fails unless it's the profile's team.

| Name (kind) | Value |
|---|---|
| `IOS_APPLE_TEAM_ID` (variable, optional) | Apple Developer Team ID; only checked against the profile's team |
| `IOS_CERTIFICATE_P12_BASE64` (secret) | Base64-encoded `.p12` code-signing certificate |
| `IOS_CERTIFICATE_PASSWORD` (secret) | Password for the `.p12` certificate |
| `IOS_PROVISIONING_PROFILE_BASE64` (secret) | Base64-encoded mobile provisioning profile |

`build-android-apk.yml` needs no Android-specific values beyond ones already listed above (`SUBDOMAIN`, `DOMAIN_NAME`, `APP_NAME`, `ROLE_ARN`, `ASSETS_BUCKET_NAME` — all variables).

### Moving an existing environment from secrets to variables

1. Add every value in the variable tables above as an environment **variable**, with the same name and value as the old secret.
2. Merge the workflow change.
3. Once each workflow has run successfully in that environment, delete the old secrets of the same names. A secret and a variable with the same name don't conflict, because workflows read only `vars.*` for these.

At least one LLM API key must be set to enable LLM features.
