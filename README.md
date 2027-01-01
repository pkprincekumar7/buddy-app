# Superpower

A child development app for parents. Stack: **React 19 + TypeScript (Vite)** web app, a **React Native** phone app (`frontend-app/`, a port of the web app), a **FastAPI** backend split into services (users, children, onboarding, discover, grow, transform, release and shared, each but shared with its own worker and its own **MongoDB** database; PyMongo async driver), events over SNS/SQS, **Valkey** (rate limits, the authorization cache), optional LLM providers (**OpenAI**, **Anthropic**) and **OpenAI Whisper** for audio transcription. Deployed to AWS (multi-region ECS behind CloudFront) with Terraform. Run everything locally with **Docker Compose**, API through the gateway on port 8088, in manual mode against your own Atlas cluster and S3 bucket (`docker compose up -d --build`) or test mode on local stand-ins (`docker compose --env-file .env --env-file .env.test up -d --build`, see [Manual and test modes](docs/getting-started.md#manual-and-test-modes)); the frontends' dev servers run against it.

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
| Adding and removing a region in an environment (identity stack, then the full stack; one at a time) | [docs/regions.md](docs/regions.md) |
| First stg apply and deploy, and the checks that need a running environment | [docs/stg-first-deploy.md](docs/stg-first-deploy.md) |
| Where personal data is stored and which processors receive it (residency matrix) | [docs/data-residency.md](docs/data-residency.md) |
| Compliance status: the laws in each market, standards, certifications, evidence, and the owner's clearance checklist | [docs/compliance.md](docs/compliance.md) |
| Running tests and coverage | [docs/tests.md](docs/tests.md) |
| Every command to run the web app's and the phone app's tests | [frontend/TESTING.md](frontend/TESTING.md), [frontend-app/TESTING.md](frontend-app/TESTING.md) |
| The browser tests' plan: layout, stubbed API, conventions, pitfalls | [docs/web-ui-test-plan.md](docs/web-ui-test-plan.md) |
| The device tests' plan (Maestro) and their CI run times | [docs/mobile-ui-test-plan.md](docs/mobile-ui-test-plan.md), [docs/maestro-runs.md](docs/maestro-runs.md) |
| What the tooling and CI enforce today, and the open gaps | [CODE_QUALITY_STANDARDS.md](CODE_QUALITY_STANDARDS.md) |
| Production readiness review of the Terraform and GitHub Actions | [docs/production-readiness-review.md](docs/production-readiness-review.md) |
| Infrastructure architecture (multi-region backend, edge routing, deployment sequence) | [docs/infra-architecture-multi-region.md](docs/infra-architecture-multi-region.md) |
| Per-service AWS cost breakdown and hourly rates | [docs/aws-cost-estimate.md](docs/aws-cost-estimate.md) |
| AWS resource inventory (all Terraform-managed resources) | [docs/aws-resources.md](docs/aws-resources.md) |
| Infra operations — SSM hand-off, state paths, ECS task-definition behaviour, secret rotation, DNS names | [docs/infra-operations.md](docs/infra-operations.md) |
| Backend design: the services and their own databases — users, children and each journey circle — with events, sagas, access policies and internal calls (sign-in is Amazon Cognito's: [docs/cognito-auth-plan.md](docs/cognito-auth-plan.md)) | [docs/backend-design.md](docs/backend-design.md) |

## Working with Claude Code

`CLAUDE.md` files hold the conventions Claude follows in each part of the repo, and each is loaded
when work touches that folder:

| Area | File |
|---|---|
| The whole repo: structure, commands, ports | [CLAUDE.md](CLAUDE.md) |
| Backend, web app, phone app | [backend/CLAUDE.md](backend/CLAUDE.md), [frontend/CLAUDE.md](frontend/CLAUDE.md), [frontend-app/CLAUDE.md](frontend-app/CLAUDE.md) |
| Terraform: the shared rules, imported by each stack's own file | [modules/CLAUDE.md](modules/CLAUDE.md), `infra-live-*/CLAUDE.md` |
| GitHub Actions workflows | [.github/CLAUDE.md](.github/CLAUDE.md) |

Skills (`.claude/skills/`) are guided workflows, started with a slash command. They wrap the docs
above rather than repeat them. They edit the repo and run checks, but they don't commit, and they
leave workflows, applies and AWS, Atlas and GitHub writes to you.

Operating an environment:

| Command | What it's for |
|---|---|
| [`/new-environment`](.claude/skills/new-environment/SKILL.md) | Add an environment name, or set one up in a new AWS account |
| [`/restart-environment`](.claude/skills/restart-environment/SKILL.md) | Restart a running environment's services, or bring back one the schedule or a destroy stopped |
| [`/destroy-environment`](.claude/skills/destroy-environment/SKILL.md) | Tear an environment down for now or for good, or drop one backend region |
| [`/scale-service`](.claude/skills/scale-service/SKILL.md) | Change a service's task range, CPU or memory, within the connection budget and Fargate quota |
| [`/rotate-secret`](.claude/skills/rotate-secret/SKILL.md) | Rotate a secret or key in one environment, without handling its value |
| [`/diagnose-incident`](.claude/skills/diagnose-incident/SKILL.md) | Go from a symptom or alarm to its cause, then to the skill that fixes it |
| [`/rollback-release`](.claude/skills/rollback-release/SKILL.md) | Undo a bad frontend or backend release, prod via stg |

Development:

| Command | What it's for |
|---|---|
| [`/add-backend-service`](.claude/skills/add-backend-service/SKILL.md) | Add a FastAPI service, with every list, test and rollout step it needs |
| [`/standards-review`](.claude/skills/standards-review/SKILL.md) | Audit backend, frontend, phone app or infra code against this project's checklists (report only) |

**Using them:**
- They load only in a Claude Code session opened in this repository's folder.
- Type the command alone, or add the details after it so the skill asks less:
  `/scale-service grow in stg, up to 6 tasks`, `/standards-review frontend`,
  `/diagnose-incident 5xx errors in prod since the last deploy`.
- Claude also starts one when a request matches its description, without the command.

### Keeping the skills current

Skills point at real docs, scripts, workflows and Terraform files, so a rename elsewhere can leave
one pointing at nothing:

- **A check catches missing paths.**
  [`scripts/check-skill-paths.py`](scripts/check-skill-paths.py) fails when a repo path, a
  reference file next to a skill, or a workflow named in a skill's inline code doesn't exist. It
  runs in `./check.sh scripts` and in CI (`check.yml` → `lambda-edge-test`), with its own tests in
  [`scripts/check-skill-paths.test.sh`](scripts/check-skill-paths.test.sh). Run it alone with
  `python3 scripts/check-skill-paths.py`.
- **A rename updates the skills in the same change.** Find them with
  `grep -rn '<old name>' .claude/skills/`.
- **Write paths in full from the repo root** (`frontend/src/components/…`, not `shared/…`).
  Placeholders (`<env>`), patterns (`*`) and relative paths like `app/main.py` aren't checked.
- **A line, range or anchor after a path is fine** (`:12`, `:12-20`, `#a-heading`); the path
  before it must exist.
- **Names must match exactly, case included.** A Mac's disk ignores case, so the check compares
  names itself and fails locally where Linux CI would. It reads the disk, not git, so a path to
  an untracked or gitignored file passes locally and fails in CI.
- **Doc section titles aren't checked.** A skill that quotes one ("Adding a backend service")
  needs updating by hand when the heading changes.

To add a skill, create `.claude/skills/<name>/SKILL.md` with `name` and `description`
front matter. Add its row to the table above, in the root `CLAUDE.md` ("Skills") and in
`CODE_QUALITY_STANDARDS.md` §12, then run `./check.sh scripts`.

## Product notes

- **LLM providers**: do not commit keys. Set at least one of `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`. Auto-selection priority: OpenAI → Anthropic. Only these two: every prompt carries a child's details, and Gemini's API terms forbid services likely to be used by under-18s, while OpenAI's and Anthropic's allow them on conditions (`docs/compliance.md` C-04). Model defaults: `gpt-5.4-mini`, `claude-sonnet-4-6` (override via `OPENAI_MODEL`, `ANTHROPIC_MODEL`). Only the discover, grow, transform and release workers generate; without any key each generation job fails at once with a clear error. Speech-to-text (shared's `POST /api/v1/speech/transcriptions`) requires `OPENAI_API_KEY` (OpenAI Whisper) and answers `503` without it.
- **Rate limiting**: sign-in's limits are Amazon Cognito's (and WAF's in stg and prod); each API route has its own per-user or per-address limit (`docs/api.md`). LLM calls are also rate-limited per user across every circle (sliding window, default 200 calls/hour, `LLM_HOURLY_LIMIT`) in Valkey (`REDIS_URL`); while Valkey is unreachable the limits are counted per task, which doesn't hold across several containers.
- **Sign-in and sessions**: Amazon Cognito, one user pool per location, invitation only (`docs/cognito-auth-plan.md`). Access tokens last 5 minutes; refresh tokens 30 days, rotated on each use. The web and mobile apps move to Cognito's sign-in in phases 2c and 2d of that plan (shipped with 2a); until then their `AuthContext` still calls the deleted `auth` service's routes.
