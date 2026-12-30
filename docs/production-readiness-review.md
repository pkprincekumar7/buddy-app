# Production Readiness Review — Terraform & GitHub Actions

> The production-readiness status of the current code (nine backend services, `backend/common`, per-service workers): for each finding, what is in place, what is open and what is deferred.

> **Status:** of the 86 tracked findings, 57 are done, 18 partly done, 8 open and 3 moot; DR-01, CI-02, CI-05, SEC-04, SEC-08, SEC-09, MOB-01 and TF-02 are open but deferred, and CI-01 is partly done with its branch rule deferred. Status key: ✅ Done · 🟡 Partial · ⬜ Open · ⚪ Moot (no equivalent problem in the current code) · ⏸ Deferred (open, set aside for later by the owner).
> **Scope:** `infra-live-backend/`, `infra-live-edge/`, `infra-live-frontend/`, `infra-live-scheduler/`, `.github/workflows/`. Backend/frontend/mobile code is covered where infra behaviour depends on it.
> **Purpose:** A work list to hand to Claude Code. Each open finding has an ID, location, what's left, the fix and acceptance criteria, so it can be implemented one item (or one phase) at a time.

---

## How to use this document with Claude Code

Pick one open finding (or one phase from [Remaining work by phase](#remaining-work-by-phase)) per session. Example prompts:

```
Read docs/production-readiness-review.md and implement what's left of finding OBS-01.
Follow the "Fix" and make sure every "Acceptance criteria" item is met.
Run terraform fmt -recursive and terraform validate for the touched stack.
```

```
Read docs/production-readiness-review.md and implement the remaining work in Phase 4.
Plan first, show me the plan, then implement.
```

Rules for whoever implements these:

- Locate code by searching for the names and files a finding gives; line numbers are a guide only.
- Read the **"⚠️ Pitfalls"** notes before implementing. Several obvious-looking fixes break things (Lambda@Edge limits, CloudFront origin-group rules, PyJWT `aud` handling, EventBridge→Lambda retry semantics).
- Keep the existing code style: heavy explanatory comments, `#checkov:skip=` with a justification, `default_tags` for tagging.
- After any Terraform change: `terraform fmt -recursive`, `terraform validate`, `tflint` for that stack.
- After any Lambda@Edge change: run `infra-live-edge/functions/jwt-validator-lambda.test.js` and add tests for the new behaviour.
- After any backend change: `pytest` with the 99% coverage gate (`check.sh`). `check.sh` points `MONGODB_TEST_URI` and `REDIS_URL` at the ports the compose `mongo` and `valkey` publish when they aren't set, so `docker compose up -d mongo valkey` is enough for the live tests.
- Update the matching doc in `docs/` (`ci-cd.md`, `infra-operations.md`, `cognito-auth-plan.md`, `infra-architecture-multi-region.md`, `environments.md`) when behaviour changes (see DOC-01).
- A fix can rename or move a file or workflow, or change a procedure, that a skill in `.claude/skills/` (the runbooks and `/standards-review`) names or describes. Run `./check.sh scripts`: `scripts/check-skill-paths.py` fails on a renamed or removed path or workflow. It doesn't check section titles or what a skill says, so also search the skills for what you changed and fix them in the same change ([Keeping the skills current](../README.md#keeping-the-skills-current)).
- Mark a finding `✅ Done` in the tracker table when complete.

---

## Overall verdict

**Close to ready for a first production launch in one region; not yet for multi-region production.**

57 findings are done and 18 partly done. What's left is mostly checks that need a running environment, a few owner steps, and items the owner deferred.

In place, among others:
- **Images:** scanned, signed with cosign (keyless) and SBOM-attested in the deploy; every rollout checks the signature and runs the image by digest; prod gets only images promoted from stg, copied by digest (CI-03, CI-04, CI-09).
- **Database:** stg and prod each have one Atlas M10 in ap-south-1, reached through PrivateLink made by Terraform, and both are served from ap-south-1 only; peak connections are budgeted to 70% of M10 (DB-01, DEC-01, DEC-02, TF-03).
- **Secrets:** no private key in Terraform state (SEC-01, the service-token keys); per-key secret fills (SEC-05).
- **Backend:** cookie sessions with refresh rotation (AUTH-02, AUTH-05), LLM spend metrics, alarms and a kill switch (JOB-02, JOB-03), presigned upload size limits (APP-07), moving-window rate limits with IPv6 /64 buckets (APP-01, APP-11).
- **Hardening:** VPC flow logs in prod, a customer-managed KMS key for every alert topic (`modules/alerts-topic`), the CloudWatch metrics interface endpoint in stg and prod, and ECR enhanced scanning in prod (L10, L11, L17, L19).

What stands in the way:
- **Checks in a deployed stg** ([stg-first-deploy.md](stg-first-deploy.md)): edge 404s and secret rotation (EDGE-02, EDGE-03), the viewer-IP header (APP-01), index builds and an Atlas failover and restore (DB-01, DB-03, DB-05), PrivateLink in use (DEC-02), a failed deploy reported as failed (CI-11), the scheduler (SCH-01), and the load tests (TF-03, TF-04).
- **Owner steps outside the repo:** provisioning the Atlas clusters and their backups, AI-provider data agreements, the privacy policy and transfer basis (PRIV-03), and the IAM restriction on the deployed-SHA parameter (CI-10).
- **Monitoring checks in a deployed stg:** the API canary, the alarm email and push, and the log-retention sweeper (OBS-01).

Deferred by the owner, worth revisiting before prod: prod destroy protection (DR-01), prod applies only from `main` (CI-01), per-environment OIDC trust and a narrower deploy role (SEC-04), release-signed mobile builds (MOB-01), plus CI-02, CI-05, SEC-08, SEC-09, TF-02 and parts of WAF-01 and CI-13.

It suits **dev and stg** today, and **prod in ap-south-1** once the stg checks pass and the deferred prod-safety items are settled. Multi-region prod waits for per-location storage (DB-01 Stage 2): one Atlas cluster per region (option B, decided 2026-12-30), whose code phase 5 of the Cognito plan built; the clusters and the move are the owner's runbook (`GLOBAL_ROUTING_MONGO_ATLAS.md`).

**Planned: Amazon Cognito** ([cognito-auth-plan.md](cognito-auth-plan.md), decided 2026-12-20 to 2026-12-27, not built yet). It replaces the `auth` service, its signing keys and sessions with one Cognito user pool per location. Once built, it replaces or makes moot EDGE-01, APP-02, AUTH-01 to AUTH-04 and AUTH-06, rewrites EDGE-04's edge check, moves AUTH-05's cookies and Origin check to the edge, and changes AUTH-07's checks; each of those findings carries a 🔁 note. Their statuses describe the code as it is today and stay as they are until the plan is built.

### Current architecture

```
              ┌──────── CloudFront + WAF + Lambda@Edge (JWT check, origin pick) ────────┐
 Users ──────►│  /*  → S3 (SPA, spa-rewrite function)     /app-assets/* → S3              │
              │  /api/* → the regional ALB picked from the JWT/location (stg, prod: ap-south-1) │
              └───────┬───────────────────────────────────────────────────┬─────────────┘
  login/google/health/hint-less refresh → bootstrap_region                 per-location region
                      ▼                                                    ▼
   ALB (path rules) ─► 9 HTTP services on ECS                              ALB … (×N regions)
                       auth, users, children, onboarding, discover,
                       grow, transform, release, shared
                       (common.serve: public app :8000, internal app :8001)
                     ─► 8 workers (<service>-worker): SQS events, outbox relay,
                       generation jobs (discover, grow, transform, release)
                     ─► OpenTelemetry collector
     Valkey (IAM auth, a user per service): login throttles, rate and LLM limits, authz:{sub} cache
     SNS/SQS: events between services        S3 uploads: presigned POST (5 MB cap) and GET (no CloudFront origin)
     MongoDB Atlas, ap-south-1, one database per service (stg, prod: through PrivateLink)
       dev/sbx: M0 · stg: M10 · prod: M10 (auto-scaling to M30) → future: one M10 per region (DB-01 option B, decided 2026-12-30)
```

### What's done well (keep these)

- Private subnets for ECS, and VPC endpoints (an S3 gateway endpoint everywhere, interface endpoints in stg/prod). Prod has one NAT gateway per AZ, and the `min()` NAT indexing (`modules/network/main.tf`) is correct for counts 1–3.
- The ALB accepts only the CloudFront prefix list **and** requires the `X-Origin-Verify` header; the default listener action is 403. The ElastiCache security group admits only the service tasks' security groups (`modules/redis/main.tf`).
- Valkey has at-rest and in-transit encryption (`transit_encryption_mode = "required"`), IAM-authenticated RBAC users (one per service), and a replica across AZs with automatic failover in prod.
- Each container runs as a non-root user (`appuser`, `USER 1000:1000` in `backend/Dockerfile`), and task secrets come from Secrets Manager rather than plain env vars.
- ECR (one repository per service) has `IMMUTABLE` tags, scan-on-push (continuous enhanced scanning in prod, L19) and a lifecycle policy.
- ECS has a deployment circuit breaker with automatic rollback. Each generating service's worker autoscales on its queue depth (`PendingJobCount`), and scale-in is owned by a single policy so the two policies don't fight.
- JWTs carry `type`, `exp`, `iat`, `iss`, `aud` and `kid`. Every service requires them (`backend/common/authz.py`), picks the key by `kid`, and rejects anything but an access token. Upload keys end in `uuid4()`, so they can't be guessed.
- Lambda@Edge routing rewrites the Host header, and `shared/routing.json` is the single source of truth for edge, CloudFront and WAF. Routing fails closed with no silent default region.
- OAC is scoped to the distribution ARN. Viewer TLS is `TLSv1.2_2021`, and security headers and CSP are strong.
- State uses S3 native locking (`use_lockfile = true`), with committed provider lock files read with `-lockfile=readonly`. Variables have strict validation, including the scheduler accepting only dev, sbx and stg (`infra-live-scheduler/terraform/variables.tf`), so prod is never scheduled.
- The scheduler always dispatches against the default branch (`DISPATCH_REF`, `infra-live-scheduler/terraform/lambda.tf`).
- Sensitive variables are marked `sensitive = true` (`origin_verify_secret`; the scheduler's token is no Terraform variable at all, SEC-01), and only the **text** plan is uploaded as an artifact, never the binary.
- GitHub to AWS uses OIDC, with no long-lived keys. Promotion moves the **same image** forward, by digest, with its signature, and every rollout checks that signature (CI-03).
- CI scanning is broad:
  - checkov, gitleaks (checksum-verified), semgrep, bandit and CodeQL;
  - trivy, Dockle and an SBOM for every service image;
  - Spectral on each service's spec, and Nuclei against the compose stack (CI only).
- Every `continue-on-error` scanner is counted by its job's final "fail if any check failed" step. Every service has its own 99% coverage gate, with its live Mongo and Valkey tests required.

---

## Finding tracker

| ID | Severity | Area | Title | Status |
|----|----------|------|-------|--------|
| EDGE-01 | 🔴 Critical (⏸ deferred to DB-01 Stage 2) | Edge | Login/google/health depend on a single region | 🟡 Stage 1 done (per-run `bootstrap_region` input, default `auto`); Stage 2 waits for DB-01 Stage 2, and isn't needed once the Cognito plan is built |
| EDGE-02 | 🔴 Critical | Edge | Origin-verify secret | 🟡 Code done; rotation runbook not yet exercised (rotate once after deploy) |
| EDGE-03 | 🔴 Critical | Edge | SPA fallback and API 404s | 🟡 Code done; acceptance checks need a deployed env |
| EDGE-04 | 🟡 Medium | Edge | Edge JWT validation | ✅ Done, incl. `iss`/`aud`; JWKS not planned (owner's decision) |
| EDGE-05 | 🟠 High | Edge | Upload (child photo) access | ✅ Done (S3 presigned GET URLs, not CloudFront signed URLs — see the finding) |
| SEC-01 | 🟠 High | Security | Secrets in Terraform state | 🟡 Valkey uses IAM auth; service-token private keys made outside Terraform (SSM, never in state); the scheduler PAT written outside Terraform (`scripts/scheduler-pat.sh`, never in state; rotate it once after the first apply); open: state bucket hardening (CMK, IAM on state keys) and the origin-verify secret in state (ALB rule, CloudFront header) |
| SEC-02 | 🟠 High | Security | WAF logging | ✅ Done in code — `Authorization`/`Cookie` redacted, BLOCK/COUNT only, WAF logs expire after 90 days (`waf_log_retention_days`); seeing `REDACTED` needs a prod apply |
| SEC-03 | 🟠 High | Security | Scheduler token and dispatch | ✅ Done — fine-grained token (this repo, Actions read and write); the dispatch is built in the Lambda from the stack (the invoke picks only `apply`/`destroy`), and there is no prod scheduler; the role trust is scoped to this account's schedule group |
| SEC-04 | 🔴 Critical | Security | OIDC trust documented as `repo:…:*` with AdministratorAccess | ⬜ Open · ⏸ Deferred |
| SEC-05 | 🟡 Medium | Security | Secrets init step | ✅ Done — reads fail closed, only `REPLACE_ME` keys are filled; the Redis parts are moot (IAM auth) |
| SEC-06 | 🟡 Medium | Security | Secret scope in workflows | ✅ Done — secrets on the Terraform plan/apply steps only, `terraform_wrapper: false` |
| SEC-07 | 🟡 Medium | Security | Expressions in `run:` steps | ✅ Done — no expression in any `run:`; reusable workflows validate inputs in a first job |
| SEC-08 | 🟠 High | Security | GuardDuty Runtime Monitoring doesn't cover Fargate | ⬜ Open · ⏸ Deferred |
| SEC-09 | 🟡 Medium | Security | CloudTrail design: per-region trails, gaps, no `SourceArn` | ⬜ Open · ⏸ Deferred |
| APP-01 | 🟠 High | App | Client IP for rate limits | 🟡 Code done (`CloudFront-Viewer-Address`; IPv6 counted per /64); forwarding unverified in a deployed env |
| APP-02 | 🟠 High | App | JWT key rotation (`kid`) | ✅ Done (per-environment `iss`/`aud` cover the per-env key check) |
| APP-03 | 🟡 Medium | App | LLM call timeouts | ✅ Done — LLM calls run in worker jobs (no 504 path), SDK retries off, one time budget per call across fallbacks, Gemini on async `google-genai` |
| APP-04 | 🟡 Medium | App | LLM limiter's Valkey connection | ✅ Done — Valkey retried after 30 s; `ValkeyDegraded` metric and alarm |
| APP-05 | 🟡 Medium | App | Async Valkey calls | ✅ Done (rate limits and the login throttle count through `limits.aio`) |
| APP-06 | 🟡 Medium | App | Worker graceful shutdown | ✅ Done (workers finish the job in hand on SIGTERM, get `llm_timeout_seconds` + 30 s to stop, and have a heartbeat health check) |
| APP-07 | 🟡 Medium | App | Upload size cap and orphan cleanup | ✅ Done — presigned POST whose policy caps the size at 5 MB, plus the after-upload check, orphan sweep and deletes |
| APP-08 | 🟡 Medium | App | Child and plan photo sources | ✅ Done — photos are the child's own upload keys (EDGE-05); CSP `img-src` limited to self, data:, blob: and the uploads buckets |
| APP-09 | 🟠 High | App | Request-body size limit | ✅ Done (1 MiB body cap in every service) |
| APP-10 | 🟠 High | App | Child document size bounds | ✅ Done (strict child model, bounded fields, 64 KB caps) |
| APP-11 | 🟢 Low | App | Backend hygiene | ✅ Done — a–d, f, g done (moving-window limits, APK `latest.json` pointer); e moot |
| DB-01 | 🔴 Critical | Database | Atlas tier: M10 in ap-south-1, one cluster per region later (option B, decided 2026-12-30) | 🟡 Decided: prod (and stg) on M10, auto-scaling to M30; prod's connection budget 1050 (70%) with max counts to fit; provisioning, backups/PITR and a test restore pending; dev/sbx on M0 by design. Stage 2 (option B): code built in phase 5 of the Cognito plan; the clusters and the move are the owner's (`GLOBAL_ROUTING_MONGO_ATLAS.md`) |
| DEC-01 | 🟠 Decision | Architecture | Multi-region compute with a single-region DB | ✅ Done — Option A: stg and prod served from ap-south-1 (`served_from` in routing.json, enforced by the edge, the workers and Terraform); dev/sbx multi-region |
| DEC-02 | 🟠 Decision | Network | Private connectivity from backends to the ap-south-1 DB | ✅ Done in code — PrivateLink in ap-south-1 for stg and prod, both halves in Terraform (Atlas provider); dev/sbx (M0) public with the NAT-IP allowlist |
| DB-02 | 🟠 High | Database | Job polling, claim index and Mongo client settings | ✅ Done (claim reads an index in order, jittered idle poll, 30 s socket timeout; connection budget with DB-01) |
| DB-03 | 🟡 Medium | Database | Index builds per release | 🟡 Code done (indexes built in the background once per release, others verify, `index-problems` alarm); acceptance needs a deployed env |
| DB-04 | 🟡 Medium | Database | Indexes for per-user deletes | ✅ Done |
| DB-05 | 🟡 Medium | Database | Atlas failover behaviour | 🟡 Code done (startup retries through an election, about 60 s; failover runbook); the stg Test Failover needs a deployed env |
| JOB-01 | 🟠 High | Jobs | Job lease and fencing | ✅ Done (10-min lease, `claim_id` fence) |
| JOB-02 | 🟠 High | Jobs | Job retries and failed jobs | ✅ Done (attempts counted at claim, SDK retries off, failed-jobs alarm per circle) |
| JOB-03 | 🟠 High | Jobs | LLM cost controls on the job path | ✅ Done (hourly limit, output caps, LLM token metrics with an hourly alarm, SSM kill switch) |
| JOB-04 | 🟡 Medium | Jobs | LLM provider fallback | ✅ Done — next provider on a failure, per-provider breaker, Gemini on the async `google-genai` SDK |
| JOB-05 | 🟡 Medium | Jobs | Job status polling and rate limits | ✅ Done (status routes 300/min; clients back off to 5 s and retry a 429) |
| JOB-06 | 🟡 Medium | Jobs | Idempotent enqueue | ✅ Done (transactional target lock) |
| JOB-07 | 🟢 Low | Jobs | Worker test coverage | ✅ Done (workers inside each service's 99% gate) |
| JOB-08 | 🟢 Low | Jobs | Region-scoped workers | ⚪ Moot — DEC-01 is A: stg's and prod's one region handles every location; only dev/sbx are region-scoped |
| AUTH-01 | 🟠 High | Auth | Google token verification | ✅ Done (certs cached per Google's max-age, 5 s timeout, own thread pool) |
| AUTH-02 | 🟠 High | Auth | Refresh token consume and reuse detection | ✅ Done — atomic claim, one refreshable branch per family, reuse revokes the family and alarms |
| AUTH-03 | 🟡 Medium | Auth | Account unlock and admin audit | ✅ Done |
| AUTH-04 | 🟡 Medium | Auth | Brute-force limits and bcrypt | ✅ Done (per-account backoff across IPs, bcrypt on its own pool, 72-byte cut made explicit) |
| AUTH-05 | 🟡 Medium | Auth | Refresh token delivery, cookie scope and Origin check | ✅ Done — tokens in the body for the mobile app only, host-only cookies, cross-site cookie writes refused |
| AUTH-06 | 🟡 Medium | Auth | Session expiry | ⚪ Moot (sessions expire by TTL index; there is no cleanup task) |
| AUTH-07 | 🟡 Medium | Auth | Fail-fast config validation for stg/prod | ✅ Done (unsafe stg/prod settings stop every runtime at startup, exit 1) |
| PRIV-01 | 🟠 High | Privacy | Passwords and child PII in logs | ✅ Done (not logged; 422s carry no submitted values, `backend/common/validation.py`) |
| PRIV-02 | 🟠 High | Privacy | Account deletion and 30-day purge | ✅ Done (deletion across services, tombstones, 30-day purge) |
| PRIV-03 | 🟡 Medium | Privacy | Children's voice/PII sent to LLM providers out of region | 🟡 Residency matrix in `docs/data-residency.md`, routing docs match, prompts server-built without contact details; provider agreements, transfer basis and privacy policy are the owner's (`docs/compliance.md`, section 3) |
| PRIV-04 | 🟢 Low | Privacy | Soft-deleted child's data | ✅ Done |
| SEC-10 | 🟠 High | Security | APK and asset write access | ✅ Done (only `shared` reads the APK prefix; no role can write assets) |
| OBS-04 | 🟡 Medium | Observability | App logging, request IDs and structured logs | ✅ Done — one access line per request (hashed user), request id carried into jobs and events |
| MOB-01 | 🟠 High | Mobile | Prod mobile builds debug-signed and publicly downloadable | ⬜ Open · ⏸ Deferred |
| DR-01 | 🔴 Critical | Safety | Prod destroy protection | ⬜ Open · ⏸ Deferred; a prod `destroy` already needs `confirm = destroy prod` (`check_destroy_confirmation`), the rest is open |
| DR-02 | 🟡 Medium | Safety | Account-wide services and NAT EIPs | ⚪ Moot — one AWS account per environment, so account services belong to one environment; the Atlas allowlist is updated by hand after each apply (owner's choice) |
| OBS-01 | 🟠 High | Observability | Alerting and edge/Valkey monitoring | 🟡 Code done: ALB 5xx rate and p95, Valkey (incl. `ReplicationLag` in prod) and CloudFront 5xx alarms, healthy hosts relative to the minimum, a per-region API canary (stg, prod), CloudFront logs (prod), a log-retention sweeper, a Mongo/Valkey dependency signal and optional push to the Console Mobile App; the acceptance checks need a deployed env |
| OBS-02 | 🟡 Medium | Observability | Pending-job alarms | ✅ Done (pending count is due jobs only; `OldestPendingJobAgeSeconds` with an alarm) |
| OBS-03 | 🟡 Medium | Observability | Dead-worker alarms | ✅ Done (no-running-task alarm for every runtime, worker health checks) |
| NET-01 | 🟠 High if DEC-01 = B / 🟡 Medium if A | Network | VPC CIDRs across regions | ✅ Done (an Atlas CIDR is only needed if cross-region VPC peering is ever chosen; stg/prod use PrivateLink) |
| TF-01 | 🟠 High | Terraform | Modules and adding a region | ✅ Done — modules, lock files, per-region variables, edge providers; region inputs are free text checked against `shared/routing.json`, which Terraform's validations read too (no `edge-origin` module: nothing left for it) |
| TF-02 | 🟡 Medium | Terraform | Task definition `:latest` bootstrap and config drift | ⬜ Open · ⏸ Deferred |
| TF-03 | 🟠 High | Terraform | Prod sizing and scaling | 🟡 Code done: deploy surge 150%, Spot workers, keep-alive and graceful shutdown, Atlas connection budget (prod max counts fit M10; stg on M10 too); the load test open |
| TF-04 | 🟡 Medium | Terraform | Valkey sizing and eviction policy | 🟡 Valkey 8.0, right-sized nodes and an explicit `maxmemory-policy = noeviction` (`modules/redis`, with a module test) done; the working-set load test open |
| TF-05 | 🟡 Medium | Terraform | Bucket policies (TLS-only) and manual buckets | ✅ Done — HTTPS-only deny on all five bucket policies; the buckets stay manual by the owner's choice, since they must outlive a destroy |
| TF-06 | 🟡 Medium | Terraform | Cross-stack SSM dependencies | ✅ Done (downstream workflows pre-check SSM and fail clearly) |
| WAF-01 | 🟠 High | WAF | CRS body limit and rate limits | 🟡 Fix 1 done (body rule), rate rule scoped to `/api/` and raised; the rest ⏸ deferred (auth-route rule, version pins, count-mode switch) |
| SCH-01 | 🟡 Medium | Scheduler | Scheduler Lambda retries, timeout and alarm | 🟡 Code done (timeout, no async retries, log group, failure alarm and destination, duplicate check); acceptance needs an applied env; fix 5 done with SEC-03 |
| CI-01 | 🔴 Critical | Pipelines | Prod deploy/apply sources | 🟡 prod gets only what stg had: code by promotion (CI-03), infrastructure only a commit stg applied first; the `main`-only branch rule ⏸ deferred |
| CI-02 | 🔴 Critical | Pipelines | Plan and apply in one job; scheduler applies with no plan | ⬜ Open · ⏸ Deferred |
| CI-03 | 🟠 High | Pipelines | Image provenance and promotion | ✅ Done — no direct prod deploy; scanned, signed (cosign keyless) and SBOM-attested images; verified before every rollout and run by digest; promote copies image and signature by digest |
| CI-04 | 🟠 High | Pipelines | Action, binary and image pinning | ✅ Done — actions SHA-pinned, downloaded binaries and the Gradle wrapper hash-pinned, every image (base, local, CI, the collector) pinned by digest, Dependabot for all but the CI copies |
| CI-05 | 🟠 High | Pipelines | All regions deployed at once; no canary/bake | ⬜ Open · ⏸ Deferred |
| CI-06 | 🟡 Medium | Pipelines | ECS deploy scripts | ✅ Done (one tested `scripts/ecs-services.sh`, with the CI-11 fix) |
| CI-07 | 🟠 High | Pipelines | Frontend deploy and rollback | ✅ Done — old chunks kept, unhashed-only invalidation, the last 10 releases kept, `rollback-live-frontend` with no rebuild |
| CI-08 | 🟢 Low | Pipelines | CodeQL and SARIF uploads | ✅ Done — SARIF from semgrep, checkov and trivy uploaded; checkov scans every root; no required-checks ruleset, by the owner's choice (one maintainer) |
| CI-09 | 🟡 Medium | Pipelines | Image promotion between registries | ✅ Done — `crane copy` by digest, registry to registry; target digest checked; no tarballs; signatures and SBOM attestations copied with the image (`copy_signatures`) |
| CI-10 | 🟠 High | Pipelines | `promote-live-frontend` and the SSM SHA | 🟡 SHA format and default-branch ancestry checked, passed via `env:`; `ssm:PutParameter` restriction (IAM, outside the repo) open |
| CI-11 | 🟠 High | Pipelines | Deploy result reporting | 🟡 Code done (waits on the new deployment's ID); acceptance check needs a deployed env |
| CI-12 | 🟡 Medium | Pipelines | Deploy concurrency | ✅ Done — lock per environment; a part-way failure is a `Mixed images` warning and run-summary table with the re-run (no automatic rollback) |
| CI-13 | 🟡 Medium | Pipelines | `npm ci` and prod AWS credentials | 🟡 Build (`npm ci --ignore-scripts`) before credentials; the two-job split (drops `id-token` from the build) ⏸ deferred |
| CI-14 | 🟡 Medium | Pipelines | Promote source deployment | ✅ Done — only a single COMPLETED deployment is promoted; source regions must match |
| CI-15 | 🟡 Medium | Pipelines | Terraform CI checks | ✅ Done — `terraform validate` on every stack and module; tflint with the AWS ruleset |
| CI-16 | 🟢 Low | Pipelines | Job timeouts and queued runs | ✅ Done — every job in every workflow has a timeout; recovery runbook |
| CI-17 | 🟢 Low | Pipelines | CI hygiene (retire DB cache, skipped plans, DAST health, perms) | ✅ Done — a–e done (weekly retire.js refresh, CodeQL v4 + weekly run, partial-plan warning, review comment), f moot; g not needed (one admin, no approvers) |
| DOC-01 | 🟢 Low | Docs | Documentation accuracy | ✅ Done — every listed item fixed or checked; the `AdministratorAccess` wording stays with SEC-04 (deferred) |
| LOW-\* | 🟢 Low | Various | Small fixes (see [Low-severity items](#low-severity-items)) | 🟡 L1, L2 (Repo, DataClassification), L3, L4, L5, L6, L7, L8, L9, L10, L11, L14, L15, L17, L18, L19, L20, L21 done; L16 moot; L13 no action; L12 on hold for stg |

---

## Edge (CloudFront, Lambda@Edge)

### EDGE-01 — Bootstrap region for login, Google sign-in and health 🔴 (⏸ deferred to DB-01 Stage 2)

🟡 **Partial.** Stage 1 is in place; Stage 2 waits for per-location storage (DB-01 Stage 2).

> 🔁 **Cognito plan (the edge part built in phase 2b; the web app moves in 2c, the mobile app in 2d):** this finding goes away, and the bullets below describe the edge before 2b. Sign-in moves to each location's Cognito managed login, in that location's own region, so there's no login, Google or register path at the edge, no bootstrap region for them and no `X-Client-Location` hint. Only health keeps a fixed origin. Every other `/api/*` request carries a Cognito token and is routed by its `iss` ([cognito-auth-plan.md](cognito-auth-plan.md), 5.2). Stage 2 isn't needed once the plan is built.

**In place (Stage 1):**
- Login, Google sign-in, health and hint-less refresh/logout requests go to the ALB of one bootstrap region: `local.bootstrap_region` in `infra-live-edge/terraform/cloudfront.tf`, set from `var.bootstrap_region` (`infra-live-edge/terraform/variables.tf`).
- `bootstrap_region` is an input of `terraform-live-edge.yml` and `terraform-live-all.yml`. `auto` (the default) uses the first region in `backend_regions`; a named region must be in `backend_regions`, or the plan fails. The choice is per run: a run that doesn't pass it (such as the daily scheduler) uses `auto`.
- Any deployed region can serve login, because the Atlas cluster is reachable from every backend region (at the cost of cross-region DB latency).
- `register` uses the `X-Client-Location` hint, so it is spread by location. Authenticated traffic is routed by the token's location and fails closed per region (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`).
- There is no failover: if the bootstrap region is down, nobody can log in. While the only database is in ap-south-1, an ap-south-1 outage is a total outage whatever the edge does, so failing login over to another region adds little availability and adds cross-region DB latency to every login (see DEC-01).

**Left (Stage 2), with the Global Cluster:**
- **C (preferred) — viewer-country routing in Lambda@Edge.** Inject a country → location/region map (generated from `shared/routing.json` by `scripts/sync-routing.mjs`) and pick the bootstrap region from `CloudFront-Viewer-Country`, with an ordered fallback list. First confirm that the `/api/*` origin request policy (AllViewerExceptHostHeader) forwards `CloudFront-Viewer-Country`.
- **B — Route 53 latency + health-checked record** (e.g. `api-bootstrap-<env>.<domain>`) across all regional ALBs, used as the bootstrap origin. It needs every regional ACM cert to cover that name, the Lambda to set `Host` to it, and careful handling of non-idempotent `register` during failover.
- Either way, take an explicit ordered list (`bootstrap_regions = [...]`) instead of one region.
- **Hard prerequisite: DB-01 Stage 2.**
  - stg and prod each use one M10 Atlas cluster in ap-south-1, and dev/sbx one M0 there: every database is single-region.
  - Even on the Global Cluster, `email_index` is unsharded on the **primary shard** (one zone), so login and register depend on that zone and the config servers.
  - Decide the primary shard's zone, and whether zones get electable nodes in a second region (multi-region zones). Otherwise accept that losing a zone's region loses those users.
- Per-IP login limits live in each region's Valkey, so once bootstrap traffic is spread across N regions the effective limit is N× (see APP-01 and AUTH-04).

⚠️ **Pitfalls:**
- **CloudFront origin groups don't work here.** Origin failover only happens for GET/HEAD/OPTIONS, `/api/*` allows all 7 methods (`cloudfront.tf`), and every bootstrap path except `/api/health` is a POST.
- Lambda@Edge overrides `request.origin`, which bypasses group failover.

**Acceptance criteria:**
- **Stage 1 (met):** `cloudfront.tf` takes the bootstrap region from `var.bootstrap_region` (default `auto` = `backend_regions[0]`); with a named region, changing the `backend_regions` selection doesn't move it, and a named region outside `backend_regions` fails the plan.
- **Stage 2:** with the bootstrap region's API scaled to 0 (in stg), login/google/register still succeed via another region.
- **Stage 2:** the bootstrap region selection is documented in `docs/infra-architecture-multi-region.md`.

---

### EDGE-02 — Origin-verify secret 🔴

🟡 **Partial.** The code is in place; the rotation runbook hasn't been exercised.

**In place:**
- The secret isn't in the Lambda@Edge code or zip. The function copies the `x-origin-verify` header from the origin's configured custom header when it re-points the origin; the header-copy path is covered by `infra-live-edge/functions/jwt-validator-lambda.test.js`.
- The ALB listener rule accepts both `origin_verify_secret` and `origin_verify_secret_next` (`infra-live-backend/terraform/alb.tf`, `origin_verify_values`), and CloudFront sends the next value when it is set (`infra-live-edge/terraform/cloudfront.tf`), so a rotation needs no 403 window.
- The rotation runbook is `docs/infra-operations.md` "Rotating the origin-verify secret".
- The value is still in the CloudFront distribution config, the ALB rule and state (see SEC-01).

**Left:** rotate the secret once in a deployed environment, following the runbook.

**Acceptance criteria:**
- The rendered Lambda zip contains no literal secret (met).
- Unit tests cover the header-copy path (met).
- A rotation following the runbook causes zero 403s.

---

### EDGE-03 — SPA fallback (404 handling) 🔴

🟡 **Partial.** The code is in place; the acceptance checks need a deployed environment.

**In place:**
- The SPA fallback is the `spa_rewrite` CloudFront Function (`infra-live-edge/functions/spa-rewrite.js`), attached at viewer-request to the default behaviour only (`infra-live-edge/terraform/cloudfront.tf`). It rewrites extensionless paths to `/index.html` and never rewrites `/api/`, `/app-assets/`, `/assets/` or `/uploads/`. Tests: `infra-live-edge/functions/spa-rewrite.test.js`.
- The distribution's only `custom_error_response` sets `error_caching_min_ttl = 0` for 404s; it doesn't rewrite them. API 404s reach the client as JSON 404s.
- The frontend bucket grants CloudFront `ListBucket` (`infra-live-frontend/terraform/s3_policy.tf`), so a missing `/assets/*` chunk is a real 404 (see CI-07).
- A missing `/app-assets/*` object returns 403: that bucket policy grants only `s3:GetObject` (`infra-live-edge/terraform/s3_backend_policy.tf`). There is no `/uploads/*` origin, because child photos are served by presigned S3 URLs (EDGE-05), so `/uploads/*` falls through to the frontend bucket and gets its 404.

**Left:** run the acceptance checks after the first deploy.

**Acceptance criteria:**
- `GET /api/v1/<nonexistent>` → 404 JSON.
- `GET /some/spa/route` → 200 `index.html`.
- `GET /assets/missing.js` → 404.
- `GET /uploads/<missing>` → 403/404, never `index.html`.
- The published function behaves the same in the real CloudFront runtime as in the Node unit tests: `/Login` → `/index.html`; `/assets/x.js` and `/api/v1/x` unchanged:
  ```bash
  ETAG=$(aws cloudfront describe-function --name "<app>-<env>-spa-rewrite" --stage LIVE --query ETag --output text)
  EVT=$(mktemp)
  for uri in /Login /assets/x.js /api/v1/x; do
    echo "{\"version\":\"1.0\",\"context\":{\"eventType\":\"viewer-request\"},\"viewer\":{\"ip\":\"198.51.100.1\"},\"request\":{\"method\":\"GET\",\"uri\":\"$uri\",\"querystring\":{},\"headers\":{},\"cookies\":{}}}" > "$EVT"
    aws cloudfront test-function --name "<app>-<env>-spa-rewrite" --if-match "$ETAG" --stage LIVE \
      --event-object "fileb://$EVT" --query 'TestResult.FunctionOutput' --output text
  done
  rm -f "$EVT"
  ```

---

### EDGE-04 — Edge JWT validation 🟡

✅ **Done.**

> 🔁 **Cognito plan (built in phase 2b):** the validator is rewritten, not removed. It checks Cognito access tokens against every pool of the environment: RS256, a `kid`, `iss` one of the pools, `token_use = access`, `client_id` one of that pool's app clients (in place of `aud`, which Cognito access tokens don't carry), and `exp` with 30 s of leeway. The rules are `aws-jwt-verify`'s, written with Node's built-in `crypto` so the function has no dependencies (a deliberate change from the plan). The JWKS decision below is reversed: Terraform reads each pool's JWKS at plan time and builds the keys in (`infra-live-edge/terraform/identity.tf`), and a `kid` that isn't built in makes the function fetch that pool's JWKS (at most once a minute per pool, 1.5 s timeout; a failed fetch is a 503), so Cognito's key rotation needs no redeploy. The `jwt_public_keys`, `jwt_issuer` and `jwt_audience` inputs are gone, and the `terraform-live-edge` workflow no longer takes `JWT_PUBLIC_KEYS` ([cognito-auth-plan.md](cognito-auth-plan.md), section 5 and 5.2). The bullets below describe the validator before phase 2b.
- **Edge** (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`): key objects are built once at module load; `verifyJwt()` requires `alg` RS256, a known `kid`, `exp`, `iss` and `aud`, with a clock-skew leeway, and authenticated paths require `type: access`. There is no default `kid`.
- **Backend** (`backend/common/authz.py`): the same claims are required, keys are selected by `kid` (APP-02), and an unknown `kid` is a 401.
- `iss` = `<app_name>-<environment>` and `aud` = `<app_name>-api`, built by Terraform from the same expressions in `infra-live-backend/terraform/services.tf` and `infra-live-edge/terraform/lambda_edge.tf`. Adding a required claim to an environment with live users needs a staged rollout (accept with or without the claim, issue it, then require it after 24 h), since PyJWT raises `MissingRequiredClaimError` / `InvalidAudienceError` on a mismatch.
- **Tests:** the `EDGE-04:` cases in `infra-live-edge/functions/jwt-validator-lambda.test.js` (no `exp`, a refresh token, a bad `alg`, no or unknown `kid`, the leeway, `nbf`, `iss`/`aud`) and `test_bad_tokens_are_401` in `backend/common/tests/test_authz.py` (no `exp`, `type`, `iss` or `aud`, no or unknown `kid`, expired, a refresh token).
- **JWKS: not planned (owner's decision).** Rotation is a Terraform apply: several `kid`s are accepted at once (APP-02), so a rotation logs nobody out, and with one admin rotations are rare and planned. A JWKS would make Lambda@Edge fetch keys from auth in the bootstrap region on every cold start at every edge location, adding latency and a failure mode with no good answer. Worth revisiting only if many independent verifiers appear or keys must rotate automatically.

---

### EDGE-05 — Child photo access 🟠

✅ **Done**, with S3 presigned GET URLs.
- Photos (`children.avatar_url`, `ninety_day_plans.photos`) are stored as upload keys only, with the per-child ownership check (APP-08). Reads return a short-lived presigned GET URL from `presign_get` (`backend/common/uploads.py`), signed with the API task role's temporary credentials, so there is no signing key to manage or rotate. Keys end in a `uuid4`.
- CloudFront has no `/uploads/*` behaviour, origin, OAC or bucket policy, so the uploads bucket is readable only through presigned URLs.
- Accepted trade-offs: photos aren't edge-cached, each read returns a new URL (no browser cache reuse), and a URL can end early (worst case about 15 min) if the role's credentials expire first.
- Details: `docs/infra-operations.md` "Photo URLs (EDGE-05)".

---

## Security & secrets

### SEC-01 — Secrets in Terraform state 🟠

🟡 **Partial.**

**In place:**
- Valkey uses IAM auth (`modules/redis/main.tf`), so there is no Redis AUTH token.
- **Service-token private keys are not in state.** `scripts/service-token-keys.sh` makes each Ed25519 pair with OpenSSL outside Terraform (the private key goes through a 0600 temp file, never an argument or the log) into SSM, `<service>/service_token/<kid>/{private,public}`. `terraform-live-backend` runs it before every plan (creating only what's missing) and deletes the pairs after a destroy. Terraform reads only the public keys (`data.aws_ssm_parameter`) and builds the private parameter's ARN for `INTERNAL_SIGNING_KEY` and the execution role; there is no `tls_private_key` or tls provider. Kid versions are in `infra-live-backend/terraform/service-token-versions.json`, read by both. `scripts/service-token-keys.test.sh` covers create, re-run, a half-written pair, rotation, errors and destroy.
- **The scheduler PAT is not in state.** `infra-live-scheduler/terraform/secrets.tf` makes the Secrets Manager secret with no value, and a `removed` block (`destroy = false`) takes the old `aws_secretsmanager_secret_version` out of state without deleting the token. After each apply, `terraform-live-scheduler.yml` writes `GIT_ACTIONS_PAT` into it with `scripts/scheduler-pat.sh` (`put-secret-value` through a 0600 temp file, only when the value changed); Terraform has no `github_pat` variable any more. `scripts/scheduler-pat.test.sh` covers the first write, a re-run, rotation, bad values and AWS errors. This is used instead of fix 2's write-only attribute, which needs a version number bumped by hand on every rotation.
- `sensitive = true` is set on the origin-verify variables, and only text plans are uploaded, so values are redacted in plans. They are still in state (`ignore_changes` doesn't change that).

**Still open:**
- **Rotate the scheduler PAT once** after the first apply of the change above, in dev, sbx and stg: earlier state versions in the bucket still hold the old token (`/rotate-secret` E).
- **The origin-verify secret is in state,** through the ALB listener rule (`infra-live-backend/terraform/alb.tf`, `origin_verify_values`) and the CloudFront `custom_header` (`infra-live-edge/terraform/cloudfront.tf`).
- **The state bucket isn't hardened:** no customer-managed KMS key and no IAM limit on the state keys; `docs/environments.md` asks only for versioning.

**Fix:**
1. **State bucket hardening:** a customer-managed KMS key, versioning, public-access block, and `s3:GetObject` on state keys limited to the Terraform roles. The bucket is created by hand, so document it in `docs/environments.md` (or codify it).
2. ✅ **PAT out of state** (done by writing it outside Terraform, above; the write-only attribute first planned here was `aws_secretsmanager_secret_version` with `secret_string_wo` + `secret_string_wo_version` (Terraform ≥ 1.11 and AWS provider ≥ 5.87), needing a version bump on each rotation).
3. **Origin-verify secret:** an ALB rule value and a CloudFront header can't be write-only, so it stays in state and relies on fix 1.

**Acceptance criteria:**
- `terraform state pull` shows no plaintext PAT.
- The PAT is **rotated** after the switch to write-only, because older state object versions still hold the old value, especially with bucket versioning on.
- The secrets left in state are protected by KMS + IAM, and this is documented.

---

### SEC-02 — WAF log redaction and retention 🟠

✅ **Done in code.**
- `aws_wafv2_web_acl_logging_configuration.main` (`infra-live-edge/terraform/waf_logging.tf`) redacts the `authorization` and `cookie` headers and keeps only `BLOCK`, `COUNT` and `EXCLUDED_AS_COUNT` requests. `X-Origin-Verify` isn't logged, because it is added after WAF.
- `aws_s3_bucket_lifecycle_configuration.global_logging` deletes `waf-logs/` and `waf-logs-errors/` objects after `waf_log_retention_days` (default 90) and aborts incomplete uploads after 7 days, on the hand-made log bucket. It is the bucket's whole lifecycle configuration, so any other rule goes there too (`docs/environments.md`). CloudTrail logs have no expiry.
- Logging is prod-only (`enable_waf_logging`). The acceptance check (`REDACTED` for `Authorization` and `Cookie` in a log record) needs a prod apply.

---

### SEC-03 — Scheduler token and dispatch 🟠

✅ **Done.**
- **Token:** `GIT_ACTIONS_PAT` is a fine-grained token for this repository only, with Actions: Read and write and nothing else. It is the `GIT_ACTIONS_PAT` environment secret; each environment's Secrets Manager copy (`infra-live-scheduler/terraform/secrets.tf`) takes it on the next `terraform-live-scheduler` apply, written by `scripts/scheduler-pat.sh` after Terraform (SEC-01).
- **Dispatch:** `build_dispatch` in `infra-live-scheduler/lambda/dispatcher.py` accepts exactly `{"action": "apply"}` or `{"action": "destroy"}` and builds the rest from the function's `DISPATCH_REF`, `DISPATCH_ENVIRONMENT` and `DISPATCH_BACKEND_REGIONS` (`infra-live-scheduler/terraform/lambda.tf`). Anything else, and any function configured for prod, is refused before the token is read; the failure alarm sees it. The schedules send only the action (`infra-live-scheduler/terraform/scheduler.tf`).
- **No prod scheduler:** `infra-live-scheduler/terraform/variables.tf` accepts dev, sbx and stg only, `terraform-live-scheduler.yml` doesn't offer prod, and there is no `tfvars/prod.tfvars`. A scheduler can only start or stop its own non-prod environment from the default branch, so restricting who can invoke the function isn't needed.
- **Trust:** the scheduler role's trust requires `aws:SourceAccount` (this account) and `aws:SourceArn` (this stack's schedule group).
- **Tests:** `infra-live-scheduler/lambda/test_dispatcher.py` (a forged prod destroy, an event naming its own environment or ref, unknown actions and a prod-configured function are refused without reading the token or calling GitHub); `infra-live-scheduler/terraform/tests/envs/*.tftest.hcl` check the dispatch settings, the action-only inputs, the scoped trust, and that prod is refused.
- **Owner checks (outside the repo):** each scheduled environment's apply has loaded the fine-grained token; the classic token is revoked in GitHub; no scheduler stack exists in the prod account (the workflow can't select prod, so one would have to be removed by hand).

---

### SEC-04 — OIDC trust documented as `repo:…:*` with AdministratorAccess 🔴

⏸ Deferred (owner's decision). ⬜ Open.

**Where:**
- `docs/ci-cd.md` documents the trust `sub` as `repo:YOUR_GITHUB_ORG/buddy-app:*` (with `environment:dev` as an alternative) and attaches `AdministratorAccess`.
- `frontend-app/README.md` uses the wildcard `sub`.
- `docs/environments.md` scopes `sub` to `environment:<env>` but also attaches `AdministratorAccess`.

**Problem:** With a wildcard `sub`, **any branch** or workflow, including a PR from a collaborator, can assume the prod admin role. The role ARN isn't really secret (it appears in logs), so this makes the pipeline's branch controls bypassable.

**Fix:**
1. One role per environment, trusted **only** for `repo:<org>/buddy-app:environment:<env>`. Combine it with Environment deployment-branch rules (CI-01), so the claim also implies the ref.
2. Separate **plan (read-only)** and **apply** roles (see CI-02).
3. Replace AdministratorAccess with least-privilege policies per stack (start from the IAM Access Analyzer policy generated from CloudTrail).
4. Fix all three docs.

**Acceptance criteria:**
- The trust policies of all **apply/deploy** roles use `environment:` subjects only. The dev plan role may also trust `:pull_request` (CI-02 #4).
- An `aws sts assume-role-with-web-identity` attempt from a non-environment job fails.
- No role has AdministratorAccess.

---

### SEC-05 — Service secrets init step 🟡

✅ **Done.** `scripts/fill-service-secrets.sh` fails on any read error other than a missing secret, and fills only keys whose value is still `REPLACE_ME` (`secret_json`): every other key keeps its value and needs no GitHub value, and a secret with nothing to fill isn't written. `scripts/fill-service-secrets.test.sh` covers it (one placeholder among rotated keys, a later optional key, a removed GitHub value). There is no Redis token to keep in sync: Valkey uses IAM auth.

---

### SEC-06 — Secret scope in workflows 🟡

✅ **Done.** No job- or workflow-level `env:` holds a secret. `TF_VAR_origin_verify_secret(_next)` are set on the backend and edge `terraform plan` and `plan -destroy` steps only (their applies use the saved plan), and `GIT_ACTIONS_PAT` on the scheduler's secrets check and the step after its apply that writes the token (Terraform never gets it, SEC-01). The rotation warning reads `ORIGIN_VERIFY_SECRET_NEXT` in its script, since a step's `if:` can't read secrets. `GITHUB_ENV` carries non-secret values only, and every `setup-terraform` has `terraform_wrapper: false`. The rules are in `docs/ci-cd.md` ("Rules every workflow follows").

---

### SEC-07 — Expressions in `run:` scripts 🟡

✅ **Done.** No `run:` script in any workflow contains `${{ }}`: every value (inputs, `vars.*`, `matrix.*`, step outcomes) is mapped in the step's `env:` and used quoted, including `-var-file="tfvars/${ENVIRONMENT}.tfvars"`, and `github.sha` and `github.repository_owner` use the runner's `GITHUB_*` variables.
- The reusable workflows `terraform-live-backend`, `-edge`, `-frontend`, `deploy-live-backend` and `-frontend` start with a `validate` job without `environment:` that checks `environment`, `action`, the regions against `shared/routing.json` and the edge's `bootstrap_region` (`scripts/workflow-inputs.sh`). `terraform-live-all.yml` validates its regions in its `regions` job with the same script.
- Checked by `scripts/workflow-inputs.test.sh` (run by `check.sh` and `check.yml`), a YAML scan of every `run:` and actionlint.

---

### SEC-08 — GuardDuty Runtime Monitoring for Fargate 🟠

⏸ Deferred (owner's decision). ⬜ Open.

**Where:** the GuardDuty detectors in `infra-live-backend/terraform/security.tf` and `infra-live-edge/terraform/security.tf` (us-east-1).

**Problem:** `RUNTIME_MONITORING` is enabled without `additional_configuration { name = "ECS_FARGATE_AGENT_MANAGEMENT", status = "ENABLED" }`. No GuardDuty agent is injected into the Fargate tasks, so there is no runtime coverage (`docs/aws-cost-estimate.md` §11 notes that it costs $0 and protects nothing).

**Fix:**
- Add the `ECS_FARGATE_AGENT_MANAGEMENT` additional configuration on both detectors.
- Confirm the GuardDuty-managed VPC endpoint is created (GuardDuty creates it when automated agent configuration is on; *uncertain*, so verify in stg). Tasks must be able to pull the sidecar image from ECR (via NAT or the ECR endpoints).

**Acceptance criteria:** After forcing a new ECS deployment (the agent sidecar is injected only into newly started tasks), GuardDuty console → Runtime coverage shows the ECS clusters as "Healthy".

---

### SEC-09 — CloudTrail design 🟡

⏸ Deferred (owner's decision). ⬜ Open.

**Where:** `is_multi_region_trail = false` in `infra-live-backend/terraform/security.tf` (one trail per backend region) and `infra-live-edge/terraform/security.tf` (us-east-1); the CloudTrail statements of the bucket policies in `infra-live-backend/terraform/s3.tf` and `infra-live-edge/terraform/waf_logging.tf`.

**Problems:**
- Trails exist only in backend regions + us-east-1, so activity in any other region is unaudited.
- With a us-east-1 backend there are two trails in the same region, and the second trail's management events are billed.
- The CloudTrail bucket statements have no `aws:SourceArn` condition, which leaves a confused-deputy risk.

**Fix:**
- Use **one multi-region trail** per account (an AWS Organizations trail if the accounts are in an Organization), with log file validation, owned by one stack in the account (see DR-02).
- Add `aws:SourceArn`/`aws:SourceAccount` conditions to the CloudTrail bucket statements.

**Acceptance criteria:** One trail with `IsMultiRegionTrail=true`; the bucket policy carries a source condition.

---

## Application issues that affect infra

### APP-01 — Client IP for rate limits 🟠

🟡 **Partial.** The code is in place; the header forwarding is unverified in a deployed environment.

**In place:**
- `source_ip` (`backend/common/audit.py`) takes the client IP from `CloudFront-Viewer-Address`, stripping the port with `rsplit(":", 1)` (IPv6 contains colons), else the peer address. `X-Forwarded-For` isn't read, so a forged one has no effect.
- `client_key` (`backend/common/limiter.py`) counts IPv6 per /64, so rotating addresses inside one /64 doesn't reset the per-IP limits or the login throttle. An IPv4-mapped address counts as its IPv4 one. The audit log keeps the full address.
- The IP logic is in the app, not uvicorn's proxy trust (which would return the leftmost, spoofable `X-Forwarded-For` entry with `*`, or the CloudFront edge IP with the VPC CIDR).
- Per-IP limits are per region's Valkey (EDGE-01).

**Left:** confirm in a deployed environment that the `/api/*` origin request policy (AllViewerExceptHostHeader, `infra-live-edge/terraform/cloudfront.tf`) forwards `CloudFront-Viewer-Address`. If it doesn't, every user is counted under the ALB's IP; add a custom origin request policy that includes the header.

**Acceptance criteria:**
- A forged `X-Forwarded-For` has no effect on the limiter key (met).
- In a deployed environment the limiter keys on the `CloudFront-Viewer-Address` IP, not the ALB peer.
- A request without that header falls back to the peer address (met).

---

### APP-02 — JWT key rotation 🟠

✅ **Done.**

> 🔁 **Cognito plan (not built yet):** replaced. Cognito signs the tokens and rotates its own keys; buddy-app holds no signing keys, so `JWT_PUBLIC_KEYS`, `JWT_KEY_ID`, `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_PRIVATE_KEY` and `docs/jwt-keys.md` go. Services verify with each pool's JWKS, and one environment's tokens fail in another because each environment has its own pools ([cognito-auth-plan.md](cognito-auth-plan.md), section 5 and section 7).
- The backend reads `JWT_PUBLIC_KEYS` (a `kid` → PEM map) and selects the key by the token's `kid` at every decode site, the rate limiter's included; an unknown `kid` is a 401 (`backend/common/authz.py`). The edge uses the same map (EDGE-04).
- Several keys are accepted at once, so a rotation logs nobody out: sign with the new key only after every region (backend and edge) holds its public key, and keep the old public key for the longest refresh lifetime (24 h). Login tokens are minted in the bootstrap region (EDGE-01) and verified in the home region, so the map must be the same in every region. The procedure is in `docs/jwt-keys.md`.
- Every service requires `iss` and `aud` (`_REQUIRED_CLAIMS` in `backend/common/authz.py`), and the issuer is per environment (`JWT_ISSUER = <app>-<env>`, `infra-live-backend/terraform/services.tf`), so one environment's tokens fail in another. Environments still use different key pairs.

---

### APP-03 — LLM call time budget 🟡

✅ **Done.**
- There is no synchronous LLM route: LLM calls run inside worker jobs (for example `backend/discover/app/generation.py`), so no HTTP request waits on one and there is no 504 path.
- One `invoke()` has one budget, `LLM_TIMEOUT_SECONDS`, across every fallback provider: each provider gets what's left, and an `asyncio.timeout` ends the call there even when the SDK's per-read timeout wouldn't. SDK retries are off (JOB-02).
- Gemini runs on the async `google-genai` client (`client.aio`, no `retry_options`), like OpenAI and Anthropic, so a timed-out call is cancelled, and a `MAX_TOKENS` stop is refused as a cut-off answer. Every service pins httpx 0.28.1 and auth pins google-auth 2.62.0, as `google-genai` needs.
- The ALB's `deregistration_delay` is `llm_timeout_seconds + 30` (`infra-live-backend/terraform/alb.tf`), and the worker's stop timeout covers the same budget (APP-06).

---

### APP-04 — Valkey fallback recovery 🟡

✅ **Done.**
- Every Valkey user retries Valkey 30 s after a failure instead of staying on the in-process fallback (`backend/common/generation/llm_limit.py`, `backend/common/limiter.py`, `backend/auth/app/throttle.py`). The socket timeout is 2 s; with the 30 s back-off only the first request after Valkey goes away waits for it.
- Every fallback's log line has a top-level `valkey_degraded` field (`common.valkey.degraded`) naming what fell back: `rate_limits`, `llm_limit`, `login_throttle` or `authz_cache`. A log metric filter on every runtime but the collector counts them into `Superpower/valkey` `ValkeyDegraded`, in every environment. The `valkey-degraded` alarm (where `enable_all_alarms`, so stg and prod) fires on two 5-minute periods in a row with any.
- **Tests:** `backend/common/tests/test_ops.py` brings Valkey back and sees the limits counted there again; the four fallback tests assert the field; the backend stack test asserts the filters and the alarm.

---

### APP-05 — Async Valkey access 🟡

✅ **Done.**
- `RateLimits` (`backend/common/limiter.py`) and auth's `LoginThrottle` (`backend/auth/app/throttle.py`) count through `limits.aio` on redis-py's asyncio client (`implementation="redispy"`, 2 s timeouts, IAM sign-in). A slow or unreachable Valkey holds up only the request being counted, not the event loop. The authz cache and the LLM hourly limit also use the async client.
- The API is `await limits.allow(…)` and `await throttle.is_blocked(…)`; the names are chosen so that an un-awaited call (a coroutine, always truthy) stands out.
- Keys are `LIMITS:LIMITER/<prefix>/…`, using `EVALSHA`, `INCRBY` and `EXPIRE`, which the RBAC users allow.
- **Tests:** `backend/common/tests/test_ops.py` checks that the loop keeps running other work while Valkey takes 0.2 s to answer.

---

### APP-06 — Worker shutdown and health 🟡

✅ **Done.**
- **Shutdown:** each `backend/<service>/worker.py` stops on SIGTERM after the job in hand and closes its clients. Jobs are fenced with `claim_id` (JOB-01).
- **Stop timeout:** workers get `stopTimeout = min(llm_timeout_seconds + 30, 120)`, set in `infra-live-backend/terraform/services.tf` through `container.stop_timeout` in `modules/ecs-service` (validated to 2–120): 90 s in dev, sbx and stg and 120 s in prod, enough for an LLM call and the consumer's 20 s long poll. `llm_timeout_seconds` is validated to 10–90, so the cap always covers it. HTTP services keep the default; the ALB drains them first (`deregistration_delay`).
- **Health check:** `backend/common/heartbeat.py` touches `<temp dir>/worker-heartbeat` every 15 s, and the container is unhealthy once the file is 60 s old, so ECS replaces a wedged worker.
- **Tests:** module and stack `terraform test` (worker `stopTimeout` and health check; HTTP and collector unchanged; 121 refused), `backend/common/tests/test_heartbeat.py` and every worker service's suite.

---

### APP-07 — Upload size cap and object cleanup 🟡

✅ **Done.**
- **S3 enforces the size.** Photos go up as a presigned POST (`Uploads.presign_post`, `backend/common/uploads.py`) whose signed policy pins the exact key and `Content-Type` and sets `content-length-range` to 1 byte–5 MB. The presign routes (`POST /children/{id}/avatar/presign`, `POST /children/{id}/transform/photos/presign`) return `upload_url` and `upload_fields`.
- **Clients:** both apps send the fields, then the file, as a multipart form (`frontend/src/api/uploads.ts`, `frontend-app/src/api/uploads.ts`); on a device the mobile app sends the file by URI as `{uri, name, type}`. The e2e journey scripts upload the same way.
- **CORS:** the uploads buckets allow `POST` (`infra-live-backend/terraform/s3.tf`, asserted by the stack test), as does the local Moto setup (`scripts/local-aws-setup.py`).
- **Cleanup:** the size and type are checked again after upload (`verify_uploaded`, which deletes a refused object); orphans are swept, replaced photos deleted, and a child's purge removes its objects.
- **Tests:** the `common` test uploads by form to a real Moto server and checks the policy's three conditions; the service tests assert the fields; the mobile tests check field order and the URI file part. Moto doesn't enforce `content-length-range`, so S3's refusal of an oversized upload, and an upload from a real device, are checked only in a deployed environment.

---

### APP-08 — Child photo sources 🟡

✅ **Done.**
- A photo is stored as an upload key, checked against this child and kind (`backend/common/uploads.py`, EDGE-05). An external, `http:` or `data:` URL isn't a key, so `PATCH /children/{id}` and the plan's photos refuse it with 422.
- CloudFront's CSP `img-src` (`infra-live-edge/terraform/response_headers.tf`) is `'self' data: blob:` plus each active region's uploads bucket (the presigned photo URLs), the same list `connect-src` uses. That covers `/app-assets/*`, generated avatars and FileReader previews (`data:`), a picked photo's preview (`blob:`) and the presigned photos. The nginx copies of the CSP (`frontend/nginx.conf`, `frontend/nginx.conf.template`) include `blob:` too.
- The edge stack passes `terraform validate` and tflint; the CSP itself is exercised only in a deployed environment.

---

### APP-09 — Request body size limit 🟠

✅ **Done.** `backend/common/body_limit.py` caps every service's request body at 1 MiB (or the service's `MAX_BODY_BYTES`) before the body is read, applied in `backend/common/serve.py`.

---

### APP-10 — Child document size 🟠

✅ **Done.** The child model rejects extra fields and bounds every field (`backend/children/app/main.py`), and stored documents have 64 KB BSON caps (`backend/transform/app/store.py`, `backend/grow/app/main.py`). Server-owned fields such as `active_jobs` and `visited_tabs` aren't on the child.

---

### APP-11 — Misc backend hygiene 🟢

✅ **Done.**
- **(a)** `/api/health` returns only the status and the service name, with no branch or commit.
- **(b)** The rate limits and the login throttle use `MovingWindowRateLimiter` (the last N seconds, not the clock window), so a limit can't be spent twice across a window edge.
- **(c)** `limits` is pinned.
- **(d)** Google auth errors log the error class only, never the message (google-auth messages can contain the token).
- **(e)** Moot: enqueue idempotency is JOB-06.
- **(f)** `build-android-apk` writes `app-assets/applications/android/latest.json` after each upload and keeps only the newest 5 APKs; `/downloads/apk` (`backend/shared/app/main.py`) reads that one object (a bad pointer is a 503, none a 404).
- **(g)** The services use PyMongo's async API, not Motor (see DB-02).

---

## Backend application

> Application findings from the backend code review. Several of them bound the infra plan:
> - DB-01 Stage 2 blocks EDGE-01.
> - DB-01 Stage 1 (M10/M20) caps TF-03's capacity.
> - JOB-01 is a prerequisite of TF-03's Spot and concurrency settings.
> - PRIV-02 interacts with EDGE-05 and APP-07.

**Backend strengths (keep these):**
- Every child query is scoped by `{location, user_id}`, so someone else's child is simply not found, with tests in each service (for example `test_someone_elses_child_is_not_found` in `backend/children/tests/test_children.py`, `test_another_childs_job_is_not_found` in `backend/discover/tests/test_discover.py`).
- Workers scope their jobs and relays by region (`locations_for_region`, `backend/common/regions.py`).
- Cross-site writes are refused (`backend/common/origin.py`). There is no CORS middleware: the API is same-origin behind CloudFront, so browsers block cross-origin reads.
- An unhandled error returns Starlette's generic 500 with no stack trace, and a 422 doesn't echo the submitted values (`backend/common/validation.py`, PRIV-01).
- The APK download is a parent-only presigned GET with a 5-minute expiry (`backend/shared/app/main.py`).
- Upload keys lead with `location` (`uploads/{location}/{child_id}/…`, `backend/common/uploads.py`), consistent with edge routing. If a location is ever remapped to another region, its existing S3 objects stay in the old region's bucket; plan a copy job for that.
- Every response is `Cache-Control: no-store` unless its route sets its own (`backend/common/cache_control.py`). `common.serve` puts it outside everything else on both apps, so the body cap's 413 and an unhandled 500 get it too (`backend/common/tests/test_cache_control.py`).

### DB-01 — Atlas cluster tier: M10 in ap-south-1, per-location storage later 🔴

**Status:** 🟡 Decided, not provisioned.

**In place:**
- **Tiers.** stg and prod each have one M10 cluster in ap-south-1, with compute auto-scaling up to M30 for CPU and RAM. stg is M10 so Atlas's Test Failover can run (DB-05). dev and sbx use M0 by design.
- **Connections.** prod's `mongodb_connection_budget` is 1050, 70% of M10's 1500, and its maximum task counts fit it: 93 tasks, 1023 connections at peak. The plan fails if they could exceed it (TF-03). Moving to M20 (3000, so a budget of 2100) is how prod grows past that; auto-scaling adds CPU and RAM, not connections.
- **Private connectivity.** PrivateLink, made by Terraform (`infra-live-backend/terraform/atlas.tf`, DEC-02).
- **Database users.** Each service has its own database, database user and `MONGODB_URI` (`services.tf`; `MONGODB_URIS` in `terraform-live-backend.yml`).
- **Shard-ready data.** Every unique index on a collection to be sharded is prefixed by `location` (for example `backend/grow/app/store.py`, `backend/common/models.py`), and workers scope their work by region with `locations_for_region` (`backend/common/regions.py`). Email ownership is auth's `email_index` collection, with no unique `(location, email)` index.
- **Runbook.** The Atlas settings are in `docs/infra-operations.md` ("Atlas clusters (stg and prod)"), and the stg checklist in `docs/stg-first-deploy.md`.

**Plan (the DB roadmap):**

| Stage | Cluster | Region(s) | What it gives | What it does **not** give |
|-------|---------|-----------|---------------|---------------------------|
| **dev, sbx** | M0 free tier | ap-south-1 | A free shared cluster | Backups, SLA, connections, production suitability |
| **1 (stg, prod)** | **M10 dedicated replica set** (3 nodes across 3 AZs), M20 to grow | **ap-south-1 only** | SLA; dedicated resources; **Cloud Backup + continuous PITR**; PrivateLink; compute auto-scaling; higher connection limits | Survival of an ap-south-1 outage; low latency for other regions; per-location data residency; sharding (needs M30+); high throughput (M10/M20 are low-vCPU tiers) |
| **2 (future), option A: not chosen** | **M30+ Global Cluster** (GEOSHARDED, one zone per backend region) | ap-south-1 + eu-west-1 + us-east-1 | Region-local reads/writes per location; residency; regional failure isolation | — |
| **2 (future), option B: decided 2026-12-30, needs the Cognito plan** | **One M10 replica set per region** (M20 to grow, each sized on its own) | ap-south-1 (`in`, `apac`, `me`) + eu-west-1 (`eu`) + us-east-1 (`us`, `br`) | The same residency and regional isolation, from about $200 a month instead of $1,200+; no sharding rules; today's ap-south-1 M10 kept | One cluster to run; data moved between regions automatically (see the comparison below) |

**Fix — Stage 1 (what's left):**
1. Create the stg and prod M10 clusters fresh in ap-south-1, each in its environment's Atlas project, then set `MONGODB_URIS` (each service's `MONGODB_URI`) and `ATLAS_PROJECT_ID` and apply. There is no data to migrate from M0.
2. In the Atlas console: compute auto-scaling with an M10 floor and an M30 ceiling (it reacts over tens of minutes with a rolling resize, so it doesn't absorb spikes; M30's connection limit equals M20's); storage auto-scaling; termination protection.
3. Cloud Backup with continuous PITR, and snapshot copy to a second region (ap-south-2 keeps it in India; eu-west-1 moves it to the EU, see `docs/data-residency.md`), so backups survive an ap-south-1 outage.
4. A timed test restore before go-live, practised on stg first; record the RTO.
5. Verify least-privilege roles per service user and that TLS is required, on the new clusters.
6. Choose M20 instead if a load test (or the projected user count) shows M10 CPU or RAM saturating; the working set should fit in RAM. Raise the connection budget with it (DB-02).

The Atlas project's AWS CIDR doesn't matter under PrivateLink; it matters only if cross-region VPC peering is ever chosen (NET-01), and it can't be changed once a cluster exists.

**Stage 2, option A (not chosen; the decision until 2026-12-30, kept for the record):**
1. Move to an **M30+ Global Cluster** with one zone per backend region.
2. Decide the primary shard's zone (it holds unsharded collections such as `email_index`) and whether zones get electable nodes in a second region (multi-region zones). Shard-key-compatible indexes and `location` in every filter are Stage 2 concerns.
3. Then implement EDGE-01 (unless the Cognito plan is built first, which makes it moot), remove the environment from `served_from` (DEC-01), and revisit PRIV-03 residency and JOB-08.

**Fix — Stage 2 (later), option B: one cluster per region (decided 2026-12-30, all three regions; built in phase 5 of the Cognito plan).**

*Why it's possible only after the Cognito plan.* Today auth's collections `email_index`, `allowed_emails`, `deletions`, `admin_count` and `worker_state` (`UNSHARDED` in `backend/tools/atlas_zone_ranges.py`) are unsharded and need one global place, which only a Global Cluster has: `email_index` and `allowed_emails` keep one email unique across every region, and the others are counted or claimed across all users. The Cognito plan ([cognito-auth-plan.md](cognito-auth-plan.md)) deletes the `auth` service and those collections: each pool keeps email unique within its location, invitations replace the allow-list, and the `users` service keeps the deletion record by `{uid, location}`. After that, every query reads one user's `{uid, location}`, which lives in one region, so nothing needs a cross-region query.

*Layout.* ap-south-1: today's M10, unchanged, for `in`, `apac` and `me`. eu-west-1: an M10 for `eu`. us-east-1: an M10 for `us` and `br`. A region's cluster is created in phase 5 of the Cognito plan. Each region's services reach their own cluster through that region's PrivateLink endpoint (`atlas.tf` already makes one per region) with region-level `MONGODB_URIS`, which option A needs too (Change 10d, "Connection strings").

*Cost.* About $180–210 a month for three M10s against $1,200+ for a Global Cluster with three M30 zones, at list prices; check Atlas's pricing page before deciding. The other regions' AWS stacks cost the same under both options (about $270 a month per extra region in dev or sbx, `docs/aws-cost-estimate.md`; in prod each region is close to prod's own stack, about $1,500 a month at today's sizes, since ECS minimum tasks alone are $1,083).

| | A: Global Cluster | B: one cluster per region |
|---|---|---|
| Smallest tier | M30 per zone | M10 per region |
| Sizing per region | Per zone, M30 minimum, in one cluster's configuration | Fully independent (for example M20 in ap-south-1, M10 elsewhere) |
| Connection strings | One cluster; each region connects to its nearest routers | One per region |
| What keeps data in its region | The zone ranges (`zone-setup.js` from `atlas_zone_ranges.py`); a wrong or missing range puts data in the wrong region | Which cluster a region's services connect to; a region can't reach another region's data |
| A request routed to the wrong region | The write still lands in the right zone, crossing regions on the way | It would write into the wrong cluster, so `backend/common/authz.py` refuses a token whose location this region doesn't serve |
| A query missing `location` | Runs on every zone (data crosses regions in transit) | Finds only this region's data |
| Sharding rules | Unique indexes prefixed by the shard key; MongoDB 8.0 | None: a plain replica set |
| Workers that scan (inactive accounts, job claims) | Each region filters to its locations (`locations_for_region`) | The same filter, on its own cluster |
| `users.delete <location> <uid>` (Cognito plan, 4.10) | Runs from any region | Runs in the user's region |
| Leaving `served_from` | A new cluster: dump and restore everything into the Global Cluster | Keep the ap-south-1 M10; add the other clusters |
| `eu`/`us` users created while `served_from` is in force | Part of the dump and restore above: restored after the zone ranges are set, each document lands in its zone (`GLOBAL_ROUTING_MONGO_ATLAS.md`) | Moved by hand, per database and collection: dump the location's documents (`mongodump --db <svc> --collection <coll> --query '{"location": "eu"}'`), restore them in the new cluster, delete the originals; copy their uploads to the region's bucket as well |
| Cutover | Pause writes (or run a final catch-up copy) while every location switches to the new cluster | The same, for the moving locations only; `in`, `apac` and `me` aren't touched |
| Backups in-region | Check each zone's snapshot region | Each cluster's own region |
| Same-jurisdiction DR | Electable nodes in a second region per zone | The region's cluster spans two regions (for example ap-south-1 and ap-south-2) |
| Day to day | One cluster | Three clusters: alarms, upgrades, maintenance windows, and a connection budget per region |
| Queries across all users | One query | One per cluster |

*What changes if B is chosen.*
1. **Per-region capacity values.** `mongodb_connection_budget`, the tiers' `max_capacity` and `mongodb_max_pool_size` are set per environment today (`infra-live-backend/terraform/tfvars/<env>.tfvars`) and applied in every region, so they need per-region values to follow each cluster's tier.
2. **The cluster tier** is set in the Atlas console today; managing the clusters in Terraform (`mongodbatlas_advanced_cluster`) would keep each tier next to its budget.
3. **`authz.py`** refuses a token whose location isn't served by the region, and `users.delete` runs in the user's region.
4. **At phase 5 of the Cognito plan,** the `eu` and `us`/`br` documents written to ap-south-1 while `served_from` was in force are moved to their region's cluster, and those users' objects in the ap-south-1 uploads bucket to their region's bucket, with those locations' writes paused (or a final catch-up copy) while the edge switches them. Every location is invite-only (the plan's decision 6), so only invited users' data moves ([cognito-auth-plan.md](cognito-auth-plan.md), 2.3).
5. **Retired:** `backend/tools/atlas_zone_ranges.py` and its test, with what names it: the "Global cluster later" row in `.claude/skills/add-backend-service/SKILL.md` (`scripts/check-skill-paths.py` fails otherwise), `backend/CLAUDE.md`, the header comment `scripts/sync-routing.mjs` writes into `backend/common/regions_data.py`, and the `atlas_zone` fields in `shared/routing.json`; `GLOBAL_ROUTING_MONGO_ATLAS.md` becomes a runbook for creating a region's cluster; Change 10d, `GLOBAL_ROUTING_MONGO.md`, `docs/data-residency.md` and the `served_from` note in `shared/routing.json` name the regional clusters.
6. **To check first:** whether an Atlas project with PrivateLink endpoints in several regions needs Atlas's regionalized private endpoint setting for single-region clusters.

*Built (2026-12-30, phase 5 of the Cognito plan, not yet applied):* item 1 (`region_capacity`,
`infra-live-backend/terraform/capacity.tf`), item 3 (in `backend/common/cognito.py`, where the
token check now lives: `403 location_not_served`; the `users` commands already ran only in their
location's region), item 5, and a region-keyed `MONGODB_URIS`. Item 2 stays by hand. Items 4 and
6 are the runbook's (`GLOBAL_ROUTING_MONGO_ATLAS.md`, Steps 0–7), for the owner. The record is
[cognito-auth-plan.md](cognito-auth-plan.md), section 9, "How 5 was built".

Either way, EDGE-01 isn't needed once the Cognito plan is built (its 🔁 note).

**Acceptance criteria:**
- **Stage 1:**
  - The prod cluster is M10/M20 with auto-scaling up to M30.
  - Continuous PITR is on, snapshots are copied to a second region, and a test restore has been documented.
  - Private connectivity from ap-south-1 is in use.
  - p95 Mongo latency from ap-south-1 tasks is < 10 ms.
  - Peak connections at maximum ECS scale stay ≤ 70% of the tier limit.
  - Each service has its own database user and `MONGODB_URI`; least-privilege roles and TLS are verified on the new clusters.
  - Atlas termination protection is on.
- **Stage 2:** each region's p95 Mongo latency is < 10 ms for its own locations.

---

### DEC-01 — Compute regions while the DB is single-region 🟠 (decision)

**Status:** ✅ Done. **Decision: Option A**, the owner's choice: stg and prod are served from ap-south-1 only until per-location storage exists (DB-01 Stage 2: option B's regional clusters, decided 2026-12-30), since each has one M10 cluster there reached by PrivateLink (DEC-02). dev and sbx keep the three-region map.

**Why:** with a single-region database, a backend in eu-west-1 or us-east-1 makes several cross-region round trips (about 120–250 ms each) per request, so it is slower than serving from ap-south-1, and the data lives in India either way. One region also means one connection budget and simpler keys, rate limits, deploys and alarms. The cost is one longer user-to-API round trip for distant users (partly carried by CloudFront's backbone) and no compute failover, which a single-region database doesn't give anyway.

**How it's implemented:**
- `shared/routing.json` has `"served_from": {"stg": "ap-south-1", "prod": "ap-south-1"}`, generated into `backend/common/regions_data.py` by `scripts/sync-routing.mjs`.
- The edge routes every stg and prod location to ap-south-1 (`infra-live-edge/terraform/routing.tf`).
- `locations_for_region` (`backend/common/regions.py`) gives ap-south-1 every location in those environments and refuses any other region, so workers there process every location.
- Terraform refuses prod's backend outside ap-south-1 and an edge `backend_regions` other than `["ap-south-1"]`, with a stack test. The eu-west-1 and us-east-1 prod backend stacks aren't deployed.
- Recorded in `docs/infra-architecture-multi-region.md`.

To leave it: remove the environment from `served_from` once its per-location storage exists: its regional clusters (DB-01 Stage 2, option B, decided 2026-12-30).

---

### DEC-02 — Private connectivity from backends to the ap-south-1 DB 🟠 (decision)

**Status:** ✅ Done in code. **Decision: PrivateLink in ap-south-1** for stg and prod, the owner's choice; dev and sbx (M0, which has no PrivateLink) use the public endpoint with the NAT-IP access list, accepted by the owner.

**How it's implemented:**
- `infra-live-backend/terraform/atlas.tf` (MongoDB Atlas provider, version locked) creates Atlas's endpoint service, the AWS interface endpoint in the private subnets (ports 1024–65535, from the service tasks only) and Atlas's acceptance of it. A full destroy and re-apply needs no console step and no IP access list.
- `atlas_project_id` (the `ATLAS_PROJECT_ID` variable) is required wherever `served_from` applies. The project-scoped key comes from `MONGODB_ATLAS_PUBLIC_KEY` / `MONGODB_ATLAS_PRIVATE_KEY`, on the plan and apply steps only.
- Stack tests cover the endpoint, its security group, dev having none, and prod refusing an empty project.

**Still to see:** the endpoint `Available` and tasks connecting, at the first stg apply (`docs/stg-first-deploy.md`).

If multi-region compute against this cluster is ever needed, cross-region VPC peering or a Transit Gateway path would be required, and both need NET-01's unique CIDRs.

**Acceptance criteria:** No stg or prod backend reaches Atlas over the public internet.

---

### DB-02 — Mongo poll load, job claim index, client settings 🟠

**Status:** ✅ Done.
- **Claim index.** The claim's index is `(location, status, created_at)` (`backend/common/models.py`). The claim (`backend/common/generation/jobs.py`, `claim_filter` and `CLAIM_SORT`) reads it in order and stops at the oldest due job. `location` stays first, as the Global Cluster plan needs. A live-Mongo test fails if `explain()` shows a `SORT` stage.
- **Poll jitter.** An idle worker waits `jobs.idle_wait(poll)`, 2 s ± 25%, so workers started together don't poll together (discover, grow, transform, release).
- **Client settings.** `ServiceSettings.mongo_client` sets pool size 5, `socketTimeoutMS=30000`, `appname` and a 5 s server selection timeout. It deliberately doesn't set the client-wide `timeoutMS`, which would end the outbox relay's change streams. Retries and write concern are in the Atlas connection string.
- **Connection budget.** Set per environment with the cluster tier (DB-01). Atlas limits apply per node, and almost all pooled connections land on the primary; each client also opens about 2 monitoring connections per member. The budget includes the deploy surge (`deployment_maximum_percent`, TF-03):

```
primary_conns ≈ Σ_services (max_tasks × surge × processes × (maxPoolSize + ~2))
target        ≤ 70% of the tier's per-node limit   (M10 ≈ 1,500; M20 ≈ 3,000; M30 ≈ 3,000)
```

---

### DB-03 — Index builds: once per release, in the background 🟡

**Status:** 🟡 Code done; the acceptance check needs a deployed environment.

**In place:**
- **Startup makes only the collections.** Every service's `Runtime.prepare()` hands its `ensure_*` functions to `common.index_builds.prepare_database`, which creates the collections and validators at once and records each `create_index`.
- **One build per release.** With a release (`GIT_SHA`, set in every image), a background task claims `index_builds/<service>:<release>` in the service's database, so the build runs once across every task and region, with one `createIndexes` per collection. Every other task waits for it, then checks the indexes exist (`list_indexes`). A restart or a promote of the same image builds nothing.
- **Recovery.** A build running for 30 minutes is taken over, and a failed one is retried by the next start, so `restart-live-backend` is the retry.
- **Nothing stops a task.** A failed build (an option conflict, duplicates under a new unique index) or a missing index is logged with a top-level `index_problem` field, and the task keeps serving. Each runtime's log metric filter feeds `Superpower/mongo` `IndexProblems`, and the `index-problems` alarm (stg, prod) fires on any.
- **Locally and in tests** (no `GIT_SHA`) indexes are built at once.
- **Tests:** `backend/common/tests/test_index_builds.py` against a real Mongo (one builder among concurrent starts, a re-start skipping, a failure retried after the fix, a missing index, a stale takeover, a follower's wait and time-out), plus the stack test.
- **Runbook:** `docs/infra-operations.md` ("MongoDB indexes: built once per release").

**Left:** prove the acceptance criterion in a deployed environment with that much data. Until a new index is built, queries that need it run unindexed and a new unique rule isn't enforced.

**Acceptance criteria:** A deploy that adds an index to a 10M-document collection completes with no task restarts.

---

### DB-04 — Per-user delete indexes 🟡

**Status:** ✅ Done. Every per-user collection has a `(location, user_id, …)` index (`backend/common/models.py`, `backend/grow/app/store.py`, `backend/children/app/store.py`), so `delete_account`'s deletes read an index on `(location, user_id)`, not the whole location.

---

### DB-05 — Atlas failover behaviour 🟡

**Status:** 🟡 Code done; the failover test needs a deployed environment.

**In place:**
- **Startup retries.** Every service's startup (`prepare()` → `common.index_builds.prepare_database`) retries the collection step on a connection or "not primary" error (`ConnectionFailure`, which covers `NotPrimaryError`, `AutoReconnect` and `ServerSelectionTimeoutError`, plus the stepping-down server codes and the `RetryableWriteError` label). It waits 1, 2, 4, 8 and 16 s, about 60 s, inside the task's health-check allowance (about 150 s) and the load balancer's 90 s grace, so a task starting during an election doesn't crash-loop. Any other error stops it at once, and a failed startup exits 1 (`common.serve`).
- **Writes.** Deletes run in transactions and are re-run by events. pymongo retries a single write once; a request in flight during an election can fail.
- **Runbook.** `docs/infra-operations.md` ("MongoDB indexes: built once per release") has the expected behaviour and the release step: run Atlas *Test Failover* on stg while the services run (also in `docs/stg-first-deploy.md`).
- **Tests:** an election ridden out (three "not primary" errors, then ready), the 60 s limit, a non-transient error raised at once, which errors count as transient, and `prepare_database` retrying its collection step.

**Left:** run the stg Test Failover.

**Acceptance criteria:** During an Atlas test failover in stg, the API stays up (brief errors are acceptable), no job transitions are lost, and workers recover without restart loops.

---

### JOB-01 — Job lease and fencing 🟠

**Status:** ✅ Done. The lease is 10 minutes (`STALE_CLAIM_AFTER`), fenced by `claim_id` (`claim_filter`, `claim_next` in `backend/common/generation/jobs.py`). A worker that loses its claim stops, and a cancelled job's `failed` state can't be overwritten by a late worker.

---

### JOB-02 — Job retries and failed jobs 🟠

**Status:** ✅ Done.
- **Retries.** Attempts are counted at claim time, `exhausted()` stops retries, and failed jobs are kept 7 days by TTL (`backend/common/generation/jobs.py`). The SDKs' own retries are off (`backend/common/generation/llm.py`), so a job makes at most one provider call per attempt (plus JOB-04's fallback).
- **Failed-jobs alarm.** Every job a worker gives up on logs `<circle>.job … outcome=failed`. A log metric filter per generating worker (`FailedJobs`, `infra-live-backend/terraform/cloudwatch.tf`) counts them, and `failed_jobs` alarms on more than 2 in 15 minutes (stg, prod).

---

### JOB-03 — LLM cost controls on the job path 🟠

**Status:** ✅ Done.
- **Limits.** The hourly per-user limit applies at job start; prompts are built on the server; the client can't choose a provider; every provider is capped at 4,096 output tokens.
- **Token metrics.** Each `llm_call` log line carries a top-level `llm_call` field (circle, provider, model, tokens, outcome). Log metric filters sum `LlmInputTokens` and `LlmOutputTokens` per circle in every environment.
- **Spend alarm.** `llm_tokens` alarms when all circles together pass `llm_tokens_alarm_per_hour` (default 5M) in an hour (stg, prod).
- **Kill switch.** An SSM parameter per backend stack, `/<app>/<env>/backend/<region>/llm_generation_enabled` (`infra-live-backend/terraform/generation_switch.tf`, read by `backend/common/generation/switch.py` about once a minute). Setting it to `false` pauses generation with no deploy: new starts get `503 generation_paused`, and workers stop claiming. Terraform never resets it. Runbook: `docs/infra-operations.md` ("Pausing LLM generation (the kill switch)").
- **Tests:** unit tests for the switch, and 503 and paused-worker tests in all four generating services.

---

### JOB-04 — LLM provider fallback 🟡

**Status:** ✅ Done (`backend/common/generation/llm.py`).
- **Fallback.** `LlmClient.invoke` tries every configured provider in `PRIORITY` order (OpenAI, Anthropic, Gemini) until one answers. Each attempt logs its own `llm_call` line with an `attempt` field (2 or more means a fallback). A provider asked for by name gets no fallback.
- **Breaker.** A provider whose call errored or timed out is skipped for `BREAKER_SECONDS` (60 s, per task). An unusable answer (empty, cut off, not JSON) falls back too but doesn't trip it. If every breaker is open, all providers are tried in order.
- **Gemini** runs on the async `google-genai` SDK, so it uses no threads and a timed-out call is cancelled.
- **Tests:** an OpenAI 503 answered by Anthropic, then OpenAI skipped until the breaker closes; a bad answer falling back without tripping it; every provider failing; no fallback when one is named.
- **Cost:** a fallback is one more LLM call for that attempt, at most one per configured provider.

---

### JOB-05 — Job-status polling and rate limits 🟡

**Status:** ✅ Done.
- **Server.** The four job-status routes (`GET …/generation/{job_id}` in discover, grow, transform and release) allow 300 polls a minute per user; each poll is one indexed read. `backend/grow/tests/test_grow.py` checks that five jobs polled every 2 s for a minute get no 429, and that a much faster client does.
- **Clients** (`frontend/src/api/polling.ts`, `frontend-app/src/api/polling.ts`, used by `runJob` and discover's `settlePersonality`): polls start at 2 s and slow by half each time, up to 5 s (`slower`). A 429 on a poll waits the longest interval and polls again; any other error fails the generation. Covered by `frontend-app/src/__tests__/polling.test.ts`.

---

### JOB-06 — Idempotent job start 🟡

**Status:** ✅ Done. `start_job` (`backend/common/generation/jobs.py`) takes the target's lock in a transaction, and a duplicate start returns the running job. This holds across tasks, with no `Idempotency-Key` header.

---

### JOB-07 — Worker test coverage 🟢

**Status:** ✅ Done. Each service's worker is inside its 99% coverage gate (`.github/workflows/check.yml` and `check.sh`, `--cov=$SERVICE`), with tests such as `backend/grow/tests/test_grow_worker.py` and `backend/common/tests/test_generation_jobs.py`.

---

### JOB-08 — Region-scoped workers 🟢

**Status:** ⚪ Moot. stg and prod run in one region (ap-south-1, DEC-01), whose workers handle every location, so there is no other region to fail over to. Only dev and sbx have region-scoped workers, with no drain mode, which is accepted there. Revisit with DB-01 Stage 2.

---

### AUTH-01 — Google token verification 🟠

**Status:** ✅ Done (`backend/auth/app/google.py`).

> 🔁 **Cognito plan (not built yet):** replaced. Google is an identity provider on each pool, and Cognito verifies Google's tokens; buddy-app's Google verification goes with the `auth` service. A Pre sign-up trigger links a first Google sign-in to an existing verified account and refuses one with no invited account, since every pool is invite-only ([cognito-auth-plan.md](cognito-auth-plan.md), 4.11).
- **Cache and timeout.** `CachedCertsRequest`, a subclass of google-auth's requests transport, keeps one `requests.Session`, waits at most 5 s for Google, and caches a successful GET for its `Cache-Control: max-age`, capped at a day. `no-store`, `no-cache`, errors and non-GETs aren't cached.
- **Own pool.** `verify_google_token` runs on its own 4-thread pool, so a slow Google can't take the threads bcrypt uses for password logins.
- The `aud`, `iss`, expiry and `email_verified` checks apply.
- **Tests:** `backend/auth/tests/test_auth_google_certs.py` (one fetch per max-age, the 5 s timeout, what isn't cached, the cap, the pool).

---

### AUTH-02 — Refresh-token rotation and reuse detection 🟠

**Status:** ✅ Done (`backend/auth/app/main.py`, `refresh` and `_Claim`).

> 🔁 **Cognito plan (the app clients built in phase 1a, the edge token handler in 2b; the apps move in 2c and 2d):** rotation is replaced by Cognito's refresh-token rotation and revocation, set on each app client. The web app refreshes through the edge token handler (`POST /auth/refresh`, `GetTokensFromRefreshToken`), the mobile app through Amplify ([cognito-auth-plan.md](cognito-auth-plan.md), 4.4 and 5.1). **Reuse detection isn't replaced:** Cognito's documentation describes the old token being invalidated after a grace period, but not the whole family being revoked when an old token is reused, so today's family revocation and the `auth-security-events` alarm go with the `auth` service. On Plus (prod), adaptive authentication and the user activity logs cover sign-in risk. The plan lists this in its section 10 risks; confirm Cognito's behaviour in dev.
- **Atomic claim.** A refresh claims its token with one `findOneAndUpdate` (`rotated_at` null → now). Of refreshes racing on one token, exactly one goes on to mint.
- **One branch per family.** A second refresh within the 30 s window (another tab, or the mobile app retrying after a lost response) retires the first one's successor if it hasn't been used, and gets the new pair; the replaced pair can no longer refresh. If the successor has been used, it gets `409 refresh_superseded`, and its cookies are left alone. Every successor link is conditional, and a refresh that loses it deletes the session it made, so a family never has two sessions that can refresh.
- **Crash recovery.** A claim whose successor isn't recorded within 2 s is taken over by the next refresh; two takeovers can't both win.
- **Reuse.** A reuse after the window revokes the family and logs the account out everywhere. Its log line has `security_event: "refresh_token_reuse"`, counted by a log metric filter on auth (`Superpower/auth` `SecurityEvents`); the `auth-security-events` alarm (stg, prod) fires on any.
- **Clients.** The web app treats a `409` from refresh as "another tab refreshed first" and carries on with the cookies it has. In both apps, the timed silent refresh goes through the same one-at-a-time path as request-triggered ones.
- **Tests:** a second refresh replacing the first's session; six parallel refreshes leaving exactly one refreshable pair (10 repeat runs); a `409` after the successor was used; a stopped claim taken over; a lost link deleting its session; two takeovers with one winner; the reuse's security event. The stack test asserts the filter and alarm.

---

### AUTH-03 — Account lock, unlock and admin audit 🟡

**Status:** ✅ Done (`backend/auth/app/admin.py`). Locking an account revokes its tokens and deletes its sessions (`_apply`, `lock_account`); unlocking (`unlock_account`) keeps `tokens_revoked_at`, so a token issued before the lock stays rejected. Every admin action is audited.

> 🔁 **Cognito plan (not built yet):** replaced. Lock and unlock are the `users.lock` and `users.unlock` one-off tasks (`AdminDisableUser` with `AdminUserGlobalSignOut`, and `AdminEnableUser`), which also record the `locked` status in `users`; CloudTrail records each call with the task role. The admin role, admin routes and admin screens are deleted, and a locked user loses API access within 5 minutes, when their access token expires ([cognito-auth-plan.md](cognito-auth-plan.md), 4.10 and 4.12).

---

### AUTH-04 — Login brute-force protection and bcrypt 🟡

**Status:** ✅ Done.

> 🔁 **Cognito plan (not built yet):** replaced. Passwords never reach buddy-app: Cognito stores them and applies its lockout, in stg and prod each pool has a regional WAF with a rate limit on sign-in and password reset, and on Plus (prod) compromised-credential detection and adaptive authentication apply. The throttle and bcrypt go with the `auth` service ([cognito-auth-plan.md](cognito-auth-plan.md), 3.1 and 6.1).
- **Per-account backoff** (`backend/auth/app/throttle.py`): on top of 5 failures per (email, IP), 10 failures for one email in 15 minutes, from any IPs, slow its logins to one attempt a minute until the window ends. It's a backoff, not a lockout, so nobody can lock the owner out on purpose.
- **Own pool.** bcrypt runs on its own bounded thread pool (`tokens._bcrypt_pool`, 2–4 threads, `backend/auth/app/tokens.py`).
- **72 bytes.** Hashing and checking cut the UTF-8 password at 72 bytes themselves (`BCRYPT_MAX_BYTES`), matching bcrypt 4.x, so existing hashes match and bcrypt 5.x (which raises past 72) won't break login. Registration refuses passwords over 72 bytes; both apps' forms check the same.
- **Tests:** `backend/auth/tests/test_auth_passwords.py` (a long-password hash, a simulated bcrypt 5, bytes versus characters, the pool, the register limit, 20 failures from 20 IPs).

---

### AUTH-05 — Token delivery, cookie scope and Origin check 🟡

**Status:** ✅ Done.

> 🔁 **Cognito plan (built in phase 2b):** the same protections move to the edge. The Lambda@Edge token handler on `/auth/*` (`infra-live-edge/functions/token-handler-lambda.js.tpl`: sign-in, callback, refresh, sign-out) sets the cookies (`__Host-access` for the access token, `__Secure-refresh` with `Path=/auth/`, both HttpOnly and `SameSite=Strict`; `__Host-loc` for the location; locally `access`, `refresh` and `loc`, `backend/common/cookies.py`), so no API returns tokens to a browser. The edge's JWT check reads `__Host-access` (or `Authorization: Bearer`). Both functions apply the same Origin rule as `OriginCheckMiddleware`: a state-changing request with another site's `Origin` (or, without `Origin`, another site's `Sec-Fetch-Site`) is refused with `403 cross_site_request`, and one with neither header, such as the mobile app's, passes ([cognito-auth-plan.md](cognito-auth-plan.md), 5.1 and 5.2). Not built yet: the web app's move to the token handler (phase 2c) and the mobile app's to Amplify (2d). The bullets below describe the `auth` service's cookies before phase 2a.
- **No tokens in a browser's body.** Register, login, Google and refresh return `access_token`/`refresh_token` only to a client that isn't a browser (`common.origin.is_browser_request`: no `Origin` and no `Sec-Fetch-*`, headers a page's script can't remove), which is the mobile app. A browser gets `null`s and the HttpOnly cookies.
- **Host-only, prefixed cookies.** The cookies set no `Domain=`, so other subdomains never receive them. Deployed, their names are `__Host-access_token` and `__Secure-refresh_token` (`backend/common/cookies.py`); browsers accept those only with `Secure` (and, for `__Host-`, `Path=/` and no `Domain`), so a sibling subdomain can't set or overwrite them, and a bare-named cookie it plants is never read. That covers auth, `common.authz` and the Lambda@Edge validator. Locally (`APP_ENV=local`, plain HTTP) the names are bare; outside local, auth refuses to start with `COOKIE_SECURE=false`.
- **Origin check.** Every service's public app (`common.serve`) has `OriginCheckMiddleware`. A `POST`/`PUT`/`PATCH`/`DELETE` carrying the session cookies is refused (`403 cross_site_request`) when its `Origin` isn't in `PUBLIC_ORIGINS`, or, without `Origin`, when `Sec-Fetch-Site` shows another site.
  - A request with neither header can't come from a browser page, so it passes; React Native keeps a cookie jar, so the mobile app may send the cookies too.
  - Cookies are parsed as Starlette parses them, so a malformed cookie planted first can't hide the session cookie.
  - `PUBLIC_ORIGINS` (`https://<cookie_domain>`) is set on every runtime by `services.tf`, and stg and prod refuse to start without it. Local runs (no `PUBLIC_ORIGINS`) don't check.
  - CloudFront's `/api/*` behaviour forwards all viewer headers (AllViewerExceptHostHeader), so `Origin` and `Sec-Fetch-*` reach the services.
- **Tests:** `backend/common/tests/test_origin.py` and `backend/common/tests/test_cookies.py`; `common.authz` reading only the prefixed access cookie when deployed; in auth, a browser login and refresh with no tokens in the body, host-only cookies, the prefixed names with `Secure` and their paths, and a cross-site refresh refused while our own origin's passes; the edge validator's tests for the prefixed names, with a bare-named cookie ignored.

---

### AUTH-06 — Session expiry 🟡

**Status:** ⚪ Moot. Sessions expire through a TTL index on `expires_at` (`backend/auth/app/store.py`), so there is no session-cleanup task to fail or to run per region. The reaper that exists is a different job (stale registrations).

> 🔁 **Cognito plan (not built yet):** stays moot. buddy-app keeps no sessions; the refresh-token lifetime (30 days) is set on each Cognito app client ([cognito-auth-plan.md](cognito-auth-plan.md), 6.1).

---

### AUTH-07 — Fail-fast config validation for stg/prod 🟡

**Status:** ✅ Done. In `stg` and `prod` (`STRICT_ENVS`), a runtime with unsafe settings stops at startup:
- **Every runtime** (`ServiceSettings.unsafe_settings`, `backend/common/settings_base.py`): `REDIS_URL` must be set and use TLS (`rediss://`), `REDIS_USERNAME` must be set (IAM sign-in), `AWS_ENDPOINT_URL` and `AWS_ENDPOINT_URL_S3` must be unset, and `PUBLIC_ORIGINS` must be set.
- **auth** (`AuthSettings.unsafe_settings`): `COOKIE_SECURE` must be true.
- **users** (`UsersSettings.unsafe_settings`): `DELETION_PARTICIPANTS` must name all six services with user data, and `DELETION_LEDGER_BUCKETS` must have a bucket for every region of `USER_POOL_IDS`. `MAIL_FROM` must be set, or inactive accounts would never be warned or deleted.
- **HTTP runtimes only** (`common.serve.unsafe_http_environment`): `BEHIND_PROXY` must be true, and the service's `CONFIGURED_BY` variable must be set (`MONGODB_URI` by default, `JWT_PUBLIC_KEYS` for `shared`, which has no database), so an unconfigured image doesn't answer 503 to everything. Workers have no proxy in front of them and aren't checked for it.

The error is an `UnsafeSettingsError` naming every problem, not a pydantic `ValidationError`, whose message would print part of the settings (the secrets). `common.serve` exits 1 when an app's startup fails. The per-environment JWT key check is APP-02.

> 🔁 **Cognito plan (not built yet):** the checks stay, but some change. `COOKIE_SECURE` goes with the `auth` service (the edge token handler sets the cookies). `DELETION_PARTICIPANTS` has moved to the `users` service, which runs deletion (phase 2a step 3b, done), and stg and prod still refuse to start unless it names every service with data. `shared`'s `CONFIGURED_BY` can't stay `JWT_PUBLIC_KEYS`, which is removed; the Cognito settings (`COGNITO_ISSUERS` and the client IDs) take its place, and stg and prod should refuse to start without them ([cognito-auth-plan.md](cognito-auth-plan.md), 6.1 and section 7).

---

### PRIV-01 — Validation errors and logs carry no submitted values 🟠

**Status:** ✅ Done. Validation errors aren't logged, and a 422 returns only each error's `type`, `loc` and `msg`, never the submitted `input` (so no password or child data) (`backend/common/validation.py`). `common.serve` installs the handler on both apps of every service (`build_servers` in `backend/common/serve.py`), keeping any handler a service sets itself. Tests: `backend/common/tests/test_validation.py`, `backend/common/tests/test_serve.py`.

---

### PRIV-02 — Account and child deletion 🟠

**Status:** ✅ Done. Deletion runs across every service with tombstones and guards: the user's jobs are cancelled (`cancel_jobs`, `backend/common/generation/jobs.py`), S3 objects are deleted, a worker can't recreate a deleted owner's data, and soft-deleted children are purged after 30 days (`backend/common/deletion.py`, `backend/children/worker.py`, `backend/children/app/lifecycle.py`, `backend/transform/app/lifecycle.py`). The e2e account-deletion script checks every store.

---

### PRIV-03 — Children's voice/PII sent to LLM providers out of region 🟡

**Status:** 🟡 Partial: documented; the legal steps are the owner's.

**In place:**
- **Residency matrix.** `docs/data-residency.md` lists each kind of personal data, where it's stored, which processor receives it and in which region, now and with DB-01 Stage 2. stg and prod store every user's data in ap-south-1 (India), one M10 each, served from there only (DEC-01, DEC-02), the owner's deliberate, temporary choice. What leaves India: generation prompts (the child's first name, age, pronouns, onboarding answers, personality and growth-area answers) and voice recordings to OpenAI, Anthropic or Gemini on their global endpoints; redacted WAF logs (us-east-1); backup copies if their copy region is abroad (ap-south-2 keeps them in India).
- **Prompts** are built on the server from stored data (JOB-03); no endpoint accepts a client-built prompt, and no email, address or parent name is sent.
- **Docs.** `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md` and `docs/infra-architecture-multi-region.md` don't claim per-location residency is in effect.

**Left (the owner's, not code):**
- Data processing agreements with zero data retention with the three AI providers.
- The transfer basis and privacy policy for the markets served: DPDP Act for India; GDPR SCCs and a transfer impact assessment for any EU users; COPPA for US children. A qualified review.
- The children's-data rules of each market, beyond the transfer basis: verifiable parental consent under the DPDP Act (children under 18) and COPPA (under 13, for what child view collects from children), LGPD Article 14 for Brazil, and the UK's Age Appropriate Design Code (the United Kingdom is in `eu`). Whether the first-run consent step is enough is the question for the review; the list is in [cognito-auth-plan.md](cognito-auth-plan.md), 15.1.
- In-region AI processing per location (for example Azure OpenAI or Amazon Bedrock in the user's region, with a provider choice per location) waits for per-location storage (DB-01 Stage 2).

**Acceptance criteria:**
- The residency matrix is approved.
- EU users' requests are processed by an in-region or contractually covered provider.
- The ap-south-1 database transfer basis (SCCs + TIA) is documented and the privacy policy updated.

---

### PRIV-04 — Soft-deleted child's data 🟢

**Status:** ✅ Done. A child's soft delete publishes an event, after which the services' copies return 404 on `is_deleted` (`backend/grow/app/access.py`, `backend/children/app/main.py`). This is eventually consistent.

---

### SEC-10 — Assets bucket access from task roles 🟠

**Status:** ✅ Done. Only `shared` can read the assets bucket, and only `s3:GetObject` and `s3:ListBucket` on `app-assets/applications/android/` (`infra-live-backend/terraform/services.tf`). No task role can `PutObject` there.

---

### OBS-04 — Structured logs and request IDs 🟡

**Status:** ✅ Done.
- **Logs.** Every line is JSON with `request_id`, `trace_id` and level, at INFO (`backend/common/logging.py`, `backend/common/telemetry.py`).
- **Access line.** `RequestIdMiddleware`, on every service's public and internal app, writes one line per request (logger `common.access`) with `method`, `path`, `route` (the template), `status`, `latency_ms`, `request_id` and `user`: the first 16 hex characters of the SHA-256 of the signed-in user's id, which `common.authz` records on the request. Successful health checks are left out. A request that raises before responding logs status 500.
- **The request id follows the work.** Internal calls send it. A generation job stores the id of the request that started it (`start_job`), and `claim_next` makes it current, so the worker's lines for that job carry it. An event carries it as a `request_id` SNS attribute and outbox field, like `traceparent`, so message bodies and consumer schemas are unaffected; the consumer makes it current while the handler runs. Audit records use `current_request_id`.
- **Tests:** the access line's fields and route template, the user hash through `common.authz`, quiet health checks, a 500 before any response, the id on a job and its claim, and the id on an event, its outbox row, its attribute and in the consumer's handler.
- **Docs.** `docs/infra-operations.md` ("Finding a request in the logs") has the Logs Insights queries.
- **Left to see:** the lines arriving in CloudWatch, in a deployed environment.

---

## Mobile

### MOB-01 — Prod mobile builds debug-signed and publicly downloadable 🟠

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases. ⬜ Open.

**In place today:**
- `frontend-app/android/app/build.gradle`: the `release` build type uses `signingConfigs.debug` (the committed debug keystore), and `versionCode 1` is hard-coded.
- `.github/workflows/build-android-apk.yml` and `.github/workflows/build-ios-ipa.yml` copy the builds to `app-assets/applications/android/` and `app-assets/applications/ios/` in the assets bucket, which CloudFront serves publicly through the `/app-assets/*` behaviour (`infra-live-edge/terraform/cloudfront.tf`).
- iOS exports with the `ad-hoc` method, which is capped at 100 registered devices.
- The APK prefix is `APK_PREFIX` (with `APK_LATEST`) in `backend/shared/app/main.py`; the `shared` task role's read grant on that prefix is in `infra-live-backend/terraform/services.tf` (SEC-10).

**Risks:**
- Anyone can download the prod builds.
- Anyone can sign a tampered APK with the same key, so users can't tell it from the real one.
- Updates can't be published properly (`versionCode 1`).
- iOS ad-hoc distribution doesn't scale.

**Fix:**
1. **Android:** generate a real upload keystore and store it as base64 in GitHub secrets with its passwords. Write it to `$RUNNER_TEMP` and delete it after the build. Wire `signingConfigs.release` from env vars. Derive `versionCode` from `github.run_number` or a tag. Distribute via **Play Console** (internal testing → production), using Play App Signing. Build with `bundleRelease` (an **.aab**), since Play requires App Bundles for new apps.
2. **iOS:** distribute via **TestFlight/App Store** (`app-store` export method + App Store Connect API key).
3. Take prod builds off the public `/app-assets/` path. If side-loading is needed for dev, use a private bucket with presigned URLs. Change `APK_PREFIX` (`backend/shared/app/main.py`) and SEC-10's prefix condition together.
4. Delete the decoded p12 and provisioning-profile files in the iOS "Clean up keychain" step (`build-ios-ipa.yml`), which deletes only the keychain. Low risk on hosted runners, but tidy.

**Acceptance criteria:**
- The release APK is signed with a non-debug key (`apksigner verify --print-certs`).
- No `.apk`/`.ipa` is reachable via CloudFront.
- `versionCode` increments per build.

---

## Disaster recovery & destroy safety

### DR-01 — Prod can be destroyed quickly and unrecoverably 🔴

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases. ⬜ Open.

**In place today:**
- A prod `destroy` needs the typed input `confirm = destroy prod`. `check_destroy_confirmation` (`scripts/workflow-inputs.sh`, tested in `scripts/workflow-inputs.test.sh`) runs in the first job of `terraform-live-backend.yml`, `terraform-live-edge.yml` and `terraform-live-frontend.yml` (the `validate` job, which has no `environment:`), and in `terraform-live-all.yml` before anything is removed; `terraform-live-all.yml` passes `confirm` to the workflows it calls. `plan-destroy` needs no confirmation.
- The scheduler never targets prod: it accepts only dev, sbx and stg, and builds every dispatch from its own stack (`infra-live-scheduler/terraform/variables.tf`, `infra-live-scheduler/lambda/dispatcher.py`; SEC-03).

**Still open:**
- No `prevent_destroy` anywhere; CloudFront, WAF and Route 53 are unprotected.
- `recovery_window_in_days = 0` on the backend secret (`infra-live-backend/terraform/secrets.tf`) and the scheduler secret (`infra-live-scheduler/terraform/secrets.tf`), in every environment.
- ECR is one repository per service with `force_delete = true` (`infra-live-backend/terraform/ecr.tf`), so prod images are lost on destroy.
- ALB deletion protection is off (`modules/alb/main.tf`, checkov `CKV_AWS_150` skipped).
- No environment-level control on the destroy path beyond the typed confirmation.
- No Atlas backup, restore or termination-protection setup on the stg and prod M10 clusters.

**Fix:**
1. Make protection settings environment-aware:
   - `recovery_window_in_days = var.environment == "prod" ? 30 : 0`
   - `force_delete = var.environment != "prod"`
   - `enable_deletion_protection = var.environment == "prod"` on the ALB
2. `prevent_destroy` can't be conditional. For prod-critical resources (ECR, the secret, the CloudFront distribution, Route 53 records, ElastiCache), either use a prod-only wrapper module or rely on (1) + (3).
3. Block prod destroy at the **environment** level, not only in YAML: a separate `prod-destroy` GitHub Environment (branch rule `main`), used only by the destroy path.
   - Keep the guard in a **separate first job without `environment:`**, so it runs before any job receives prod secrets, in each **called** workflow as well as `terraform-live-all`.
   - The `prod-destroy` environment needs its own copy of every prod secret, and an OIDC trust entry for `environment:prod-destroy`.
   - Select it with an expression, e.g. `environment: ${{ inputs.action == 'destroy' && format('{0}-destroy', inputs.environment) || inputs.environment }}`.
4. Document DR: ECR re-population (promotion from stg, or ECR replication), the Secrets Manager source of truth, and RTO/RPO targets.
5. **Database backups are an action item, not a documentation task.** M0 (dev and sbx, by design) has **no cloud backup and no point-in-time recovery**. On the stg and prod M10 clusters (DB-01 Stage 1):
   - enable **continuous Cloud Backup (PITR)**;
   - copy snapshots to a **second region**;
   - test a restore;
   - document the **"ap-south-1 is down"** scenario. While the DB is single-region, that is a **full outage**: recovery means restoring the latest snapshot/PITR into a new cluster in another region, re-pointing `MONGODB_URI`, and re-routing the edge. Record the resulting RTO/RPO, and decide whether that's acceptable until DB-01 Stage 2;
   - enable Atlas **termination protection** on the M10/M20 cluster.

⚠️ **Pitfall:** `workflow_dispatch` runs the workflow file **from the selected branch**, so a guard step alone can be deleted on a feature branch. Environment rules (CI-01) and the OIDC trust (SEC-04) are the real controls.

**Acceptance criteria:**
- A prod destroy outside the `prod-destroy` environment, or without the `confirm` input, is refused by the guard job before any AWS call.
- If forced, a prod `apply -destroy` fails on ALB deletion protection, and on the ECR repo while images exist (`force_delete = false`). Neither affects `plan`; only `prevent_destroy` fails at plan time.
- The prod secret has a 30-day recovery window.
- Atlas: continuous PITR is enabled, termination protection is on, and a test restore into another region is documented with measured RTO/RPO.

---

### DR-02 — Account-wide services and NAT EIPs ⚪ 🟡

> ⚪ **Moot** by the account model.

Each environment has its own AWS account (`docs/environments.md`, section 1), so GuardDuty and CloudTrail belong to the one environment they're applied and destroyed with, and destroying one environment never affects another; while an environment is destroyed, the account's CloudTrail Event history (90 days of management events) still records activity. The NAT Elastic IPs are per environment: stg and prod reach Atlas through PrivateLink (DEC-02) and don't need them, and in dev and sbx the owner adds them to the Atlas IP access list by hand after each apply (`docs/infra-operations.md`, "After every apply of an environment"). Sharing an account stays possible, with the one-GuardDuty rule in `docs/environments.md` section 5.

---

## Observability

### OBS-01 — Alerting and edge/Valkey monitoring 🟠

> 🟡 **Partial.** The code is in place; the acceptance checks need a deployed environment. Alerting is AWS-only: email through SNS, with an optional push to the AWS Console Mobile App and no third-party paging, by the owner's choice.

**In place today:**
- **Topics:** every alert topic is `modules/alerts-topic` (an SNS topic with its own customer-managed KMS key, L11), emailing `OPS_EMAIL`.
- **stg and prod alert:** `enable_ops_email` and `enable_all_alarms` are on in both (`infra-live-backend/terraform/tfvars/stg.tfvars`, `prod.tfvars`).
- **ALB 5xx rate:** `alb_5xx` (`infra-live-backend/terraform/cloudwatch.tf`) is the services' 5xx plus the load balancer's own (`HTTPCode_ELB_5XX_Count`) as a share of requests, over 5% for 3 of 5 minutes. Minutes under 20 requests count as 0, and `FILL` covers minutes with no 5xx data.
- **Slow responses:** `alb_slow` fires on p95 `TargetResponseTime` over 3 s for 3 of 5 minutes.
- **Healthy hosts (fix 4):** `alb_healthy_hosts` fires under half the service's `min_capacity`, at least 1 (`local.alb_healthy_hosts_threshold`): auth (minimum 3 in prod) alarms at 1 healthy task, not only at none.
- **Valkey:** `valkey` alarms (where `enable_all_alarms`) on engine CPU over 80%, memory over 80%, and any evictions, each across every node. Where there's a replica (prod), `ReplicationLag` over 10 s for 3 of 5 minutes, the largest over every node, since only replicas publish it and the replica changes after a failover (fix 6).
- **Edge** (`infra-live-edge/terraform/alarms.tf`, `enable_alarms`, stg and prod): an alert topic in us-east-1 and a `cloudfront_5xx` alarm on the distribution's `5xxErrorRate` over 5%. That's a free default metric, and it covers Lambda@Edge failures, since they reach viewers as 5xx.
- **API canary per region (fix 8):** `infra-live-backend/terraform/canary.tf` (`enable_api_canary`, stg and prod) runs a CloudWatch Synthetics canary (`infra-live-backend/canary/api_health.js`, `syn-nodejs-puppeteer-19.0`) every 5 minutes. It calls the region's ALB by its internal name with the `X-Origin-Verify` header and alarms (`api-canary`) after two failed or missing runs. The secret is a SecureString SSM parameter read at run time, never in the canary's environment, and headers are kept out of the run's artifacts (under `canary/` in the regional logging bucket). The canary runs in the private subnets; its calls reach the ALB from the NAT IPs, which get an ingress rule of their own (the ALB still takes the internet only from CloudFront, and every request still needs the header). About $10.50 a month per region.
- **CloudFront access logs (fix 2):** `infra-live-edge/terraform/cloudfront_logging.tf` (`enable_cloudfront_logging`, prod): standard logging v2, JSON, to the global logging bucket under `cloudfront-logs/`, deleted after `cloudfront_log_retention_days` (90). Cookie logging stays off, so the session cookies aren't in them.
- **Log retention (fix 7):** `infra-live-edge/terraform/log_retention.tf` runs `infra-live-edge/lambda/log_retention.py` once a day. It goes through every enabled region and gives the Lambda@Edge groups (`/aws/lambda/us-east-1.<fn>`) and the canary's (`/aws/lambda/cwsyn-api-health-<env>-*`), which AWS creates with no retention, the environment's `log_retention_days`. A failed run alarms (`log-retention-failed`, where `enable_alarms`).
- **Dependency signal (fix 9):** each service's `/health` stays shallow (it doesn't check Mongo or Valkey, so a blip can't make the ALB replace every task at once). Instead every runtime but the collector runs `backend/common/dependencies.py` in the background: once a minute it pings Mongo (`ping`) and Valkey (`PING`) with a 5 s limit and logs a line with a top-level `dependency_unreachable` field for each one it can't reach. `aws_cloudwatch_log_metric_filter.dependency_unreachable` counts them from every runtime into `DependencyUnreachable` (`Superpower/dependencies`, by `Dependency`), and `mongo-unreachable` / `valkey-unreachable` alarm on two 5-minute periods in a row (stg, prod). The log stream names the task. About $0.80 a month per region (two metrics, two alarms).
- **Push:** with `ALARM_PUSH_DEVICE_ARNS` set (edge, a JSON list of Console Mobile App device ARNs), AWS User Notifications pushes every alarm going into ALARM, in us-east-1 and each backend region, to those devices (`alarms.tf`, no charge). On-call paging would need Incident Manager, which may not be open to new accounts.
- **Checked:** stack and per-environment `terraform test` assertions for every alarm above and the canary, logging, sweeper and push wiring; `node --test` for the canary script and the Python tests for the sweeper (`./check.sh scripts`, CI's `lambda-edge-test`).

**Still open:**
- The acceptance checks below, in a deployed stg (then prod).

⚠️ **Pitfalls:**
- `Region=Global` applies to `AWS/CloudFront`, not `AWS/Lambda`. Lambda@Edge's `AWS/Lambda` metrics are per region, under the function name `us-east-1.<fn>`.
- Route 53 health checks can't send custom headers, so they'd get the ALB's 403: that's why the canary is Synthetics.
- The canary's name (`api-health-<env>`) appears in both stacks (the backend's `canary.tf`, the edge sweeper's prefixes): rename both together.
- On destroy, the canary's network interfaces (it runs in the VPC) are released up to ~20+ minutes after it's gone, and the security group and subnets can't be deleted until then. The provider waits for them; the canary's security group and the private subnets (`modules/network`) wait up to 40 minutes instead of the default 15 and 20, inside the backend job's 60.
- `aws_synthetics_canary` has no `source_code_hash`, so its zip's file name carries the source's hash; a code change is a new path, which Terraform sees.
- The notification hub is account-wide. If one was made by hand in us-east-1, the first apply with `ALARM_PUSH_DEVICE_ARNS` fails creating it: delete or import it.

**Acceptance criteria:**
- A test alarm email arrives in stg (and a push, if a device is listed).
- Edge, Valkey, latency, canary and dependency alarms exist; the canary's runs pass in stg, and stopping Valkey on the local stack logs `dependency_unreachable=valkey` from every runtime within a minute or two.
- No log group has unlimited retention (after the sweeper's first run).

---

### OBS-02 — Stuck and waiting job alarms 🟡

> ✅ **Done.**

- **Stuck jobs:** `processing_stuck` (`infra-live-backend/terraform/cloudwatch.tf`) fires on `OldestRunningJobAgeSeconds` over 600 s.
- **Due jobs only:** `pending_count` counts only due jobs (not ones waiting out a retry delay), so retries don't scale workers out.
- **Waiting jobs:** each circle's leader publishes `OldestPendingJobAgeSeconds` (the longest a due job has waited, since it was made or its retry came due), with a `jobs-waiting` alarm (`pending_age`) over 300 s for 3 of 5 minutes (stg, prod).
- Every task in a region emits the same region-wide value, so the alarms and the step policy use Average/Maximum, never Sum.
- **Checked:** tests in `backend/common`; on the local stack, all four circles publish it.

---

### OBS-03 — Dead-worker and no-task alarms 🟡

> ✅ **Done.**

- **Job metrics:** one leader per region emits the job metrics, and `pending_jobs_missing` breaches when they stop.
- **Health checks:** workers have a heartbeat health check (APP-06), so ECS replaces a hung one.
- **No running tasks:** a `no_tasks` alarm for every runtime (HTTP services, workers, the collector) fires when it has had no running task for 3 minutes. It uses the free `AWS/ECS` CPU metric with missing data as breaching, since ECS publishes it only while a task runs, so it doesn't need Container Insights (on only in prod).

---

## Networking

### NET-01 — VPC CIDRs per environment and region 🟠/🟡 (High if DEC-01 = B; Medium until Stage 2 if A)

> ✅ **Done.**

- `vpc_cidrs` in each `infra-live-backend/terraform/tfvars/<env>.tfvars` gives one `/16` per region: dev `10.2–4`, stg `10.12–14`, prod `10.22–24`, sbx `10.32–34`, ap-south-1 first. All three regions are listed even when not deployed, so their blocks are reserved.
- `modules/network/main.tf` (called from `infra-live-backend/terraform/vpc.tf`) derives three public `/24`s (`10.x.1–3.0`) and three private `/20`s (`10.x.16/32/48.0`): about 12,270 private IPs per region against a prod peak of about 520.
- Terraform validates the shape (`10.x.0.0/16`) and uniqueness within an environment; uniqueness across environments follows the numbering plan.
- No Atlas project CIDR is needed: stg and prod reach Atlas through PrivateLink (`infra-live-backend/terraform/atlas.tf`). **Only if cross-region VPC peering is ever chosen**, set the Atlas project's AWS CIDR for ap-south-1 (/21–/24, outside `10.0.0.0/8`, e.g. `192.168.248.0/21`) **before** creating the first dedicated cluster there; it can't be changed afterwards.

---

## Terraform structure & configuration

### TF-01 — Reusable modules and region list 🟠

> ✅ **Done.**

- **Modules** (`modules/README.md`): `modules/network`, `modules/ecs-service`, `modules/alb`, `modules/redis` and `modules/events`, called from `infra-live-backend`, and `modules/alerts-topic`, called from the backend, edge and scheduler stacks. Each stack folder is the root that owns its state, providers and lock file; modules declare provider requirements only. Each module has `terraform test` coverage against a mock provider, `infra-live-backend/terraform/tests/stack.tftest.hcl` checks the wiring, and CI and `check.sh` lint, scan and test `modules/`.
- **Services:** every ECS service is one entry in `local.services` (`infra-live-backend/terraform/services.tf`): 9 HTTP runtimes, 8 workers and an OTel collector, all on `modules/ecs-service`. Its task role, security group, log group, ECS service, scaling and alarms are created with `for_each`, and it's listed in the `ecs_services` SSM parameter. The deploy, restart and promote workflows read that list (`scripts/ecs-services.sh`, tested against a fake aws CLI), so a new service needs no workflow change. The ALB routes to every HTTP service (`modules/alb`: one target group each, every rule requiring `X-Origin-Verify`).
- **Lock files:** a `.terraform.lock.hcl` is committed per stack (linux_amd64, darwin_arm64 and darwin_amd64 hashes), and the four Terraform workflows run `init -lockfile=readonly`.
- **Regions:** `shared/routing.json` is the region list. Every region input (`aws_regions`, `backend_regions`, `target_aws_regions`, `bootstrap_region`) is free text, a comma-separated list, or a JSON array from a caller. Each workflow's first job checks it against `shared/routing.json` and turns it into the JSON array later jobs read (`regions_json` in `scripts/workflow-inputs.sh`, tested in `scripts/workflow-inputs.test.sh`). Terraform's region validations (backend `aws_region` and `vpc_cidrs`, edge `backend_regions`, scheduler `target_aws_regions`) read the same file, and a stack test refuses a region outside it. Allowing a region is one entry in `shared/routing.json`; each environment then adds that region's `vpc_cidrs`, certificate and buckets.
- **Per-region values** are environment **variables** holding JSON maps keyed by region (`ACM_CERTIFICATE_ARNS`, `UPLOADS_BUCKET_NAMES`, `REGIONAL_LOGGING_BUCKET_NAMES`), read with `jq`/`fromJSON`.
- **Edge:** `infra-live-edge` has no per-region providers, origins or bucket lookups; its CSP hosts come from `uploads_bucket_names`.

---

### TF-02 — Task definition `:latest` bootstrap and config drift 🟡

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases. ⬜ Open.

**In place today:**
- The bootstrap task definitions use the service's repository at `:latest` (`infra-live-backend/terraform/ecs.tf`), a tag that's never pushed (the repositories are IMMUTABLE).
- `modules/ecs-service/main.tf` has `ignore_changes = [task_definition, desired_count]`.
- Deploy and promote register a new revision from the family's latest one (`scripts/ecs-services.sh`).
- Restart uses `--force-new-deployment` with the pinned revision, so it refreshes Secrets Manager values only.

**Risks:**
- **Fresh apply, including every scheduled re-create:** services start on the nonexistent `:latest` and fail until a deploy runs.
- Terraform-only changes (env vars, CPU/memory, the ADOT sidecar) create a new revision that nothing rolls out until the next deploy. Restart **does not** pick them up.

**Fix (A recommended):**
- **A:** Terraform owns the task definition. The image tag comes from an SSM parameter written by deploy/promote (`/app/env/backend/region/image_tag`). Drop `task_definition` from `ignore_changes` and keep `desired_count` ignored. A fresh apply works because the parameter holds the last good tag.
- **B:** Add a **"redeploy current image"** mode to `deploy-live-backend.yml` (it always rebuilds from the checked-out ref) and trigger it after `terraform apply` when the task definition changed.

**Acceptance criteria:**
- A fresh environment apply comes up healthy without a separate deploy (if an image exists).
- An env var change reaches running tasks automatically.

---

### TF-03 — Prod sizing and scaling 🟠

> 🟡 **Partial.** The code is done; the stg load test is open.

**In place today:**
- **Sizing** is per tier in `runtime_sizes` (`infra-live-backend/terraform/tfvars/<env>.tfvars`), with desired = min, one uvicorn process per task, and workers at 256–1024 CPU.
- **Deploy surge:** each service sets `deployment_maximum_percent`: 150 where the desired count is 2+, else 200 (one extra task), with the minimum 100% healthy. `modules/ecs-service` refuses a surge that leaves no room for an extra task.
- **Scaling:** HTTP runtimes track ALB requests per target (1000/min), CPU and memory. LLM calls run in workers, so long requests don't skew it.
- **Spot:** workers run on a capacity provider strategy: the first task on demand, then 3 `FARGATE_SPOT` per on-demand one (`worker_spot`; `spot_weight = 0` turns it off).
- **uvicorn:** `backend/common/serve.py` keeps idle connections for `HTTP_KEEP_ALIVE_SECONDS` (the ALB's 60 s idle timeout + 5) and gives in-flight requests 25 s on SIGTERM, inside ECS's 30 s. Proxy trust is off; client-IP logic stays in the app (APP-01).
- **Connection budget:** `mongodb_connection_budget` (required) fails the plan when every Mongo runtime at its peak × (pool 5 + 6 monitoring) exceeds it. stg and prod are on M10, so both budgets are 1050 (70% of M10's 1500). stg's max counts are 5 / 4 / 3 / 5 (76 tasks, 836 connections); prod's are http 7, auth 9, worker 3, generating-worker 4 (93 tasks, 1023 connections).
- **Checked:** the stack test (surge, Spot, keep-alive, the budget and its failure), the `modules/ecs-service` test, `backend/common/tests/test_serve.py`.

**Still open:**
1. **Load test in stg:** confirm the min/max counts and that CPU-based scaling engages, including **bcrypt CPU** in a login storm (about 250 ms per hash at 12 rounds; AUTH-04).
2. **Quotas:** request Fargate vCPU quota for peak × surge in each region and document it.
3. **Raising prod's max counts** goes with a larger Atlas tier (DB-01):
   - With an M10/M20 database, the **DB, not Fargate, is the scaling ceiling**.
   - Raise `max_capacity` only together with the Atlas tier, after a load test, and keep the budget check passing.
   - The DB's CPU (2 vCPU on M10/M20) is likely to saturate before ECS does. Watch Atlas `System CPU` and `Normalized Process CPU`, and add Atlas alerts to the alert email (OBS-01).

⚠️ **Pitfall:** smaller tasks multiply the task count (NET-01's `/20` subnets leave room) and the Mongo connections (DB-02).

**Acceptance criteria:**
- A load test shows CPU-based scaling engaging.
- Quotas are documented per region.
- Desired equals min.
- The max capacities fit the DB-02 budget documented in `docs/infra-operations.md`.

---

### TF-04 — Valkey sizing and eviction policy 🟡

> 🟡 **Partial.** The working-set load test is open.

**In place today:**
- Valkey 8.0 on `cache.t4g.*` nodes: dev/sbx `cache.t4g.micro`, stg `cache.t4g.small`, prod `cache.t4g.medium` × 2 (primary + 1 replica, multi-AZ).
- `engine_version` is a variable (default `"8.0"`, parameter group family derived from it, `create_before_destroy`), and the `infra-live-backend/terraform/elasticache.tf` comment matches the tfvars.
- The `modules/redis` parameter group sets `maxmemory-policy = noeviction`, asserted by `modules/redis/tests/redis.tftest.hcl`. Every key has a TTL (rate-limit counters, LLM limits, leader locks, the `authz:{sub}` cache auth writes at sign-in), so the default `volatile-lru` could evict counters and locks under memory pressure.
- Every runtime except the collector uses Valkey (`infra-live-backend/terraform/services.tf`).

**Still open:** confirm the working set with a load test before moving prod to `cache.r7g.large`. See [Appendix A](#appendix-a--caching-recommendation).

**Acceptance criteria:** the node type is justified by a working-set estimate.

---

### TF-05 — Bucket policies (TLS-only) and manual buckets 🟡

> ✅ **Done.**

- Every Terraform-managed bucket policy ends with `DenyInsecureTransport`: `infra-live-edge/terraform/s3_backend_policy.tf`, `infra-live-edge/terraform/waf_logging.tf`, `infra-live-frontend/terraform/s3_policy.tf` and `infra-live-backend/terraform/s3.tf` (uploads and `regional_logging`).
- The uploads bucket's policy (`aws_s3_bucket_policy.uploads`) has only that statement, since access is the task roles' IAM. It's removed with the environment, like the uploads CORS and lifecycle rules, while the bucket and its photos stay; the stack test asserts it.
- Each bucket has **one** owning stack (`docs/environments.md` §5): assets → edge, uploads → backend, SPA → frontend, global logging → edge.
- **The buckets are outside Terraform state, by the owner's choice.** They're created by hand and outlive the environment (uploads and logs must survive a destroy, as the Atlas data does), so an environment stack owning them would delete them, or fail on a non-empty bucket, at every destroy. `aws_s3_bucket_policy` replaces any statements added to them by hand.

---

### TF-06 — Cross-stack SSM order checks 🟡

> ✅ **Done.**

The chain is backend → SSM → edge → SSM → frontend (`infra-live-edge/terraform/ssm_read.tf`, `infra-live-frontend/terraform/ssm_read.tf`). `terraform-live-edge.yml` and `terraform-live-frontend.yml` check the SSM parameters first and fail with "Ensure infra-live-… has been applied". `terraform-live-all.yml` runs the stacks in order, and the order is in `docs/infra-operations.md`.

---

## WAF

### WAF-01 — Body-size and rate rules 🟠

> 🟡 **Partial.** The body rule and the scoped rate rule are in place; the rest is ⏸ Deferred (owner's decision).

**In place today** (`infra-live-edge/terraform/waf.tf`, stg and prod; `enable_waf = false` in dev and sbx):
- Rules: geo block (priority 5), Core Rule Set (10), `BodySizeLimit` (15), KnownBadInputs (20), IpReputation (30), `RateLimitPerIP` (40).
- The Core Rule Set's `SizeRestrictions_BODY` is overridden to `count`.
- `BodySizeLimit` blocks a body over 8 KB with a 413 `body_too_large`, the services' own answer. Anything past CloudFront's 16 KB inspection window counts as over (`oversize_handling = MATCH`).
- Four routes are exempt (`local.large_body_paths`, an anchored regex on the URI path), each capped by its service instead (APP-09):

  | Route | Max body accepted by the service |
  |---|---|
  | `POST /api/v1/speech/transcriptions` (multipart) | 10 MB recording plus 512 KB (shared's `MAX_BODY_BYTES`) |
  | `PUT /api/v1/children/{id}/onboarding` | about 11 KB |
  | `PATCH /api/v1/children/{id}/transform` | 64 KB (transform's `MAX_BYTES`) |
  | `PUT /api/v1/children/{id}/growth-areas/{area_id}` | 64 KB (grow's `MAX_AREA_BYTES`) |
  | All others | under 8 KB; every service refuses a body over 1 MiB (`backend/common/body_limit.py`) |

  The regex matches only those four routes in `backend/openapi/*.json`; routes under them (`…/generation`, `…/photos/presign`) keep the 8 KB limit. A new route whose bodies pass 8 KB has to be added to `local.large_body_paths`, and dev and sbx have no WAF, so a miss shows only in stg and prod.
- `RateLimitPerIP` counts only requests whose path starts with `/api/` (`scope_down_statement`), with a limit of 3,000 per 5 minutes per IP (`local.api_rate_limit_per_5_minutes`). The web app's own files don't count, so many people behind one address (a carrier's shared IPs, an office) aren't blocked for loading the site. The services' per-route limits are the finer check.

**Still open:**
- The acceptance check (a 5 MB recording through stg CloudFront), which needs a stg apply.
- Watching the CRS `*_BODY` rules' counts on `speech/transcriptions`, since they still inspect the first 16 KB of a recording.

**⏸ Deferred (owner's decision):** fixes 2–4.
2. A variable to deploy new rule groups in `count` mode (today every rule group blocks immediately).
3. A strict rule on `/api/v1/auth/(login|register|google|refresh)`, e.g. 20–50 per 5 minutes, using **custom keys** (IP + JA3 fingerprint; check whether JA4 is available as a rate-based key). The services already limit these per IP and per account (AUTH-04).
4. Add `AWSManagedRulesAnonymousIpList`, and consider Bot Control / ATP (paid). The SQLi rule set adds little against MongoDB. Pin `version` on every managed group (none is pinned).

⚠️ **Pitfalls:**
- Don't aggregate on `X-Forwarded-For`. On a CloudFront web ACL, WAF already sees the real client IP, and XFF is client-spoofable.
- WAF can't enforce limits past its inspection window (16 KB by default, up to 64 KB at an extra per-request charge); the services enforce the real caps.
- Capacity: CRS 700 + KBI 200 + IPRep 25 + AnonIP 50 + rate/custom rules is about 1,000 WCU, under the 1,500 included.

**Acceptance criteria:**
- A 5 MB audio upload succeeds through stg CloudFront.
- Auth endpoints have their own limit.
- New rules can ship in count mode.

---

## Scheduler

### SCH-01 — Dispatcher retries, timeout and alarm 🟡

> 🟡 **Partial.** The code is done (fix 5 is SEC-03, done); the acceptance check needs an applied environment.

**In place today:**
- **Timeout:** `infra-live-scheduler/lambda/dispatcher.py` calls GitHub with `timeout=GITHUB_TIMEOUT_SECONDS` (10 s, inside the function's 30 s).
- **No async retries:** `aws_lambda_function_event_invoke_config.dispatcher` (`infra-live-scheduler/terraform/lambda.tf`) sets `maximum_retry_attempts = 0` and `maximum_event_age_in_seconds = 300`, so a failed or timed-out invocation never runs again and can't start a second apply or destroy (the reason given for the CKV_AWS_116 skip). The schedule's own retry policy covers only delivery to Lambda.
- **Alerts:** where `enable_alarms` (stg; the scheduler can't run for prod), a `<app>-scheduler-alerts-<env>` topic (`modules/alerts-topic`) emails `OPS_EMAIL` (`infra-live-scheduler/terraform/alarms.tf`). The `scheduler-dispatch-failed` alarm fires on any `AWS/Lambda` `Errors` of the function, and the `on_failure` destination publishes the failed invocation (the schedule's event and the error) to the same topic through a `sns:Publish` grant on the function's role. The workflow passes `TF_VAR_ops_email` from the `OPS_EMAIL` variable.
- **Duplicate check:** before dispatching, the function lists the workflow's `workflow_dispatch` runs from the last 60 minutes and skips if one has this dispatch's title, which is `terraform-live-all.yml`'s `run-name` (action, environment, regions). If the runs can't be listed, it dispatches anyway: a missed start or stop is worse than a duplicate, which the workflow's concurrency group runs one after the other.
- **Logs:** the function logs to a Terraform-managed group with 30-day retention, `/<app>/<env>/scheduler/github-dispatcher` (through `logging_config`), not Lambda's default `/aws/lambda/…` name, which Lambda creates itself and which would clash on apply. The role can write only to that group.
- **Checked:** `infra-live-scheduler/lambda/test_dispatcher.py` (standard library only, run by `check.sh` and `check.yml`) covers the request, the timeout, GitHub errors and timeouts failing the invocation, a duplicate skipped, other runs not counted, a failed list still dispatching, an event without the title inputs, and the title matching the run-name. `terraform validate` and tflint pass for the stack.

**Still open:** the acceptance check, which needs an applied environment.

**Acceptance criteria:** A simulated timeout after a successful dispatch produces exactly one workflow run and one alert.

---

## GitHub Actions / pipelines

### CI-01 — Path to prod 🔴

🟡 Partial. The `main`-only branch rule is ⏸ Deferred (owner's decision).

In place: every way into prod goes through stg.
- **Application code:** only `promote-live-backend` and `promote-live-frontend` reach prod, from stg (CI-03); the deploy workflows refuse prod.
- **Infrastructure:** a prod `apply` of `terraform-live-backend`, `-edge` or `-frontend`, alone or through `terraform-live-all`, first checks that the same commit had a successful stg apply of that stack (alone or in a full-stack run), and refuses otherwise. The check is `check_stg_first` in `scripts/workflow-inputs.sh`, in each workflow's `validate` job, before any prod credentials; it reads this repo's run history (`actions: read`), so it needs no access to stg's AWS account. Tests: `scripts/workflow-inputs.test.sh`. A prod `plan` or `destroy` isn't checked.
- **Scheduler:** there is no prod scheduler (SEC-03).
- **Not code changes:** `restart-live-backend` (same images) and `rollback-live-frontend` (an earlier prod release).
- **Mobile builds:** the first `validate` job of `build-android-apk` and `build-ios-ipa` refuses prod unless the run is on the default branch.

Open:
- No workflow restricts the ref, and there is no CODEOWNERS file, so a commit applied to stg from a feature branch can follow to prod (⏸ the branch rule).
- A prod mobile build doesn't need a stg build of the same commit first (release signing is MOB-01, ⏸ deferred).

**Fix (the branch rule):**
1. Repo settings → Environments → `prod` (and `stg`): deployment branches = `main` (and/or `v*` tags).
2. OIDC trust scoped to `environment:prod` (SEC-04). Together with (1), this ties AWS access to the ref.
3. Optional in-YAML guard: a separate first job without `environment:` that checks `GITHUB_REF`, so it runs before any prod secrets are issued. Defence in depth only, since it can be deleted on a branch.
4. `promote-live-frontend` checks out a SHA from SSM, not `GITHUB_REF`, so a ref guard does nothing there; CI-10 covers it.
5. Document the settings in `docs/ci-cd.md`.
6. Check the GitHub plan: in private repos, deployment-branch rules need GitHub Pro/Team/Enterprise (*uncertain*; verify for this org).

⚠️ **Pitfall:** `workflow_dispatch` runs the YAML from the chosen branch, so in-workflow guards alone are not a control.

**Acceptance criteria:** GitHub refuses a prod job dispatched from a non-main branch (environment rule) before the job starts.

---

### CI-02 — Plan and apply in one job; scheduler applies with no plan 🔴

⬜ Open · ⏸ Deferred (owner's decision).

- In `terraform-live-backend`, `-edge` and `-frontend`, plan and apply run in the same job with the same `ROLE_ARN` (write/admin); the apply uses the saved `tfplan.bin`.
- `terraform-live-scheduler` applies with no saved plan (`terraform apply -auto-approve`, `terraform-live-scheduler.yml:282`), and destroys with `apply -destroy -auto-approve` (`:316`); it produces a plan only when the action is `plan`.
- `check.yml` never runs `terraform plan`, so a PR shows no plan.
- If an environment gets required reviewers, approval happens before the plan exists; in `terraform-live-all` each called job has its own `environment:`, so one run would ask several times.

**Fix:**
1. Two jobs per stack:
   - `plan`: in a separate `prod-plan` environment (branch-restricted to `main`, no reviewers), with a plan role trusted for `environment:prod-plan`. Uploads the **encrypted** binary plan (it contains secrets; e.g. `age` with a key in secrets) plus the text summary.
     - The plan needs the environment's secrets (`ROLE_ARN`, `TF_VAR_*`), which only an environment-bound job can read, so "no environment" doesn't work.
     - With `use_lockfile = true`, the read-only plan role still needs `s3:PutObject`/`s3:DeleteObject` on `<state-key>.tflock`.
   - `apply`: `environment: prod`, `needs: plan`. Shows the summary, downloads the plan and applies that exact plan. Alternatively, re-plan in the apply job and fail if `terraform show -json` differs from the reviewed one.
2. Give the scheduler workflow the same plan → apply flow.
3. Add a `terraform-plan-pr.yml` workflow: on `pull_request` touching `infra-live-*/**`, plan dev (optionally stg/prod with a read-only role) and post a PR comment.
4. Separate OIDC roles: a plan role (read-only + state read + lockfile write) and an apply role trusted only for `environment:<env>` (SEC-04). A `pull_request` job's OIDC `sub` is `repo:<org>/buddy-app:pull_request`, so the dev plan role for PR plans may trust that subject. Fork PRs get no OIDC token and no secrets.
5. Structure `terraform-live-all` as plan-all → one gate → apply jobs, so a prod run is reviewed once, after every plan is shown.

**Acceptance criteria:**
- A prod apply applies the plan that was shown.
- Every infra PR gets a plan comment.
- The scheduler never applies without a saved plan.

---

### CI-03 — Image build, scan, signing and promotion 🟠

✅ Done.
- **No fresh build reaches prod.** `deploy-live-backend` and `deploy-live-frontend` don't offer `prod`, and their `validate` job refuses it through `workflow_call` too (`check_deploy_environment` in `scripts/workflow-inputs.sh`). For prod, `terraform-live-all` applies infrastructure only; its `prod-deploy-skipped` job says so in the run. The scheduler can never start prod (`infra-live-scheduler/terraform/variables.tf`).
- **The pushed image is the scanned image.** Each build in `deploy-live-backend` is scanned by Trivy (a fixable HIGH/CRITICAL fails; `.trivyignore` as in `check.yml`) before any push, and gets a `<tag>-scanned` ECR tag on the same digest. A re-run that finds the tag already pushed scans that image before marking it. Promote exports only marked images and marks the copy in the target.
- **Signed and verified.** Each pushed image is signed with cosign keyless (GitHub OIDC; `scripts/install-cosign.sh`, checksum-pinned) and carries its CycloneDX SBOM as a signed attestation. Deploy and promote check the signature against this repo's `deploy-live-backend.yml` identity before each rollout (`verify_signature` in `scripts/ecs-services.sh`) and register task definitions as `<repo>@<digest>`. Promote copies the signature and attestation with the image (`copy_signatures`). An ECR lifecycle rule keeps 60 `sha256-*` items apart from the 30 tagged releases.
- **Reproducible base.** `backend/Dockerfile` builds both stages from a digest-pinned `python:3.13-slim-trixie` with no `apt-get upgrade`; Dependabot bumps the tag and digest weekly (`.github/dependabot.yml`). **Exception:** the final stage pins one Debian package upgrade, `libzstd1=1.5.7+dfsg-1+deb13u1` (CVE-2026-124851), until a base digest includes it; if Debian supersedes the version first, the build fails at that step and the pin is moved.
- **By design:** `promote-live-frontend` rebuilds for the target, because `VITE_*` values are baked into the bundle, but only from a commit already deployed to stg (CI-10). SLSA build provenance isn't used; the SBOM attestation covers the image contents.
- **Tests:** `scripts/ecs-services.test.sh` (scan marker, signing, verification, attestation, copying, an unsigned promote) and `scripts/workflow-inputs.test.sh` (the prod refusal). The first real signature happens at the first dev or stg deploy.

---

### CI-04 — Action, binary and image pinning 🟠

✅ Done.
- **Actions:** every third-party `uses:` in `.github/workflows/` names a full commit SHA with the version as a comment. `grep -nE 'uses: [^.][^@ ]*@' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40}([[:space:]]|$)'` prints nothing.
- **Downloads:** `check.yml` checks every downloaded binary (gitleaks, Dockle, Nuclei) against a pinned SHA-256 before running it, and `promote-live-backend.yml` does the same for crane. Release downloads in both use `curl --retry 5 --retry-all-errors --retry-delay 10`; `scripts/install-cosign.sh` downloads cosign without a retry.
- **Gradle:** the Android wrapper pins `distributionSha256Sum` (`frontend-app/android/gradle/wrapper/gradle-wrapper.properties`).
- **Images:** every image is `tag@sha256:…`: the backend base (CI-03), the frontend's `node` and `nginx`, docker-compose's `mongo`, `valkey`, `moto` and gateway `nginx`, CI's `mongo` (`scripts/ci-start-mongo.sh`) and `valkey` service containers, and the OpenTelemetry collector ECS runs (`otel_collector_image`).
- **Dependabot:** `.github/dependabot.yml` opens grouped weekly PRs for actions, pip (one PR across every backend requirements file), npm (web and mobile), the Dockerfiles and docker-compose, plus monthly Terraform providers. It ignores `buddy-common`, which is built from this repo. The CI image copies and the collector have no ecosystem, so the file says to move them with the compose PR.
- Permissions stay minimal per job; `check.yml` sets top-level `permissions: contents: read`. The repo setting that requires SHA-pinned actions is optional.

---

### CI-05 — All regions deployed at once; no canary/bake 🟠

⬜ Open · ⏸ Deferred (owner's decision).

`deploy-live-backend`, `promote-live-backend` and `restart-live-backend` roll out every region in one `matrix.aws_region` with `fail-fast: false`, so a bad release that passes health checks reaches every region together. `modules/ecs-service/main.tf` has no ECS deployment `alarms {}` block.

**Fix:**
1. Waves: first region → bake 10–15 minutes → check that region's alarms (5xx rate, latency, healthy hosts) → next region. Use `max-parallel: 1` **and `fail-fast: true`** plus an alarm-check step, or explicit wave jobs chained with `needs:`. With `fail-fast: false`, a failed first-region leg doesn't stop the second.
   - stg and prod are served from ap-south-1 only (DEC-01 = A), so waves apply to multi-region environments; prod relies on ECS deployment alarms (#2).
2. Wire ECS deployment alarms (`aws_ecs_service.alarms { alarm_names, enable, rollback }`) so ECS itself rolls back on CloudWatch alarms.
3. Consider ECS blue/green (CodeDeploy, or ECS native blue/green) for the API, with 10% → 100% traffic shifting.

**Acceptance criteria:** A rollout stops after the first region when its alarms fire.

---

### CI-06 — ECS rollout scripts 🟡

✅ Done. `scripts/ecs-services.sh` (`register_with_image`, `wait_stable`, `roll_out`, `deploy_image`) is the one implementation of task-definition registration and the rollout wait; deploy, promote and restart use it, and `scripts/ecs-services.test.sh` tests it in `check.sh` and `check.yml`. It includes the CI-11 wait.

---

### CI-07 — Frontend publishing and rollback 🟠

✅ Done.
- **One script:** deploy and promote publish through `scripts/frontend-publish.sh`. Promote checks out the script from its own commit, since the commit being promoted can predate it.
- **Chunks kept:** `assets/` (Vite's hashed chunks) is synced without `--delete`, before `index.html` and the other unhashed files (which use `--delete`), so the live `index.html` and tabs opened before a deploy keep finding their chunks.
- **Invalidation:** only the unhashed files (and `/`) are invalidated. App routes are cached as `/index.html`, because `spa_rewrite` runs on viewer request.
- **Releases:** every deploy and promote keeps its build's unhashed files and the list of chunks it uses under `releases/<sha>/` (about 450 KB), and keeps the last 10 (`prune_releases`). The root sync doesn't delete `releases/`.
- **Pruning:** after a successful deploy, chunks the new build doesn't use, that no kept release uses, and that are over 30 days old are deleted.
- **Rollback:** `rollback-live-frontend.yml` takes an environment (prod included) and a commit SHA, or none for the newest saved release that isn't live. It checks every chunk the release needs is present, copies the release back over the root (`restore_release`, `publish_unhashed`), invalidates those files and records the SHA as deployed. It shares the deploy's concurrency group, validates the SHA in a `validate` job, and only restores that environment's own earlier build (CI-03). Runbook: `docs/infra-operations.md` ("Rolling the frontend back").
- **Tests:** `scripts/frontend-publish.test.sh` (sync order and flags, invalidation paths, pruning) and `scripts/frontend-release.test.sh` (releases, restore, refusals, default target, keeping the newest), both in `check.sh` and `check.yml`.

To check on a deployed environment: the deploy roles' `s3:ListBucket`/`s3:DeleteObject` on the bucket at the first deploy, one rollback, and zero failed chunk loads during a deploy. Promote rebuilds from source, so prod isn't byte-identical to stg; a runtime `/config.json` would let one build be promoted unchanged.

---

### CI-08 — Code scanning 🟢

✅ Done.
- **SARIF:** the security scan writes SARIF from semgrep (`--sarif-output`), checkov (`-o sarif`) and a whole-repo `trivy config` as the `sarif-reports` artifact. A separate `code-scanning` job, the only one besides CodeQL with `security-events: write`, uploads each under its own category, and skips fork and Dependabot PRs (read-only token). It drops results marked `suppressions` (an in-code `#checkov:skip=` with its reason) before upload ("Drop the suppressed results"), so an alert is a finding nobody has justified.
- **checkov** scans from the repo root once, in CI and `check.sh`. Edge and scheduler skips carry their reasons in the code (Lambda@Edge can't use a VPC, DLQ or X-Ray; the scheduler's Lambda environment and schedule input hold no secrets).
- **Aggregators:** every `continue-on-error` scan step is listed in its job's aggregator, which fails the job on any `failure` outcome.
- **Rulesets:** by the owner's choice (one maintainer), `main` keeps its `MergeToMainBranch` ruleset (no deletion or force-push, PRs only); `Check` results and CodeQL alerts are read before merging, not enforced. `docs/ci-cd.md` (`code-scanning`) describes the ruleset to add if more people join.
- **CodeQL alerts:** auth's admin account-id path parameter must be a UUIDv4 (`UUID_PATTERN`, `backend/auth/app/admin.py:127-128`); anything else is a 422 before the handler runs.

---

### CI-09 — Image promotion 🟡

✅ Done.
- The export job uploads only `images.json` (each live image's tag and digest, read with jq, never sourced); there are no image tarballs.
- The promote job installs `crane` (checked against its release SHA-256), signs in to both registries with one ECR token on stdin (`ecr_login`), and copies `<source repo>@<digest>` to `<target repo>:<tag>` (`copy_image` in `scripts/ecs-services.sh`). It fails when the target tag holds another digest or the copy's digest differs from the source's; an existing tag on the same digest is a no-op, so a re-run is safe. Signatures and SBOM attestations go with the image (`copy_signatures`), and every rollout checks the signature (`verify_signature`).
- **Across accounts:** `ecr_pull_account_ids` (`infra-live-backend`, default empty) adds a pull-only repository policy to every service repository for the listed accounts. The target role's own IAM policy, outside this repo, must allow the same pull actions (`docs/infra-operations.md`).
- **Tests:** `scripts/ecs-services.test.sh` (fake ECR and crane: copy, re-run, tag clash, a changed digest, a source by tag); the stack test checks the policy is pull-only and absent by default.

---

### CI-10 — `promote-live-frontend` source SHA 🟠

🟡 Partial.

In place: `promote-live-frontend.yml` refuses an SSM value that isn't a 40-character lowercase commit SHA (in `source_ref`, and again before use), checks out full history and requires `git merge-base --is-ancestor <sha> origin/<default branch>`, and passes the SHA to `run:` only through `env:`. A SHA recorded by a branch deploy can't be promoted.

Open: restrict `ssm:PutParameter` on `*/edge/deployed_git_sha` to the deploy roles. This is IAM outside this repo.

**Acceptance criteria:** Setting the SSM value to `$(id)` or a non-main SHA makes the promote fail at validation.

---

### CI-11 — Rollout success detection 🟠

🟡 Code done; the acceptance check needs a deployed environment.

`roll_out` (`scripts/ecs-services.sh`) takes the ID of the PRIMARY deployment that `update-service` starts, and `wait_stable CLUSTER SERVICE DEPLOYMENT_ID` follows that deployment. It fails when the deployment is `FAILED` (even behind a circuit-breaker rollback) or no longer listed, and succeeds only when it is the one deployment left, PRIMARY and `COMPLETED`, with every task running. Restart (`restart-live-backend.yml`) uses `roll_out` without a task definition, so it waits on its `--force-new-deployment` the same way. `scripts/ecs-services.test.sh` covers a rollback in progress and a finished rollback.

**Acceptance criteria:** Deploying an image whose health check fails makes the workflow **fail** (verify in dev with a deliberately broken image).

---

### CI-12 — Deploy concurrency 🟡

✅ Done. Deploy, promote and restart lock on `deploy-live-backend-superpower-<env>` only (promote on the target environment), so every selection of services in one environment is serialised. Deploy and promote roll the selected services out in parallel. A failed service doesn't stop the rest: the ECS circuit breaker rolls it back, the others finish, and `deploy_image` (`scripts/ecs-services.sh`) adds a `Mixed images` warning and a run-summary table naming each service's image and the `service=` re-run that ends it. Nothing is rolled back automatically, since that could undo a good release, so every change must work across versions while a deploy is in flight (`docs/infra-operations.md`). `scripts/ecs-services.test.sh` covers the mixed and all-failed cases.

---

### CI-13 — Frontend build and AWS credentials 🟡

🟡 Partial. The two-job split is ⏸ Deferred (owner's decision).

In place: `deploy-live-frontend` and `promote-live-frontend` run `npm ci --ignore-scripts` and the build before "Configure AWS Credentials", which comes right before the SSM, S3 and CloudFront steps. `--ignore-scripts` is safe: the only install scripts in the lock file are husky's hook setup and macOS-only `fsevents`.

Open: the job has `id-token: write`, so package code in a build step could request its own OIDC token for the deploy role.

**Fix:** two jobs: build (no `id-token`), then deploy (downloads `dist/` as an artifact). `VITE_GOOGLE_CLIENT_ID`, `SUBDOMAIN` and `DOMAIN_NAME` are environment variables, so the build job needs `environment:` too, which adds a second approval wherever the environment requires reviewers; moving those three values to repository variables avoids that. No environment has required reviewers, so either form adds no approval today.

**Acceptance criteria:** No step that runs third-party package code has AWS credentials or an OIDC token available.

---

### CI-14 — Promote source selection 🟡

✅ Done. `live_image` (`scripts/ecs-services.sh`) promotes only a service with exactly one deployment that is `PRIMARY` and `COMPLETED`, so a run mid-rollout or mid-rollback fails, naming the deployment states. Each export uploads its `images.json`, and a `same_release` job (no environment) compares them before anything is pushed: every source region must list the same services at the same tags, or promote stops and prints each region's tags. Tags are compared rather than digests, because `deploy-live-backend` pushes one build under one tag to every region. Tests: `scripts/ecs-services.test.sh`.

---

### CI-15 — Terraform CI checks 🟡

✅ Done. `check.yml`'s Terraform Lint job and `check.sh` run `terraform init -backend=false` and `terraform validate` on every stack and module, with a shared provider cache in CI. A repo-root `.tflint.hcl` enables the AWS ruleset (`tflint-ruleset-aws`, pinned) with the recommended Terraform preset; every tflint run passes it with `--config` after `tflint --init`. `docs/ci-cd.md` and `docs/code-quality.md` list the checks. Not used: tflint's `deep_check` (needs AWS credentials, which Check doesn't have). The PR plan is part of CI-02 (⏸ deferred).

---

### CI-16 — Job timeouts 🟢

✅ Done. Every job that runs steps sets `timeout-minutes`; jobs that only call a reusable workflow (in `terraform-live-all`, `terraform-drift`, `terraform-drift-env` and `check.yml`'s Maestro calls) get the called jobs' limits. The limits are well above a normal run: Terraform backend 60, edge 90, frontend and scheduler 30; deploys, promotes and restarts 30–45, so a 15-minute rollout wait fits; Android 60 and iOS 90; validate jobs 5. `docs/infra-operations.md` ("If a Terraform job timed out or was cancelled") covers recovery (re-plan, `force-unlock`, import on "already exists") and GitHub's one-pending-run-per-concurrency-group behaviour. There is no fail-fast check for an already queued run.

---

### CI-17 — CI hygiene 🟢

✅ Done.
- **a** The retire.js database cache key includes the ISO week, so the database refreshes weekly.
- **b** CodeQL runs on `codeql-action` v4 with `build-mode: none`, and `check.yml` also runs weekly (Monday 03:23 UTC).
- **c** A skipped edge or frontend plan (its upstream stack isn't applied yet) is a `Partial plan` warning and a line in the run summary; it doesn't fail, since a first plan on a fresh environment has nothing to read.
- **d** The DAST service containers have health checks.
- **e** dependency-review comments on the PR when it fails (`comment-summary-in-pr: on-failure`).
- **f** ⚪ Moot: deploy resolves the services to roll out from the `ecs_services` SSM list and refuses an empty or unknown selection (`resolve_services` in `scripts/ecs-services.sh`).
- **g** Not needed: one admin and no approvers, so there is no per-leg approval to merge.

---

## Documentation

### DOC-01 — Documentation accuracy 🟢

✅ Done. The docs match the code on: the deploy, promote, restart and rollback paths and what a restart picks up (`docs/ci-cd.md`); the pip-audit ignore list, the 99% coverage gate and the tflint and checkov checks (`docs/ci-cd.md`, `docs/code-quality.md`); JWT key rotation and the edge's location *hint* (`docs/jwt-keys.md`, deleted in phase 2a of `docs/cognito-auth-plan.md`); the deployed CSP coming from CloudFront's response headers policy, with `frontend/nginx.conf` for the local stack only (`docs/static-assets.md`); data residency (`docs/data-residency.md`, `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md`); and the cost estimate from the current tfvars (`docs/aws-cost-estimate.md`). Code comments and skip reasons (the scheduler's CKV_AWS_116, Valkey sizing) match the code.

Open, tracked with other findings:
- The OIDC setup steps describe a `repo:…:*` trust and `AdministratorAccess` (`docs/ci-cd.md`, `docs/environments.md`, `frontend-app/README.md`); they change with SEC-04 (⏸ deferred).
- The CKV_AWS_336 skip reason in `modules/ecs-service/main.tf` cites a Python bytecode cache, but the image sets `PYTHONDONTWRITEBYTECODE=1` and removes pip; it is revisited with the read-only root filesystem (L12).

---

## Low-severity items

| # | Item | Status |
|---|------|--------|
| L1 | Terraform provider lock files | ✅ Every stack commits `.terraform.lock.hcl`; the workflows run `init -lockfile=readonly` (TF-01) |
| L2 | Default tags | ✅ `default_tags` carry Project, Environment, ManagedBy, `Repo` (from the workflows' `github.repository`) and `DataClassification` per stack (backend confidential, edge and scheduler internal, frontend public). No `Owner`/`CostCenter`: one owner, no cost centres |
| L3 | API CORS methods | ✅ The API's CORS methods include PUT (`infra-live-edge/terraform/response_headers.tf`), matching onboarding's answers and grow's growth-area routes. The web app calls `/api/*` on its own origin, so it sends no preflight |
| L4 | CSP `img-src` and `style-src` | ✅ With APP-08: `img-src 'self' data: blob:` plus the uploads buckets (`response_headers.tf:95`); `blob:` serves upload previews (`URL.createObjectURL` in `frontend/src/hooks/useNinetyDayPlan.ts`). `style-src 'unsafe-inline'` stays: the CSP is a static CloudFront policy over S3, so nonces aren't possible, and framer-motion needs inline styles |
| L5 | HSTS `preload` | ✅ `preload = false` on all three response headers policies, since preload lists take an apex domain; checkov's CKV_AWS_259 is skipped with that reason |
| L6 | `jwt_key_id` description | ✅ Names Lambda@Edge (`infra-live-backend/terraform/variables.tf`) |
| L7 | Edge 503 body | ✅ A generic `Service Unavailable`; the location or region goes to the function's log (`infra-live-edge/functions/jwt-validator-lambda.js.tpl`; the test checks the body) |
| L8 | Valkey engine version | ✅ A variable (`engine_version`, `modules/redis/variables.tf`, default `8.0`) |
| L9 | OpenTelemetry collector image | ✅ A variable (`otel_collector_image`, `infra-live-backend/terraform/variables.tf`), digest-pinned (CI-04); the sidecar is off everywhere because the app isn't instrumented |
| L10 | VPC flow logs (CKV2_AWS_11) | ✅ `aws_flow_log.vpc` (`modules/network/main.tf:91`) when `flow_logs_s3_arn` is set: every flow to S3 as Parquet in hourly Hive-style partitions. Prod only (`enable_vpc_flow_logs`), into the regional logging bucket under `vpc-flow-logs/`, whose policy lets this account's log deliveries in this region write there (`infra-live-backend/terraform/s3.tf`). Check the first objects arrive after prod's first apply |
| L11 | Alert topic encryption (CKV_AWS_26) | ✅ Every alert topic is `modules/alerts-topic`: an SNS topic with its own customer-managed KMS key (rotated yearly) whose policy lets `cloudwatch.amazonaws.com` use it for this account's alarms only (`aws:SourceAccount`) (the AWS-managed `alias/aws/sns` key can't be used with CloudWatch alarms). Used by backend `infra-live-backend/terraform/cloudwatch.tf:8`, edge `infra-live-edge/terraform/alarms.tf:21` (us-east-1) and scheduler `infra-live-scheduler/terraform/alarms.tf:15`, whose Lambda role may use the key for its `on_failure` destination. Check an alarm email arrives in stg after its first apply ([stg-first-deploy.md](stg-first-deploy.md), L11) |
| L12 | ECS read-only root filesystem and `stopTimeout` | ⬜ Open. Workers set `stopTimeout` to `min(llm_timeout_seconds + 30, 120)` (`infra-live-backend/terraform/services.tf:418`, passed at `ecs.tf:92`); containers run as non-root. Left: `readonlyRootFilesystem` with a task-level ephemeral `volume` (no host path) mounted at `/tmp`, since Fargate doesn't support `linuxParameters.tmpfs`. On hold until stg can test it: `/tmp` must be writable by the non-root user on Fargate (the worker heartbeat), and the usual root init container would keep the never-pushed `:latest` image, since deploys update only the main container |
| L13 | `.DS_Store` files | — No action: gitignored and untracked |
| L14 | Non-secret workflow config | ✅ Model names, `APP_NAME`, `DOMAIN_NAME`, `SUBDOMAIN`, `HOSTED_ZONE_ID`, ACM ARNs, bucket names, `STATE_BUCKET` and `JWT_PUBLIC_KEYS` are environment variables (`vars.*`, `terraform-live-backend.yml`), so logs show them |
| L15 | Edge template interpolation | ✅ Every value in `jwt-validator-lambda.js.tpl` is `jsonencode`d; no plain `${…}` is left |
| L16 | S3 client per region | ⚪ Moot: `backend/common/uploads.py` builds a client per config and region |
| L17 | CloudWatch metrics endpoint | ✅ The `cloudwatch_metrics` interface endpoint (`monitoring`, `modules/network/endpoints.tf:33`), with the other five interface endpoints, in stg (2 AZs) and prod (3 AZs), so `PutMetricData` doesn't go through NAT |
| L18 | `JWT_PRIVATE_KEY` scope | ✅ Only auth gets `JWT_PRIVATE_KEY` (`infra-live-backend/terraform/services.tf:148`) |
| L19 | ECR continuous scanning | ✅ `aws_ecr_registry_scanning_configuration.enhanced` (`infra-live-backend/terraform/ecr.tf:53`): continuous scanning of `<app>/<env>/*`, with Amazon Inspector enabled for ECR only (`aws_inspector2_enabler.ecr`, `:46`). Prod only (`enable_ecr_enhanced_scanning`). It is registry-level, so one stack per account and region sets it (the backend's). Findings: the Inspector console |
| L20 | Availability zone selection | ✅ `aws_availability_zones` filters `opt-in-status = opt-in-not-required` (`modules/network/main.tf`), so opting into a Local Zone doesn't shift the subnets |
| L21 | Valkey node family | ✅ Every environment uses Graviton `cache.t4g.*` nodes (TF-04) |

---

## Remaining work by phase

The remaining work, by phase. Deferred items stay with the owner (see the [Finding tracker](#finding-tracker)).

| Phase | Remaining | Why |
|-------|-----------|-----|
| **0 — Database (blocker)** | DB-01: provision the Atlas M10 clusters with backups, PITR and termination protection, and run a timed restore (owner steps, `docs/infra-operations.md` "Atlas clusters") | No user or children's data is backed up until the clusters exist |
| **1 — Stop the bleeding** | The stg checks for EDGE-02 (rotate once), EDGE-03, APP-01 and CI-11; CI-10's `ssm:PutParameter` restriction (IAM, outside the repo). ⏸ SEC-04, CI-01's branch rule, MOB-01 | Closes the paths to prod and confirms the edge and rollout fixes on a deployed environment |
| **2 — Pipeline gates** | ⏸ CI-02, CI-13's two-job split | Reviewed plans and a credential-free frontend build |
| **3 — Auth, secrets & data** | PRIV-03's owner steps (provider agreements, privacy policy, transfer basis). ⏸ SEC-08, SEC-09, WAF-01 #2–4 | Legal obligations and the remaining security posture |
| **4 — Resilience & correctness** | The stg checks for DB-03, DB-05 (Test Failover) and SCH-01; OBS-01's canary, push and log-retention checks. ⏸ CI-05 | Confirms failover and scheduling behaviour; closes monitoring gaps |
| **5 — Scale & structure** | The TF-03 and TF-04 load tests. ⏸ TF-02 | Sizes the services and Valkey from measured load |
| **6 — Polish** | L12 (read-only root filesystem), on hold until stg can test it | Hardening |
| **7 — Per-location storage (future)** | DB-01 Stage 2 (option A, the M30+ Global Cluster, or option B, one cluster per region after the Cognito plan), EDGE-01 Stage 2 (only without the Cognito plan), PRIV-03 residency, multi-region prod compute (revisit DEC-01), CI-05 prod waves | Only once per-location storage exists |

**Key dependencies:**
- DB-01 Stage 2 (option A or B) → PRIV-03 residency, multi-region prod compute (DEC-01), and EDGE-01 Stage 2 unless the Cognito plan is built first.
- The Cognito plan → DB-01 option B (it removes auth's unsharded collections) and makes EDGE-01 Stage 2 unnecessary.
- Multi-region prod compute → CI-05 prod waves.
- TF-03 and TF-04 load tests → a deployed stg on M10.

---

## Appendix A — Caching recommendation

### Current state

Valkey (`backend/common/valkey.py`, IAM auth with a user per service) holds:
- login throttles (`backend/auth/app/throttle.py`);
- the per-user rate limits (`backend/common/limiter.py`) and LLM limits (`backend/common/generation/llm_limit.py`);
- an `authz:{sub}` cache, written by auth at sign-in (`backend/auth/app/sessions.py`) and read by every service (`backend/common/authz.py`).

- `modules/redis`: Valkey `8.0`, cluster mode disabled, RBAC user groups, encryption at rest and in transit. The parameter group sets `maxmemory-policy = noeviction` (TF-04), the right policy while counters, locks and the `authz:` cache share one cluster. `REDIS_URL` is `rediss://` on the primary endpoint (`infra-live-backend/terraform/services.tf:73`).
- Nodes: prod `cache.t4g.medium` × 2 (primary + 1 replica, multi-AZ); stg `cache.t4g.small`; dev/sbx `cache.t4g.micro`.
- All keys are small and TTL-bound. Sessions live in MongoDB, and the job queue is each service's Mongo `jobs` collection.

### Recommendation

**Current keys:** a small non-cluster Valkey primary + 1 replica with multi-AZ, as prod runs on burstable `t4g`. Move to `cache.m7g.large` or `cache.r7g.large` when sustained load needs it. Cluster mode is unnecessary for this key volume.

**When application caching grows:** ElastiCache for Valkey, cluster mode enabled, Graviton `r7g`/`m7g`, scaling out with shards.

| Choice | Recommendation | Why |
|--------|----------------|-----|
| **Engine** | **Valkey 8.x** (ElastiCache for Valkey) | Redis-compatible (same `redis-py` client). AWS prices Valkey node-based about 20% lower and Serverless about 33% lower than Redis OSS. Valkey 8 improves multi-threaded I/O |
| **Topology** | **Cluster mode enabled** (`num_node_groups` + `replicas_per_node_group`) once the data set or throughput outgrows one node | Scale horizontally with online resharding instead of ever-bigger nodes |
| **Node family** | **`cache.r7g`** (memory-heavy caching) or **`cache.m7g`** (small working set, throughput-bound) | Graviton3; better price/performance than r6g |
| **Prod start (with app caching)** | **2 shards × (1 primary + 1 replica) of `cache.r7g.large`** (~13 GiB each, ~26 GiB total, ~19.5 GiB usable after 25% reserved memory), multi-AZ | Add shards as the data set grows |
| **stg** | 1 shard × (1 + 1) `cache.m7g.large` or `cache.t4g.medium` | Same code path as prod |
| **dev/sbx** | 1 node `cache.t4g.micro`/`small`, no replica | Cost |
| **Alternative** | **ElastiCache Serverless for Valkey** | Good while traffic is unknown or spiky: no capacity planning, multi-AZ built in. Billed per GB-hour + ECPU, so usually pricier at sustained high throughput. No Global Datastore with Serverless |

### Separate workloads by eviction behaviour

Future caching mixes data with different durability needs. Cache entries must never evict rate limits or locks.

| Workload | Example keys | Eviction policy | Where |
|----------|--------------|-----------------|-------|
| Rate limits, quotas, locks, idempotency keys (the `LIMITS:LIMITER/…` moving-window counters, the LLM limits, leader locks) | `LIMITS:LIMITER/…`, `idem:{req}` | `noeviction` (all have TTLs, so a `volatile-*` policy **could evict rate-limit keys** under memory pressure) | Cluster **A** ("state") |
| Refresh-token denylist (if added) | `revoked:{jti}` | `noeviction` | Cluster **A** |
| Application data cache | user profile, location config, routing, feature flags, computed dashboards/aggregates, Mongo query results | `allkeys-lfu` | Cluster **B** ("cache") |
| LLM response cache | `llm:{model}:{sha256(prompt+params)}` (exact match) | `allkeys-lfu`, TTL hours–days | Cluster **B** |
| Semantic LLM cache (future) | vector similarity on prompt embeddings | `allkeys-lfu` | Cluster **B**: Valkey 8.2+ vector search, or MemoryDB vector search |
| Leaderboards / counters / feeds | sorted sets, HyperLogLog | `noeviction` if source of truth, else LFU | A or B |
| Pub/sub, real-time fan-out | sharded pub/sub | n/a | B |

- **Small scale:** one cluster with `noeviction`, as today. Size it so memory stays under 75%, and give cache keys short TTLs so they expire rather than get evicted. A `volatile-*` policy would evict the TTL-bearing state keys. Split into two clusters once LRU/LFU caching is needed.
- **Large scale:** two clusters. A is small with `noeviction`; B is larger with `allkeys-lfu`.
- If any cached data becomes the primary store (data that must not be lost), use **Amazon MemoryDB (Valkey)**, which has a durable multi-AZ transaction log.

### Sizing method

```
required_memory   ≈ (avg_key + avg_value + ~60–100 B overhead) × key_count
node_memory_need  ≈ required_memory × 1.25 (reserved-memory 25%) × 1.3 (headroom)
shards            = ceil(node_memory_need / usable_memory_per_node)
```

- Keep `DatabaseMemoryUsagePercentage` < 75% and `EngineCPUUtilization` < 70%; add a shard when either trends higher.
- Alarm on:
  - `Evictions` (> 0 on the state cluster is an incident)
  - `CurrConnections`
  - `ReplicationLag`
  - `CacheHitRate` (cache cluster)

### Multi-region

- Data lives in MongoDB Atlas, so a region-local cache per backend region is right for most data. Accept per-region misses.
- Rate limits are per region. For global per-user limits, route users to their home region (the edge does this by location for authenticated traffic). The unauthenticated login limits stay per region (EDGE-01).
- Global Datastore is node-based only, has one writer region and about 1 s replication lag. It suits read-mostly cache data but not rate limiting: secondary regions are read-only, so `INCR`/`EVAL` there would fail and every limiter would fall back to in-memory.

### App changes this implies

1. If cluster mode is enabled:
   - use a cluster-aware client (`redis.asyncio.cluster.RedisCluster`) where the Valkey clients are made (`backend/common/valkey.py`). `REDIS_URL` is `rediss://` (`infra-live-backend/terraform/services.tf:73`): check how the pinned `limits` version enables TLS for cluster URIs (*uncertain*);
   - check that every Lua script touches a single key, so it is cluster-safe;
   - point the limiter's `limits` storage at a cluster URI;
   - connect to the configuration endpoint (`configuration_endpoint_address`) instead of `primary_endpoint_address` (`REDIS_URL` in `infra-live-backend/terraform/services.tf`).
2. Hash tags for multi-key ops, e.g. `rl:{user123}:hour` and `rl:{user123}:day`.
3. A cache-aside helper with TTL + jitter and stampede protection (single-flight lock or probabilistic early refresh).
4. Versioned keys (`v1:profile:{id}`) for invalidation on deploy.
5. Keep the async client and its reconnect logic (APP-04, APP-05).
6. Keep TTLs short for children's PII; encryption at rest is enabled.

### Terraform sketch

```hcl
resource "aws_elasticache_replication_group" "cache" {
  replication_group_id       = "${var.app_name}-cache-${var.environment}"
  description                = "Application cache (${var.environment})"
  engine                     = "valkey"
  engine_version             = var.cache_engine_version # e.g. "8.1"
  node_type                  = var.cache_node_type      # prod: cache.r7g.large
  cluster_mode               = "enabled"
  num_node_groups            = var.cache_shards         # prod: 2
  replicas_per_node_group    = var.cache_replicas       # prod: 1
  automatic_failover_enabled = true                     # required for cluster mode
  multi_az_enabled           = var.cache_replicas > 0
  parameter_group_name       = aws_elasticache_parameter_group.cache.name
  subnet_group_name          = aws_elasticache_subnet_group.main.name
  security_group_ids         = [aws_security_group.elasticache_sg.id]
  at_rest_encryption_enabled = true
  transit_encryption_enabled = true
  transit_encryption_mode    = "required"
  # Auth: RBAC user groups (user_group_ids), as modules/redis does — see SEC-01.
  snapshot_retention_limit   = var.environment == "prod" ? 1 : 0
  apply_immediately          = false
}

resource "aws_elasticache_parameter_group" "cache" {
  name   = "${var.app_name}-cache-valkey8-${var.environment}"
  family = "valkey8"

  parameter {
    name  = "cluster-enabled"
    value = "yes"
  }
  parameter {
    name  = "maxmemory-policy"
    value = "allkeys-lfu"
  }

  lifecycle {
    create_before_destroy = true
  }
}
```

⚠️ **Pitfalls:**
- **Cluster mode:** ElastiCache supports online migration from cluster-mode disabled → `compatible` → `enabled` on Valkey (the provider's `cluster_mode`). Verify it in stg; clients must be cluster-aware before switching to `enabled`. A side-by-side cutover (new cluster → switch `REDIS_URL` → delete old) is the simplest option for ephemeral rate-limit keys.
- **Parameter-group family:** a family change replaces the parameter group, so the name carries the family and the group uses `create_before_destroy`, as `modules/redis` does, so the apply doesn't fail while the old group is still attached.
