# GitHub Actions — workflow conventions

Rules for `.github/workflows/`, `actionlint.yaml`, `zizmor.yml` and `dependabot.yml`. actionlint and
zizmor catch some of these (`./check.sh scripts` and `./check.sh security`). The rest are review-only.
The full reasoning is in `docs/ci-cd.md` ("Rules every workflow follows"); the workflow table and
the variables and secrets each environment needs are there too.

## Every workflow

- **Pin every `uses:` to a full commit SHA, with the version as a comment**
  (`@<40-hex> # v7.0.1`). Local calls (`./.github/workflows/…`) are exempt. This prints nothing
  when it holds:
  `grep -nE 'uses: [^.][^@ ]*@' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40}([[:space:]]|$)'`
- **A binary a workflow downloads is checked against a pinned SHA-256** before it runs. Bump the
  version and the digest together.
- **No `${{ }}` inside a `run:` script.** Map the value in the step's `env:` and use it quoted
  (`"$ENVIRONMENT"`). Expressions are fine in `run-name:`, `with:`, `if:` and `env:`.
- **Secrets only on the steps that use them.** Never in a job- or workflow-level `env:`, never
  written to `$GITHUB_ENV`. `hashicorp/setup-terraform` keeps `terraform_wrapper: false`.
- **`id-token: write` only on jobs that use AWS.** The workflow-level `permissions:` never grants
  it. A job's own `permissions:` replaces the workflow's, so list `contents: read` there too.
- **Every `actions/checkout` sets `persist-credentials: false`.** No job pushes with git.
- **Every job has a `timeout-minutes`.** Terraform and deploy workflows keep their concurrency
  group (per environment, plus region for the backend) with `cancel-in-progress: false`.
  Deploy, promote and restart share one lock per environment.

## Reusable and stack workflows

- **A `workflow_call` input is free text, so the workflow checks it first.** It starts with a
  `validate` job that has no `environment:` (so it gets no secrets), and that job calls
  `scripts/workflow-inputs.sh`. Add a new check there, with a case in
  `scripts/workflow-inputs.test.sh`.
- **`secrets: inherit` only in `terraform-live-all.yml`, `terraform-drift.yml` and
  `terraform-drift-env.yml`**, on their calls to this repository's own stack workflows. Without
  it the called jobs got empty secrets. `zizmor.yml` allows exactly those three files. A new
  caller is a change to `zizmor.yml` with its reason, not a new ignore elsewhere.
- **prod runs only what stg ran first.** `deploy-live-*` refuse prod, `terraform-live-all` skips
  its deploy for prod, and a prod `apply` checks for a successful stg apply of the same commit
  (`check_stg_first`). A prod `destroy` needs `confirm: destroy prod`
  (`check_destroy_confirmation`), and a caller that passes `action` on to a stack workflow passes
  `confirm` too. Don't add a path around these.
- **Apply order is backend (every region), then edge, then frontend; destroy is the reverse.**
  `terraform-live-all.yml` encodes both, and the single-stack destroys refuse the wrong order.
- **No AWS credentials while package code runs.** In the frontend deploy and promote, `npm ci
  --ignore-scripts` and the build come before `configure-aws-credentials`.
- **Every deploy, promote, restart or rollback ends with the smoke test** (`scripts/smoke.sh`).

## Adding or changing things

- **A new environment name** goes into every workflow's `environment` choice list and the other
  lists in `docs/environments.md` §3. `scripts/workflow-inputs.sh` refuses it until then.
- **A new region** must be in `shared/routing.json`'s `regions`, or the validate jobs refuse it.
- **A new check in `check.yml`** also goes into `check.sh` (same group), so it runs locally too.
  Document it in `docs/check-yml.md` and `docs/check-sh.md`.
- **Renaming or removing a workflow, or a script it calls,** breaks the Claude skills that name
  it (`.claude/skills/`, the runbooks for deploys, restarts, rollbacks and destroys).
  `scripts/check-skill-paths.py` fails on each one (a step in check.yml's Lambda@Edge Unit Tests,
  and `./check.sh scripts`). Fix the skills in the same change.
- **A new variable or secret** is documented in `docs/ci-cd.md` ("Required GitHub environment
  variables and secrets"). Every secret is an environment secret, never a repository secret
  (the `secrets: inherit` exception depends on it).

## Before you finish

Run `./check.sh scripts security` (actionlint, the script tests, the skill path check, zizmor,
gitleaks). Neither runs a workflow, so name in the PR what you could only check by running it.
