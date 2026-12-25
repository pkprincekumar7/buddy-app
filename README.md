# Superpower

A child development app for parents. Stack: **React 19 + TypeScript (Vite)** web app, a **React Native** phone app (`frontend-app/`, a port of the web app), a **FastAPI** backend split into services (auth, users, children, onboarding, discover, grow, transform, release and shared, each but shared with its own worker and its own **MongoDB** database; PyMongo async driver), events over SNS/SQS, **Valkey** (rate limits, the authorization cache), optional LLM providers (**OpenAI**, **Anthropic**, **Gemini**) and **OpenAI Whisper** for audio transcription. Deployed to AWS (multi-region ECS behind CloudFront) with Terraform. Run everything locally with **Docker Compose**, API through the gateway on port 8088, in manual mode against your own Atlas cluster and S3 bucket (`docker compose up -d --build`) or test mode on local stand-ins (`docker compose --env-file .env --env-file .env.test up -d --build`, see [Manual and test modes](docs/getting-started.md#manual-and-test-modes)); the frontends' dev servers run against it.

Web frontend: **Tailwind CSS v4** + **shadcn/ui** (Radix UI primitives), **TanStack React Query v5**, **Framer Motion v11**, **React Router v8**, **next-themes**, **Sonner**. Phone app: **React Native 0.89** + **Expo 59**, **NativeWind v4**, **React Navigation 7**, **Reanimated 4.8** (see [frontend-app/README.md](frontend-app/README.md)).

## Documentation

| Topic | File |
|---|---|
| Quick start, local dev, MongoDB, Google Sign-In, admin setup | [docs/getting-started.md](docs/getting-started.md) |
| S3 static assets — setup, upload, local dev config | [docs/static-assets.md](docs/static-assets.md) |
| Pre-commit hooks, check.sh, ruff/mypy config | [docs/code-quality.md](docs/code-quality.md) |
| `check.sh`: every option, group and variable, with examples | [docs/check-sh.md](docs/check-sh.md) |
| `check.yml` and `maestro.yml`: triggers, jobs, order, Maestro variables, times, cost | [docs/check-yml.md](docs/check-yml.md) |
| API routes reference | [docs/api.md](docs/api.md) |
| Frontend pages and routing | [docs/frontend.md](docs/frontend.md) |
| GitHub Actions workflows, AWS OIDC, secrets | [docs/ci-cd.md](docs/ci-cd.md) |
| Dependabot PRs: merge order, rebasing (`rebase-pr`), merging, failures seen | [docs/dependabot-prs.md](docs/dependabot-prs.md) |
| Adding an environment (dev/qa/stg/perf/prod…) across AWS accounts and regions | [docs/environments.md](docs/environments.md) |
| First stg apply and deploy, and the checks that need a running environment | [docs/stg-first-deploy.md](docs/stg-first-deploy.md) |
| Where personal data is stored and which processors receive it (residency matrix) | [docs/data-residency.md](docs/data-residency.md) |
| Running tests and coverage | [docs/tests.md](docs/tests.md) |
| Every command to run the web app's and the phone app's tests | [frontend/TESTING.md](frontend/TESTING.md), [frontend-app/TESTING.md](frontend-app/TESTING.md) |
| The browser tests' plan: layout, stubbed API, conventions, pitfalls | [docs/web-ui-test-plan.md](docs/web-ui-test-plan.md) |
| The device tests' plan (Maestro) and their CI run times | [docs/mobile-ui-test-plan.md](docs/mobile-ui-test-plan.md), [docs/maestro-runs.md](docs/maestro-runs.md) |
| What the tooling and CI enforce today, and the open gaps | [CODE_QUALITY_STANDARDS.md](CODE_QUALITY_STANDARDS.md) |
| Production readiness review of the Terraform and GitHub Actions | [docs/production-readiness-review.md](docs/production-readiness-review.md) |
| JWT signing keys, and the GitHub Actions secrets and variables inventory | [docs/jwt-keys.md](docs/jwt-keys.md) |
| Infrastructure architecture (multi-region backend, edge routing, deployment sequence) | [docs/infra-architecture-multi-region.md](docs/infra-architecture-multi-region.md) |
| Per-service AWS cost breakdown and hourly rates | [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md) |
| AWS resource inventory (all Terraform-managed resources) | [docs/aws-resources.md](docs/aws-resources.md) |
| Infra operations — SSM hand-off, state paths, ECS task-definition behaviour, secret rotation, DNS names | [docs/infra-operations.md](docs/infra-operations.md) |
| Proposal: splitting the backend into services with their own databases — auth, users, children and each journey circle — with events, sagas, authorization and build order | [docs/auth-users-split.md](docs/auth-users-split.md) |

## Product notes

- **LLM providers**: do not commit keys. Set at least one of `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`. Auto-selection priority: OpenAI → Anthropic → Gemini. Model defaults: `gpt-5.4-mini`, `claude-sonnet-4-6`, `gemini-3-flash` (override via `OPENAI_MODEL`, `ANTHROPIC_MODEL`, `GEMINI_MODEL`). Only the discover, grow, transform and release workers generate; without any key each generation job fails at once with a clear error. Speech-to-text (shared's `POST /api/v1/speech/transcriptions`) requires `OPENAI_API_KEY` (OpenAI Whisper) and answers `503` without it.
- **Rate limiting**: `POST /api/v1/auth/register` and Google auth are capped at 5 requests/minute per IP; login at 10/minute. LLM calls are also rate-limited per user across every circle (sliding window, default 200 calls/hour, `LLM_HOURLY_LIMIT`) in Valkey (`REDIS_URL`); while Valkey is unreachable the limits are counted per task, which doesn't hold across several containers.
- **Session management**: the access token has a 30-minute lifetime; the refresh token lasts 24 hours. `AuthContext` schedules a proactive silent refresh 60 seconds before the access token would expire. If the silent refresh returns 401/403 (refresh token expired or revoked), the app dispatches a `superpower:auth-expired` custom event and the user is logged out. Network hiccups retry after 30 seconds.
