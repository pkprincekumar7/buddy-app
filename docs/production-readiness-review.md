# Production Readiness Review — Terraform & GitHub Actions

> The verdict, architecture, "What's done well", the [Finding tracker](#finding-tracker) and the low-severity table describe the **current** code (nine backend services, `backend/common`, per-service workers).
> Each finding gives the problem as the review found it, its fix and its acceptance criteria, and opens with a **🔄 Current code** note: its status and where the code lives now. Where the two disagree, trust the note; line numbers in the finding text can be out of date.

> **Status:** of the 86 tracked findings, 57 are done, 18 partly done, 8 open and 3 moot; DR-01, CI-02, CI-05, SEC-04, SEC-08, SEC-09, MOB-01 and TF-02 are open but deferred, and CI-01 is partly done with its branch rule deferred. Status key: ✅ Done · 🟡 Partial · ⬜ Open · ⚪ Moot (the code it was about is gone, with no equivalent problem now) · ⏸ Deferred (open, set aside for later by the owner).
> **Scope:** `infra-live-backend/`, `infra-live-edge/`, `infra-live-frontend/`, `infra-live-scheduler/`, `.github/workflows/`. Backend/frontend/mobile code was read where infra behaviour depends on it.
> **Purpose:** A work list to hand to Claude Code later. Each finding has an ID, location, problem, fix, and acceptance criteria so it can be implemented one item (or one phase) at a time.

---

## How to use this document with Claude Code

Pick one finding (or one phase from [Suggested implementation order](#suggested-implementation-order)) per session. Example prompts:

```
Read docs/production-readiness-review.md and implement finding EDGE-03.
Follow the "Fix" and make sure every "Acceptance criteria" item is met.
Run terraform fmt -recursive and terraform validate for the touched stack.
```

```
Read docs/production-readiness-review.md and implement Phase 1.
Plan first, show me the plan, then implement.
```

Rules for whoever implements these:

- Line numbers in the findings can be out of date: **re-locate by searching for the quoted code**, don't trust line numbers blindly. Each finding's **Current code** note gives where the code lives now.
- Read the **"⚠️ Pitfalls"** notes before implementing. Several obvious-looking fixes break things (Lambda@Edge limits, CloudFront origin-group rules, PyJWT `aud` handling, EventBridge→Lambda retry semantics).
- Keep the existing code style: heavy explanatory comments, `#checkov:skip=` with a justification, `default_tags` for tagging.
- After any Terraform change: `terraform fmt -recursive`, `terraform validate`, `tflint` for that stack.
- After any Lambda@Edge change: run `infra-live-edge/functions/jwt-validator-lambda.test.js` and add tests for the new behaviour.
- After any backend change: `pytest` with the 99% coverage gate (`check.sh`). `check.sh` points `MONGODB_TEST_URI` and `REDIS_URL` at the ports the compose `mongo` and `valkey` publish when they aren't set, so `docker compose up -d mongo valkey` is enough for the live tests.
- Update the matching doc in `docs/` (`ci-cd.md`, `infra-operations.md`, `jwt-keys.md`, `infra-architecture-multi-region.md`, `environments.md`) when behaviour changes. See DOC-01 for drift that already exists.
- A fix often renames or moves a file or workflow, or changes a procedure, that a skill in `.claude/skills/` (the runbooks and `/standards-review`) names or describes. Run `./check.sh scripts`: `scripts/check-skill-paths.py` fails on a renamed or removed path or workflow. It doesn't check section titles or what a skill says, so also search the skills for what you changed and fix them in the same change ([Keeping the skills current](../README.md#keeping-the-skills-current)).
- Mark a finding `✅ Done` in the tracker table when complete.

---

## Overall verdict

**Close to ready for a first production launch in one region; not yet for multi-region production.**

Most findings are now fixed in code (57 done, 18 partly done). What's left is mostly things that can only be checked against a running environment, a few owner steps, and items the owner deferred.

Done, among others:
- **Images:** scanned, signed with cosign (keyless) and SBOM-attested in the deploy; every rollout checks the signature and runs the image by digest; prod gets only images promoted from stg, copied by digest (CI-03, CI-04, CI-09).
- **Database:** stg and prod each have one Atlas M10 in ap-south-1, reached through PrivateLink made by Terraform, and both are served from ap-south-1 only; peak connections are budgeted to 70% of M10 (DB-01, DEC-01, DEC-02, TF-03).
- **Secrets:** no private key in Terraform state (SEC-01, the service-token keys); per-key secret fills (SEC-05).
- **Backend:** cookie sessions with refresh rotation (AUTH-02, AUTH-05), LLM spend metrics, alarms and a kill switch (JOB-02, JOB-03), presigned upload size limits (APP-07), moving-window rate limits with IPv6 /64 buckets (APP-01, APP-11).

What still stands in the way:
- **Checks in a deployed stg** ([stg-first-deploy.md](stg-first-deploy.md)): edge 404s and secret rotation (EDGE-02, EDGE-03), the viewer-IP header (APP-01), index builds and an Atlas failover and restore (DB-01, DB-03, DB-05), PrivateLink in use (DEC-02), a failed deploy reported as failed (CI-11), the scheduler (SCH-01), and the load tests (TF-03, TF-04).
- **Owner steps outside the repo:** provisioning the Atlas clusters and their backups, AI-provider data agreements, the privacy policy and transfer basis (PRIV-03), and the IAM restriction on the deployed-SHA parameter (CI-10).
- **Deferred by the owner,** worth revisiting before prod: prod destroy protection (DR-01), prod applies only from `main` (CI-01), per-environment OIDC trust and a narrower deploy role (SEC-04), release-signed mobile builds (MOB-01), plus CI-02, CI-05, SEC-08, SEC-09, TF-02 and parts of WAF-01 and CI-13.
- **Optional hardening with a small AWS cost:** flow logs, a KMS key for the alert topic, a monitoring endpoint, ECR enhanced scanning (L10, L11, L17, L19), and CloudFront logs and an uptime canary (OBS-01).

As it stands it suits **dev and stg** now, and **prod in ap-south-1** once the stg checks pass and the deferred prod-safety items are settled. Multi-region prod waits for the Atlas Global Cluster (DB-01 Stage 2).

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
       dev/sbx: M0 · stg: M10 · prod: M10 (auto-scaling to M30) → future: M30+ Global Cluster
```

### What's done well (keep these)

- Private subnets for ECS, and VPC endpoints (an S3 gateway endpoint everywhere, interface endpoints in stg/prod). Prod has one NAT gateway per AZ, and the `min()` NAT indexing is correct for counts 1–3.
- The ALB accepts only the CloudFront prefix list **and** requires the `X-Origin-Verify` header; the default listener action is 403. The ElastiCache security group admits only the service tasks' security groups (`modules/redis/main.tf`).
- Valkey has at-rest and in-transit encryption (`transit_encryption_mode = "required"`), IAM-authenticated RBAC users (one per service), and a replica across AZs with automatic failover in prod.
- Each container runs as a non-root user (`backend/Dockerfile:103`, `USER appuser`), and task secrets come from Secrets Manager rather than plain env vars.
- ECR (one repository per service) has `IMMUTABLE` tags, scan-on-push and a lifecycle policy.
- ECS has a deployment circuit breaker with automatic rollback. Each generating service's worker autoscales on its queue depth (`PendingJobCount`), and scale-in is owned by a single policy so the two policies don't fight.
- JWTs carry `type`, `exp`, `iat`, `iss`, `aud` and `kid`. Every service requires them (`backend/common/authz.py:56`), picks the key by `kid`, and rejects anything but an access token (`authz.py:256`). Upload keys end in `uuid4()`, so they can't be guessed.
- Lambda@Edge routing rewrites the Host header, and `shared/routing.json` is the single source of truth for edge, CloudFront and WAF. Routing fails closed with no silent default region.
- OAC is scoped to the distribution ARN. Viewer TLS is `TLSv1.2_2021`, and security headers and CSP are strong.
- State uses S3 native locking (`use_lockfile = true`), with committed provider lock files read with `-lockfile=readonly`. Variables have strict validation, including the scheduler accepting only dev, sbx and stg (`infra-live-scheduler/terraform/variables.tf`), so prod is never scheduled.
- The scheduler always dispatches against the default branch (`DISPATCH_REF`, `infra-live-scheduler/terraform/lambda.tf`).
- Sensitive variables are marked `sensitive = true` (`origin_verify_secret`, `github_pat`), and only the **text** plan is uploaded as an artifact, never the binary.
- GitHub to AWS uses OIDC, with no long-lived keys. Promotion moves the **same image** forward, by digest, with its signature, and every rollout checks that signature (CI-03).
- CI scanning is broad:
  - checkov, gitleaks (checksum-verified), semgrep, bandit and CodeQL;
  - trivy, Dockle and an SBOM for every service image;
  - Spectral on each service's spec, and Nuclei against the compose stack (CI only).
- Every `continue-on-error` scanner is counted by its job's final "fail if any check failed" step. Every service has its own 99% coverage gate, with its live Mongo and Valkey tests required.

---

## Finding tracker

Status checked against the current code.

| ID | Severity | Area | Title | Status |
|----|----------|------|-------|--------|
| EDGE-01 | 🔴 Critical (⏸ deferred to Global Cluster stage) | Edge | Login/google/health depend on a single region | 🟡 Stage 1 done (per-run `bootstrap_region` input, default `auto`); Stage 2 waits for the Global Cluster |
| EDGE-02 | 🔴 Critical | Edge | Origin-verify secret is plaintext in Lambda@Edge code | 🟡 Code done; rotation runbook not yet exercised (rotate once after deploy) |
| EDGE-03 | 🔴 Critical | Edge | 404s rewritten to 200 + `index.html` distribution-wide | 🟡 Code done; acceptance checks need a deployed env |
| EDGE-04 | 🟡 Medium | Edge | Edge JWT validation gaps (`exp`, `type`, `alg`, `kid`, perf) | ✅ Done, incl. `iss`/`aud`; JWKS not planned (owner's decision) |
| EDGE-05 | 🟠 High | Edge | `/uploads/*` (child photos) is public and edge-cached | ✅ Done (S3 presigned GET URLs, not CloudFront signed URLs — see the finding) |
| SEC-01 | 🟠 High | Security | Secrets stored in Terraform state | 🟡 Valkey uses IAM auth; service-token private keys made outside Terraform (SSM, never in state); open: the scheduler PAT in state (a Secrets Manager value Terraform writes), state bucket hardening (CMK, IAM on state keys) and the origin-verify secret in state (ALB rule, CloudFront header) |
| SEC-02 | 🟠 High | Security | WAF logs capture tokens and cookies | ✅ Done in code — `Authorization`/`Cookie` redacted, BLOCK/COUNT only, WAF logs expire after 90 days (`waf_log_retention_days`); seeing `REDACTED` needs a prod apply |
| SEC-03 | 🟠 High | Security | Scheduler: broad classic PAT and raw-event dispatch | ✅ Done — fine-grained token (this repo, Actions read and write); the dispatch is built in the Lambda from the stack (the invoke picks only `apply`/`destroy`), and there is no prod scheduler; the role trust is scoped to this account's schedule group |
| SEC-04 | 🔴 Critical | Security | OIDC trust documented as `repo:…:*` with AdministratorAccess | ⬜ Open · ⏸ Deferred |
| SEC-05 | 🟡 Medium | Security | Secrets init step can overwrite rotated secrets | ✅ Done — reads fail closed, only `REPLACE_ME` keys are filled; the Redis parts are moot (IAM auth) |
| SEC-06 | 🟡 Medium | Security | Secrets exposed job-wide (`env`/`GITHUB_ENV`) to every step | ✅ Done — secrets on the Terraform plan/apply steps only, `terraform_wrapper: false` |
| SEC-07 | 🟡 Medium | Security | `${{ }}` interpolated directly into `run:` (script injection pattern) | ✅ Done — no expression in any `run:`; reusable workflows validate inputs in a first job |
| SEC-08 | 🟠 High | Security | GuardDuty Runtime Monitoring doesn't cover Fargate | ⬜ Open · ⏸ Deferred |
| SEC-09 | 🟡 Medium | Security | CloudTrail design: per-region trails, gaps, no `SourceArn` | ⬜ Open · ⏸ Deferred |
| APP-01 | 🟠 High | App | IP rate limits use the spoofable leftmost `X-Forwarded-For` | 🟡 Code done (`CloudFront-Viewer-Address`; IPv6 counted per /64); forwarding unverified in a deployed env |
| APP-02 | 🟠 High | App | JWT key rotation logs everyone out (backend ignores `kid`) | ✅ Done (the per-env key check is superseded by the per-environment `iss`/`aud`) |
| APP-03 | 🟡 Medium | App | LLM calls >60 s return 504 (ALB/CloudFront 60 s vs 90 s timeout) | ✅ Done — LLM calls run in worker jobs (no 504 path), SDK retries off, one time budget per call across fallbacks, Gemini on async `google-genai` |
| APP-04 | 🟡 Medium | App | LLM limiter's Redis init latch is permanent (silent fallback) | ✅ Done — Valkey retried after 30 s; `ValkeyDegraded` metric and alarm |
| APP-05 | 🟡 Medium | App | Sync Redis calls block the asyncio event loop | ✅ Done (rate limits and the login throttle count through `limits.aio`) |
| APP-06 | 🟡 Medium | App | Worker has no graceful shutdown (SIGTERM) | ✅ Done (workers finish the job in hand on SIGTERM, get `llm_timeout_seconds` + 30 s to stop, and have a heartbeat health check) |
| APP-07 | 🟡 Medium | App | No upload size cap; orphaned objects never deleted | ✅ Done — presigned POST whose policy caps the size at 5 MB, plus the after-upload check, orphan sweep and deletes |
| APP-08 | 🟡 Medium | App | Any HTTPS URL accepted as a child's photo / plan photo | ✅ Done — photos are the child's own upload keys (EDGE-05); CSP `img-src` limited to self, data:, blob: and the uploads buckets |
| APP-09 | 🟠 High | App | No request-body size limit; uploads spooled before auth | ✅ Done (1 MiB body cap in every service) |
| APP-10 | 🟠 High | App | Child documents can grow without bound | ✅ Done (strict child model, bounded fields, 64 KB caps) |
| APP-11 | 🟢 Low | App | Misc backend hygiene | ✅ Done — a–d, f, g done (moving-window limits, APK `latest.json` pointer); e moot |
| DB-01 | 🔴 Critical | Database | M0 → M10/M20 (ap-south-1) now → M30+ Global Cluster later | 🟡 Decided: prod (and stg) on M10, auto-scaling to M30; prod's connection budget 1050 (70%) with max counts to fit; provisioning, backups/PITR and a test restore pending; dev/sbx on M0 by design |
| DEC-01 | 🟠 Decision | Architecture | Multi-region compute while the DB is single-region | ✅ Done — Option A: stg and prod served from ap-south-1 (`served_from` in routing.json, enforced by the edge, the workers and Terraform); dev/sbx multi-region |
| DEC-02 | 🟠 Decision | Network | Private connectivity from backends to the ap-south-1 DB | ✅ Done in code — PrivateLink in ap-south-1 for stg and prod, both halves in Terraform (Atlas provider); dev/sbx (M0) public with the NAT-IP allowlist |
| DB-02 | 🟠 High | Database | Mongo poll load, non-indexed claim, client defaults | ✅ Done (claim reads an index in order, jittered idle poll, 30 s socket timeout; connection budget with DB-01) |
| DB-03 | 🟡 Medium | Database | Index creation at startup in every task | 🟡 Code done (indexes built in the background once per release, others verify, `index-problems` alarm); acceptance needs a deployed env |
| DB-04 | 🟡 Medium | Database | Unindexed per-user deletes | ✅ Done |
| DB-05 | 🟡 Medium | Database | Atlas failover behaviour unspecified/untested | 🟡 Code done (startup retries through an election, about 60 s, buddy-common 0.27.0; failover runbook); the stg Test Failover needs a deployed env |
| JOB-01 | 🟠 High | Jobs | Lease shorter than LLM budget; no fencing → double runs | ✅ Done (10-min lease, `claim_id` fence) |
| JOB-02 | 🟠 High | Jobs | Retries multiply LLM cost; poison jobs; no DLQ | ✅ Done (attempts counted at claim, SDK retries off, failed-jobs alarm per circle) |
| JOB-03 | 🟠 High | Jobs | Job path bypasses LLM cost controls (open LLM proxy) | ✅ Done (hourly limit, output caps, LLM token metrics with an hourly alarm, SSM kill switch) |
| JOB-04 | 🟡 Medium | Jobs | No LLM provider fallback | ✅ Done — next provider on a failure, per-provider breaker, Gemini on the async `google-genai` SDK |
| JOB-05 | 🟡 Medium | Jobs | Job polling collides with per-user rate limit | ✅ Done (status routes 300/min; clients back off to 5 s and retry a 429) |
| JOB-06 | 🟡 Medium | Jobs | Enqueue not idempotent; in-process lock only | ✅ Done (transactional target lock) |
| JOB-07 | 🟢 Low | Jobs | `worker.py` untested and outside coverage gate | ✅ Done (workers inside each service's 99% gate) |
| JOB-08 | 🟢 Low | Jobs | Region-scoped workers have no failover | ⚪ Moot — DEC-01 is A: stg's and prod's one region handles every location; only dev/sbx are region-scoped |
| AUTH-01 | 🟠 High | Auth | Google token verification blocks the event loop | ✅ Done (certs cached per Google's max-age, 5 s timeout, own thread pool) |
| AUTH-02 | 🟠 High | Auth | Refresh tokens: no atomic consume, no reuse detection | ✅ Done — atomic claim, one refreshable branch per family, reuse revokes the family and alarms |
| AUTH-03 | 🟡 Medium | Auth | Account unlock revives pre-lock sessions; no admin audit | ✅ Done |
| AUTH-04 | 🟡 Medium | Auth | Brute force only per-IP; bcrypt cost & 72-byte truncation | ✅ Done (per-account backoff across IPs, bcrypt on its own pool, 72-byte cut made explicit) |
| AUTH-05 | 🟡 Medium | Auth | Refresh token returned to web JS; cookie scope; no Origin check | ✅ Done — tokens in the body for the mobile app only, host-only cookies, cross-site cookie writes refused |
| AUTH-06 | 🟡 Medium | Auth | Session-cleanup task can die silently; runs in every region | ⚪ Moot (sessions expire by TTL index; there is no cleanup task) |
| AUTH-07 | 🟡 Medium | Auth | No fail-fast config validation for stg/prod | ✅ Done (unsafe stg/prod settings stop every runtime at startup, exit 1) |
| PRIV-01 | 🟠 High | Privacy | Plaintext passwords and child PII written to logs | ✅ Done (not logged; 422s carry no submitted values, `backend/common/validation.py`) |
| PRIV-02 | 🟠 High | Privacy | Deletion incomplete; worker recreates data; no 30-day purge | ✅ Done (deletion across services, tombstones, 30-day purge) |
| PRIV-03 | 🟡 Medium | Privacy | Children's voice/PII sent to LLM providers out of region | 🟡 Residency matrix written (`docs/data-residency.md`), routing docs corrected, prompts server-built without contact details; provider agreements, transfer basis and privacy policy are the owner's |
| PRIV-04 | 🟢 Low | Privacy | Soft-deleted child's data still readable | ✅ Done |
| SEC-10 | 🟠 High | Security | API task role can overwrite the public APK | ✅ Done (only `shared` reads the APK prefix; no role can write assets) |
| OBS-04 | 🟡 Medium | Observability | No app logging config, request IDs or structured logs | ✅ Done — one access line per request (hashed user), request id carried into jobs and events |
| MOB-01 | 🟠 High | Mobile | Prod mobile builds debug-signed and publicly downloadable | ⬜ Open · ⏸ Deferred |
| DR-01 | 🔴 Critical | Safety | Prod can be destroyed quickly and unrecoverably | ⬜ Open · ⏸ Deferred |
| DR-02 | 🟡 Medium | Safety | Account-wide services live in the stg stack; NAT EIPs churn | ⚪ Moot — one AWS account per environment, so account services belong to one environment; the Atlas allowlist is updated by hand after each apply (owner's choice) |
| OBS-01 | 🟠 High | Observability | Alerting goes nowhere useful; edge/Redis not monitored | 🟡 stg alerts too; ALB 5xx rate and p95, Valkey, CloudFront 5xx added (email, AWS-only); CloudFront logs, canary, push, relative healthy-hosts threshold, Valkey `ReplicationLag` and Lambda@Edge log retention open |
| OBS-02 | 🟡 Medium | Observability | "Processing stuck" alarm will fire constantly | ✅ Done (pending count is due jobs only; `OldestPendingJobAgeSeconds` with an alarm) |
| OBS-03 | 🟡 Medium | Observability | Dead workers raise no alarm | ✅ Done (no-running-task alarm for every runtime, worker health checks) |
| NET-01 | 🟠 High if DEC-01 = B / 🟡 Medium if A | Network | Prod VPC CIDRs identical in every region (blocks cross-region private DB access if DEC-01 = B) | ✅ Done (an Atlas CIDR is only needed if cross-region VPC peering is ever chosen; stg/prod use PrivateLink) |
| TF-01 | 🟠 High | Terraform | No reusable modules; adding a region is manual everywhere | ✅ Done — modules, lock files, per-region variables, edge providers; region inputs are free text checked against `shared/routing.json`, which Terraform's validations read too (no `edge-origin` module: nothing left for it) |
| TF-02 | 🟡 Medium | Terraform | Task definition `:latest` bootstrap and config drift | ⬜ Open · ⏸ Deferred |
| TF-03 | 🟠 High | Terraform | Prod sizing: single-process uvicorn makes CPU scaling inert | 🟡 Code done: deploy surge 150%, Spot workers, keep-alive and graceful shutdown, Atlas connection budget (prod max counts lowered to fit M10; stg on M10 too); the load test open |
| TF-04 | 🟡 Medium | Terraform | Redis oversized and mis-shaped for future caching | 🟡 Valkey 8.0, right-sized nodes and an explicit `maxmemory-policy = noeviction` (`modules/redis`, with a module test) done; the working-set load test open |
| TF-05 | 🟡 Medium | Terraform | Bucket policies: no TLS-only deny; manual buckets | ✅ Done — HTTPS-only deny on all five bucket policies (uploads added); the buckets stay manual by the owner's choice, since they must outlive a destroy |
| TF-06 | 🟡 Medium | Terraform | Cross-stack SSM coupling is order-sensitive | ✅ Done (downstream workflows pre-check SSM and fail clearly) |
| WAF-01 | 🟠 High | WAF | CRS 8 KB body limit blocks audio/LLM; rate-limit gaps | 🟡 Fix 1 done (body rule), rate rule scoped to `/api/` and raised; the rest ⏸ deferred (auth-route rule, version pins, count-mode switch) |
| SCH-01 | 🟡 Medium | Scheduler | Duplicate dispatch via Lambda async retries; no timeout/alarm | 🟡 Code done (timeout, no async retries, log group, failure alarm and destination, duplicate check); acceptance needs an applied env; fix 5 done with SEC-03 |
| CI-01 | 🔴 Critical | Pipelines | Prod deploy/apply possible from any branch | 🟡 prod gets only what stg had: code by promotion (CI-03), infrastructure only a commit stg applied first; the `main`-only branch rule ⏸ deferred |
| CI-02 | 🔴 Critical | Pipelines | Plan and apply in one job; scheduler applies with no plan | ⬜ Open · ⏸ Deferred |
| CI-03 | 🟠 High | Pipelines | Deployed image ≠ scanned image; prod deploy bypasses promotion | ✅ Done — no direct prod deploy; scanned, signed (cosign keyless) and SBOM-attested images; verified before every rollout and run by digest; promote copies image and signature by digest |
| CI-04 | 🟠 High | Pipelines | Actions pinned by tag; binaries downloaded unverified | ✅ Done — actions SHA-pinned, downloaded binaries and the Gradle wrapper hash-pinned, every image (base, local, CI, the collector) pinned by digest, Dependabot for all but the CI copies |
| CI-05 | 🟠 High | Pipelines | All regions deployed at once; no canary/bake | ⬜ Open · ⏸ Deferred |
| CI-06 | 🟡 Medium | Pipelines | Polling and register-TD scripts duplicated | ✅ Done (one tested `scripts/ecs-services.sh`, with the CI-11 fix) |
| CI-07 | 🟠 High | Pipelines | Frontend deploy deletes live chunks; no rollback | ✅ Done — old chunks kept, unhashed-only invalidation, the last 10 releases kept, `rollback-live-frontend` with no rebuild |
| CI-08 | 🟢 Low | Pipelines | CodeQL non-gating; no SARIF upload; required checks unverified | ✅ Done — SARIF from semgrep, checkov and trivy uploaded; checkov scans every root; no required-checks ruleset, by the owner's choice (one maintainer) |
| CI-09 | 🟡 Medium | Pipelines | Promotion moves images via `docker save` artifacts | ✅ Done — `crane copy` by digest, registry to registry; target digest checked; no tarballs; signatures and SBOM attestations copied with the image (`copy_signatures`) |
| CI-10 | 🟠 High | Pipelines | `promote-live-frontend` trusts the SSM SHA (injection, any ref) | 🟡 SHA format and default-branch ancestry checked, passed via `env:`; `ssm:PutParameter` restriction (IAM, outside the repo) open |
| CI-11 | 🟠 High | Pipelines | A rolled-back deploy can be reported as success | 🟡 Code done (waits on the new deployment's ID); acceptance check needs a deployed env |
| CI-12 | 🟡 Medium | Pipelines | Concurrency groups per service allow overlapping deploys | ✅ Done — lock per environment; a part-way failure is a `Mixed images` warning and run-summary table with the re-run (no automatic rollback) |
| CI-13 | 🟡 Medium | Pipelines | `npm ci` runs with prod AWS credentials loaded | 🟡 Build (`npm ci --ignore-scripts`) before credentials; the two-job split (drops `id-token` from the build) ⏸ deferred |
| CI-14 | 🟡 Medium | Pipelines | Promote reads PRIMARY even while it's still rolling out | ✅ Done — only a single COMPLETED deployment is promoted; source regions must match |
| CI-15 | 🟡 Medium | Pipelines | Terraform CI checks thinner than documented | ✅ Done — `terraform validate` on every stack and module; tflint with the AWS ruleset |
| CI-16 | 🟢 Low | Pipelines | No job timeouts; queued runs silently cancelled | ✅ Done — every job in every workflow has a timeout; recovery runbook |
| CI-17 | 🟢 Low | Pipelines | Misc CI hygiene (retire DB cache, skipped plans, DAST health, perms) | ✅ Done — a–e done (weekly retire.js refresh, CodeQL v4 + weekly run, partial-plan warning, review comment), f moot; g not needed (one admin, no approvers) |
| DOC-01 | 🟢 Low | Docs | Documentation drift | ✅ Done — every listed drift fixed or checked; the `AdministratorAccess` wording stays with SEC-04 (deferred) |
| LOW-\* | 🟢 Low | Various | Small fixes (see [Low-severity items](#low-severity-items)) | 🟡 L1, L2 (Repo, DataClassification), L3, L4, L5, L6, L7, L8, L9, L14, L15, L18, L20, L21 done; L16 moot; L13 no action; L12 on hold for stg; L10, L11, L17, L19 open |

---

## Edge (CloudFront, Lambda@Edge)

### EDGE-01 — Login/google/health depend on a single region 🔴 (⏸ deferred to DB-01 Stage 2)

> 🔄 **Current code:** 🟡 Partial. Stage 1 is done: a per-run `bootstrap_region` input (`infra-live-edge/terraform/variables.tf:71-80`). The lines quoted below are now `cloudfront.tf:23` and `:86`. Stage 2 waits for the Global Cluster.

**Where:** `infra-live-edge/terraform/cloudfront.tf:26` (`bootstrap_region = var.backend_regions[0]`) and `:92` (`domain_name = local.regional_alb_fqdns[local.bootstrap_region]`). Failover is disabled via the checkov skip at `:46`. Authenticated traffic fails closed per region at `infra-live-edge/functions/jwt-validator-lambda.js.tpl:318-323`.

**Problem:** Every **login, Google sign-in, health** and hint-less refresh/logout request worldwide goes to the ALB in the first region of `backend_regions`. There is no failover: if that region is down, nobody can log in anywhere. Reordering `backend_regions` silently moves the bootstrap region.

> **register** is already partly spread: it uses the `X-Client-Location` hint (`tpl:295-298`). Only the paths above are pinned.

**Fix (C preferred, or B):**
- **C — viewer-country routing in Lambda@Edge.** Inject a country → location/region map (generated from `shared/routing.json` by `scripts/sync-routing.mjs`) and pick the bootstrap region from `CloudFront-Viewer-Country`, with an ordered fallback list. First confirm that the origin request policy on `/api/*` (AllViewerExceptHostHeader) forwards `CloudFront-Viewer-Country`.
- **B — Route 53 latency + health-checked record** (e.g. `api-bootstrap-<env>.<domain>`) across all regional ALBs, used as the bootstrap origin. Requires:
  - every regional ACM cert to cover that name;
  - the Lambda to set `Host` to it;
  - careful handling of non-idempotent `register` during failover.
- Either way, make the bootstrap list an **explicit variable** (`bootstrap_regions = [...]`) instead of taking `[0]` implicitly.
> ⏸ **Deferred to DB-01 Stage 2 (Global Cluster).** In the near term the DB is an M10/M20 replica set **in ap-south-1 only**, so an ap-south-1 outage is a total outage whatever the edge does. Failing login over to eu-west-1/us-east-1 adds little availability, and it adds cross-region DB latency to every login. Until Stage 2:
> - make the bootstrap region an apply-time choice (a named variable, not only `backend_regions[0]`);
> - see DEC-01.
>
> ✅ **Stage 1 implemented:** `var.bootstrap_region` is the `bootstrap_region` input of `terraform-live-edge.yml` / `terraform-live-all.yml`. `auto` (default) keeps the first region in `backend_regions`; a named region must be in `backend_regions`, or plan fails. It is **not** pinned to ap-south-1: the Atlas cluster is reachable from every backend region via its Mongo URI, so any deployed region can serve login (at the cost of cross-region DB latency). The choice is **per run**: a run that doesn't pass it (e.g. the daily scheduler) uses `auto`.
>
> Implement the full fix when the Global Cluster exists.

- **Hard prerequisite: DB-01 Stage 2.**
  - stg and prod each use one M10 Atlas cluster in ap-south-1, and dev/sbx one M0 there: every database is single-region. Spreading login across regions adds no availability while ap-south-1 holds the only database.
  - Even on the planned Atlas Global Cluster, `email_index` is unsharded on the **primary shard** (one zone), so login and register depend on that zone and the config servers.
  - Decide the primary shard's zone, and whether zones get electable nodes in a second region (multi-region zones). Otherwise accept that losing a zone's region loses those users.
- Per-IP login limits live in each region's Redis, so once bootstrap traffic is spread across N regions the effective limit is N× (see APP-01 and AUTH-04).

⚠️ **Pitfalls:**
- **CloudFront origin groups won't work here.** Origin failover only happens for GET/HEAD/OPTIONS requests, and `/api/*` allows all 7 methods (`cloudfront.tf:179`), so POST-based bootstrap paths can't fail over.
- Every bootstrap path except `/api/health` is a POST.
- Lambda@Edge already overrides `request.origin`, which bypasses group failover.

**Acceptance criteria:**
- **Stage 1 (now, interim):** `cloudfront.tf` takes the bootstrap region from `var.bootstrap_region` (default `auto` = `backend_regions[0]`); with a named region, changing the `backend_regions` selection doesn't move it, and a named region outside `backend_regions` fails the plan.
- **Stage 2:** with the bootstrap region's API scaled to 0 (in stg), login/google/register still succeed via another region.
- **Stage 2:** the bootstrap region selection is documented in `docs/infra-architecture-multi-region.md`.

---

### EDGE-02 — Origin-verify secret is plaintext in Lambda@Edge code 🔴

> 🔄 **Current code:** 🟡 Partial. The secret isn't in the template: `cloudfront.tf:28,95-101`, with header-copy tests in `jwt-validator-lambda.test.js:366-383`. The rotation runbook is in `docs/infra-operations.md` and hasn't been exercised yet.

**Where:**
- `infra-live-edge/terraform/lambda_edge.tf:37` passes `origin_verify_secret` into `templatefile`.
- `jwt-validator-lambda.js.tpl:100` holds `const ORIGIN_VERIFY_SECRET = ${jsonencode(origin_verify_secret)}`.
- The secret is also in the local zip (`lambda_edge.tf:27`), the CloudFront origin custom header (`cloudfront.tf:99-102`), the backend ALB rule (`infra-live-backend/terraform/alb.tf:118`, `values = [var.origin_verify_secret]`), and state.

**Problem:**
- Anyone with `lambda:GetFunction` can read the secret, and it's replicated to every edge region.
- Rotating it means redeploying backend and edge together, and requests fail while edge replicas propagate.

**Fix (simplest first):**
1. **Stop embedding it.** In an origin-request event, `request.origin.custom.customHeaders` already contains the origin's configured `x-origin-verify` header. When the Lambda re-points the origin with `setOrigin()` (`tpl:271-273`), copy that header from the incoming origin instead of using a constant. No Secrets Manager call is needed.
2. Support **two valid values** during rotation: the ALB rule `http_header.values` is OR-matched, so list current + next.
3. Write a rotation runbook in `docs/infra-operations.md`: add next to ALB → switch the CloudFront origin header → remove old.

⚠️ **Pitfalls if you choose Secrets Manager instead:**
- The call goes cross-region from every regional edge cache to us-east-1, which adds cold-start latency and makes us-east-1 a single point of failure.
- The current `timeout = 5` (`lambda_edge.tf:88`) is too low; origin-request allows up to 30 s.
- Lambda@Edge has no env vars.
- The value still remains in the distribution config and in state, so pair this with SEC-01.

**Acceptance criteria:**
- The rendered Lambda zip contains no literal secret.
- Rotation follows the runbook with zero 403s.
- Unit tests cover the header-copy path.

---

### EDGE-03 — 404s rewritten to 200 + `index.html` distribution-wide 🔴

> 🔄 **Current code:** 🟡 Partial. The rewrite is the `spa_rewrite` CloudFront Function on the SPA behaviour only (`cloudfront.tf:35-40`); `:195-198` only caches 404s. The acceptance checks need a deployed environment.

**Where:** `infra-live-edge/terraform/cloudfront.tf:209-214`

```hcl
custom_error_response {
  error_code            = 404
  response_code         = 200
  response_page_path    = "/index.html"
  error_caching_min_ttl = 0
}
```

**Problem:**
- `custom_error_response` applies to **every** behaviour. Any API 404 (e.g. children's `404 child_not_found`) reaches the client as **200 with an HTML body**.
- Missing Vite chunks under `/assets/*` also come back as 200 HTML, because the SPA bucket grants `ListBucket` (`infra-live-frontend/terraform/s3_policy.tf:40-45`) and so returns 404. The browser then raises a MIME-type error instead of a detectable 404 (see CI-07).

> Missing `/app-assets/*` objects return **403**, not `index.html`: that bucket policy grants only `s3:GetObject` (`infra-live-edge/terraform/s3_backend_policy.tf`). There is no `/uploads/*` origin, because child photos are served by presigned S3 URLs (EDGE-05), so `/uploads/*` falls through to the frontend bucket and gets its 404 (`cloudfront.tf`, the comment above the ALB origin).

**Fix:**
- Remove the distribution-wide `custom_error_response`.
- Add a **CloudFront Function** (viewer-request) on the default `/*` behaviour that rewrites extensionless paths to `/index.html`. No other function is attached there today.
- Attach it **only to the default behaviour**; the other paths have their own behaviours. `/assets/*` and `/uploads/<undeployed-location>/…` are served by the default behaviour, so inside the function rewrite **only** when the URI has no file extension **and** doesn't start with `/uploads/`, `/app-assets/`, `/api/` or `/assets/`.

**Acceptance criteria:**
- `GET /api/v1/<nonexistent>` → 404 JSON.
- `GET /some/spa/route` → 200 `index.html`.
- `GET /assets/missing.js` → 404.
- `GET /uploads/<missing>` → 403/404, never `index.html`.
- After the first deploy, the published function behaves the same in the real CloudFront runtime as in the Node unit tests (`spa-rewrite.test.js`). `/Login` → `/index.html`; `/assets/x.js` and `/api/v1/x` unchanged:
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

### EDGE-04 — Edge JWT validation gaps 🟡

> 🔄 **Current code:** ✅ Done (see the `iss`/`aud` note below): `jwt-validator-lambda.js.tpl:78` (keys built once), `:208-245` (alg, kid, iss, aud, exp, leeway), `:390` (type). On the backend the checks are in `backend/common/authz.py:56,240-251`.
>
> Every acceptance criterion is met. The edge tests (`jwt-validator-lambda.test.js`, the `EDGE-04:` cases) cover no `exp`, a refresh token, a bad `alg`, no or unknown `kid`, the leeway, `nbf`, and `iss`/`aud`. The backend's `test_bad_tokens_are_401` (`backend/common/tests/test_authz.py`) covers a token with no `exp`, `type`, `iss` or `aud`, next to no or unknown `kid`, expired, and a refresh token. Fix 5 is done too: there is no `DEFAULT_KID` or `jwt_key_id`.
>
> **Fix 4, a JWKS: not planned (owner's decision).** Rotation stays a Terraform apply: several `kid`s are accepted at once (APP-02), so a rotation logs nobody out, and with one admin rotations are rare and planned. A JWKS would make Lambda@Edge fetch keys from auth in the bootstrap region on every cold start at every edge location: added latency, and a failure mode with no good answer (refuse every token, an outage, or accept unchecked ones). Worth revisiting only if many independent verifiers appear or keys must rotate automatically.

**Where:** `jwt-validator-lambda.js.tpl:165-199` (`verifyJwt`), `:170` (`const kid = header.kid || DEFAULT_KID`), `:194` (`if (payload.exp && now > payload.exp)`), `:300-316` (authenticated-path check).

> The backend issues `type`, `exp` and `kid` on every token and rejects non-access tokens (`backend/common/authz.py`). A refresh token used as Bearer **passes the edge but is rejected by the backend**, so this is wasted capacity, not an auth bypass. Browsers send the refresh cookie only under `/api/v1/auth/` (`backend/common/cookies.py`).

**Gaps:**
- `exp` is optional, at the edge and in PyJWT `decode()`.
- The edge doesn't check `payload.type === 'access'` on authenticated paths.
- A missing `kid` falls back to `DEFAULT_KID`.
- `alg` is never read. This is safe today (RS256 is always used), but should be explicit.
- There is no clock-skew leeway.
- The PEM is parsed on **every request**, wasting CPU on every `/api` call.
- There is no JWKS; key rotation needs a Lambda redeploy. See also APP-02.

**Fix:**
1. **Edge:**
   - Require `exp`.
   - Require `payload.type === 'access'` on authenticated paths. Reuse the existing claim; no new `token_use` claim is needed.
   - Require `header.alg === 'RS256'`.
   - Reject a missing `kid` now: every token already has one and the longest lifetime is 24 h, so no staged rollout is needed.
   - Allow 30–60 s leeway.
   - Pre-build `KeyObject`s once at module load.
2. **Backend:** at every decode site, the rate limiter's included, add `leeway=30` and `options={"require": [...]}`:
   - **Merge** the new options with any existing `{"verify_exp": False}` options. Don't replace them, or refresh/logout and limiter keying start rejecting expired access tokens.
   - `require` lists differ per token type: `["exp", "iat", "sub", "type", "location"]` for access tokens, plus `jti` for refresh tokens. Apply them in `decode_token_of_type`, not in the shared `decode_token`.
   - The revocation check depends on `iat`.
   - PyJWT 2.15 also raises `ImmatureSignatureError` for a future `iat`. Tokens are minted in the bootstrap region and verified elsewhere, so the leeway also absorbs clock skew.
   - Cache the parsed key objects: today PyJWT re-parses the PEM on every encode and up to twice per request.
> ✅ **`iss`/`aud` implemented in one step**, not the three below. Every environment starts with a fresh database, so there are no live sessions to keep. `iss` = `<app_name>-<environment>`, `aud` = `<app_name>-api`, stamped by the backend's `_encode()` and required by `decode_verified()` and the Lambda's `verifyJwt()`. Both values are built by Terraform from the same expressions in `infra-live-backend/terraform/ecs.tf` and `infra-live-edge/terraform/lambda_edge.tf`. Use the three-step order below for an environment that does have live users.

3. **Optional `iss`/`aud` (three-step rollout):**
   1. Deploy decoders that accept tokens **with or without** the claims: `options={"verify_aud": False}`, then check `aud`/`iss` manually when present.
   2. Start issuing tokens with `aud`/`iss`.
   3. After the longest token lifetime (24 h), switch to `audience=`/`issuer=`.

   Don't pass `audience=` first: in PyJWT 2.15, `decode(audience=...)` on a token **without** `aud` raises `MissingRequiredClaimError`, so that order causes a global 401.
4. **Longer term:** a JWKS (see APP-02) so rotation needs no redeploy. *(Not planned: see the note above.)*
5. Once a missing `kid` is rejected, remove the dead `DEFAULT_KID` and `jwt_key_id` template variable (`tpl:60`). This also resolves L15's `${jwt_key_id}`.

⚠️ **Pitfall:** PyJWT raises `InvalidAudienceError` when a token carries `aud` and `decode()` is called without `audience=`. Issuing `aud` before the decoders are updated produces a **global 401**.

**Acceptance criteria:**
- Edge tests:
  - no `exp` → 401;
  - `type: refresh` on an authenticated path → 401;
  - `alg != RS256` → 401;
  - no `kid` → 401;
  - inside the leeway → allowed.
- Backend tests:
  - no `exp` → 401
  - no `type` → 401
  - unknown `kid` → 401 (requires APP-02's per-`kid` key lookup; implement together)
- Existing edge and backend tests that mint tokens without `exp`/`type` (e.g. `jwt-validator-lambda.test.js:196`, `signJwt({ location: 'eu' })`) are updated.

---

### EDGE-05 — `/uploads/*` (child photos) is public and edge-cached 🟠

> 🔄 **Current code:** ✅ Done (see the implementation note below): presigned GET URLs from `presign_get`, `backend/common/uploads.py:216-222`, and CloudFront has no uploads origin (`cloudfront.tf:71-75`).

**Where:** the `/uploads/*` behaviours of `infra-live-edge/terraform/cloudfront.tf` (the comment called these "semi-public"), and the permanent CDN URLs the backend returned for photos (photo URLs are now built in `backend/common/uploads.py`).

> The stored fields are `children.avatar_url` and **`ninety_day_plans.photos: dict[str, list[str]]`**. `photo_url` is only a presign response field. Also, **delete flows never delete S3 objects** (see PRIV-02), so a "deleted" photo stays reachable by URL indefinitely, not just for the 24 h edge TTL.

**Problem:**
- Children's photos have no auth and are cached at the edge (CachingOptimized, up to 24 h).
- Anyone with a URL can fetch them, which is a privacy and compliance risk.
- Deleted photos stay at the edge for up to 24 h, which conflicts with the "delete all data" flow.

> Keys are **unguessable**: upload keys end in `uuid.uuid4()` (`backend/common/uploads.py:152`).

> ✅ **Implemented with S3 presigned GET URLs instead of CloudFront signed URLs.** CloudFront signing needs its own RSA key pair, key group, a key-ID hand-off between stacks, a staged rollout and its own rotation. Presigned GETs are signed with the API task role's temporary credentials, so there's nothing to manage. Accepted trade-offs: photos aren't edge-cached, each read returns a new URL (no browser cache reuse), and a URL can end early (worst case about 15 min) if the role's credentials expire first. There are no `/uploads/*` CloudFront behaviours, origins, OAC or bucket policies, so the bucket is readable only through presigned URLs. Photos are stored as keys only, with the per-child ownership check (APP-08) and the same-named API fields. See `docs/infra-operations.md` "Photo URLs (EDGE-05)".

**Fix (signed URLs recommended):**
1. **CloudFront signed URLs** with a trusted key group on `/uploads/*`:
   - Store only the **S3 key** in Mongo, not a permanent URL, and sign on every read with a short TTL (e.g. 15 min–1 h).
   - Use signed **URLs**, not cookies: the mobile app has no cookie jar.
   - **What the key-only migration touches:**
     - **Data:** `children.avatar_url`, which is also in the children list projection; and `ninety_day_plans.photos.*[]`.
     - **Schemas:** `ChildResponse`, `ChildCreate`, `ChildPatch`, `NinetyDayPlanPatch`, `NinetyDayPlanResponse`, `AvatarPresignResponse`, `NinetyDayPlanPhotoPresignResponse`.
     - **Endpoints that must sign on read:**
       - `GET /children` (up to 200 per call, so sign in a batch with a cached signer)
       - `GET /children/{id}`
       - `PATCH /children/{id}` and `POST /children/{id}/progress` responses
       - `GET`/`PATCH /user/ninety-day-plan`
     - **Inputs:** both PATCH endpoints must accept **keys**, not URLs. Otherwise clients echo signed URLs back.
     - **Elsewhere:** `backend/openapi/*.json`, `docs/api.md:23,33`, `docs/static-assets.md:184-188`, and the web and mobile clients.
     - **Blind spot:** URLs stored inside `extra="allow"` blobs can't be enumerated; sweep for them with a regex during the migration.
2. On photo delete, issue a CloudFront invalidation for that key, or use a short TTL.
3. Alternative: JWT auth on `/uploads/*`. It needs a **new viewer-request** Lambda@Edge (origin-request doesn't fire on cache hits), and that function is limited to 5 s, 128 MB and a 1 MB zip. Ownership can't be checked at the edge, because keys hold `child_id`, not the user `sub`. CloudFront Functions can't verify RSA.

⚠️ **Pitfalls:**
- Don't put the signature in the cache key. CloudFront validates signed URLs **before** the cache lookup, so adding the signature to the key only destroys the hit rate.
- Don't reuse the existing origin-request function: its `setOrigin` would re-point uploads at the ALB.

**Acceptance criteria:**
- An unsigned or expired `/uploads/...` request → 403.
- Web and mobile still display photos.
- A deleted photo is unreachable within the chosen TTL.

---

## Security & secrets

### SEC-01 — Secrets stored in Terraform state 🟠

> 🔄 **Current code:** 🟡 Partial. Valkey uses IAM auth (`modules/redis/main.tf`), so there is no Redis AUTH token. **The service-token private keys are out of state:** `scripts/service-token-keys.sh` makes each Ed25519 pair with OpenSSL outside Terraform (private key through a 0600 temp file, never an argument or the log) into SSM, `<service>/service_token/<kid>/{private,public}`. `terraform-live-backend` runs it before every plan (creating only what's missing) and deletes the pairs after a destroy. Terraform reads only the public keys (`data.aws_ssm_parameter`) and builds the private parameter's ARN for `INTERNAL_SIGNING_KEY` and the execution role, so no private key is in state or a plan; there is no `tls_private_key` or tls provider. Kid versions are in `service-token-versions.json`, read by both. `service-token-keys.test.sh` (22 tests) covers create, re-run, a half-written pair, rotation, errors and destroy. **Still open:** the scheduler PAT in state (`infra-live-scheduler/terraform/secrets.tf`, a Secrets Manager value Terraform writes).
>
> Also open:
> - **Fix 1, state bucket hardening:** no customer-managed KMS key and no IAM limit on the state keys; `docs/environments.md` only asks for versioning.
> - **The origin-verify secret is in state,** through the ALB listener rule (`alb.tf:24`, `origin_verify_values`) and the CloudFront `custom_header` (`infra-live-edge/terraform/cloudfront.tf:99-100`). As fix 2 says, it relies on fix 1.
>
> Moot (IAM auth, no Redis token): fix 2's Redis bullet and fix 3 (SEC-05's Redis token).

**Where:**
- Redis token: `infra-live-backend/terraform/elasticache.tf:78`, passed via `terraform-live-backend.yml:287-291`.
- Origin secret: `alb.tf:118` and the edge stack; passed via `terraform-live-backend.yml:94` and `terraform-live-edge.yml:103`.
- GitHub PAT: `infra-live-scheduler/terraform/secrets.tf:34`, passed via `terraform-live-scheduler.yml:99`.

> `sensitive = true` is set on all three variables (`infra-live-backend/terraform/variables.tf:76,82`, `infra-live-edge/terraform/variables.tf:90`, `infra-live-scheduler/terraform/variables.tf:57`), and only text plans are uploaded. Values are redacted in plans but **still in state**. `ignore_changes` does **not** keep a value out of state.

**Fix:**
1. **State bucket hardening:** a customer-managed KMS key, versioning, public-access block, and `s3:GetObject` on state keys limited to the Terraform roles. The bucket is created manually, so codify it (or document it) in a bootstrap stack.
2. **Write-only attributes.** Terraform ≥ 1.11 and AWS provider 6.x support these, and this repo pins `required_version = "~> 1.16.0"` and AWS `~> 6.28` (`secret_string_wo` needs provider ≥ 5.87).
   - PAT: `aws_secretsmanager_secret_version` with `secret_string_wo` + `secret_string_wo_version`.
   - Redis: check whether `aws_elasticache_replication_group` supports a write-only auth token in the pinned provider. If not, manage the token outside Terraform: an RBAC user group (Valkey/Redis 7) with passwords set by a pipeline step, or `auth_token_update_strategy = "ROTATE"` via CLI.
   - Origin secret: EDGE-02 removes it from the code. For the ALB rule and the CloudFront header it remains in state, so rely on (1).
3. Pair with SEC-05 (two sources of truth for the Redis token).

**Acceptance criteria:**
- `terraform state pull` shows no plaintext PAT.
- The PAT (and any other migrated secret) is **rotated** after the switch to write-only, because older state object versions still hold the old value, especially once bucket versioning is on.
- Any remaining secrets in state are protected by KMS + IAM, and this is documented.

---

### SEC-02 — WAF logs capture tokens and cookies 🟠

> 🔄 **Current code:** ✅ Done in code. `aws_wafv2_web_acl_logging_configuration.main` (`infra-live-edge/terraform/waf_logging.tf`) redacts the `authorization` and `cookie` headers and keeps only `BLOCK`, `COUNT` and `EXCLUDED_AS_COUNT` requests. **The log bucket expires them:** `aws_s3_bucket_lifecycle_configuration.global_logging` deletes `waf-logs/` and `waf-logs-errors/` objects after `waf_log_retention_days` (default 90) and aborts incomplete uploads after 7 days, on the manually created bucket, which stays. It's the bucket's whole lifecycle configuration, so any other rule goes there too (`docs/environments.md`). CloudTrail logs keep no expiry. Logging is prod-only (`enable_waf_logging`); the acceptance check (`REDACTED` in a record) needs a prod apply.

**Where:** `infra-live-edge/terraform/waf_logging.tf:82-87` has no `redacted_fields` and no `logging_filter`. Logging is prod-only. (`X-Origin-Verify` isn't exposed, because it's added after WAF.)

**Fix:**
- Add `redacted_fields { single_header { name = "authorization" } }` and `{ name = "cookie" }`.
- Add a `logging_filter` keeping BLOCK/COUNT only.
- Add lifecycle expiry on the (manual) log bucket. Its lifecycle isn't visible in code, since only CloudTrail statements are at `:96-123`.

**Acceptance criteria:** WAF log records show `REDACTED` for the `Authorization` and `Cookie` headers.

---

### SEC-03 — Scheduler: broad classic PAT and raw-event dispatch 🟠

> 🔄 **Current code:** ✅ Done.
> - **Fix 1, the token:** `GIT_ACTIONS_PAT` is a fine-grained token for this repository only, with Actions: Read and write and nothing else, which covers both the run listing and the dispatch. The docs and code comments say so (`docs/environments.md`, `docs/ci-cd.md`, `docs/stg-first-deploy.md`, `terraform-live-scheduler.yml`, `infra-live-scheduler/terraform/secrets.tf` and `variables.tf`). It is saved as the `GIT_ACTIONS_PAT` environment secret; each environment's Secrets Manager copy picks it up on its next `terraform-live-scheduler` apply.
> - **Fix 2:** the invoke event chooses only the action. `infra-live-scheduler/lambda/dispatcher.py` (`build_dispatch`) accepts exactly `{"action": "apply"}` or `{"action": "destroy"}` and builds the rest from the stack: the ref, the environment and the regions are the function's `DISPATCH_REF`, `DISPATCH_ENVIRONMENT` and `DISPATCH_BACKEND_REGIONS` (`terraform/lambda.tf`). Anything else, and any function configured for prod, is refused before the token is read; the failure alarm sees it. The schedules send only the action (`scheduler.tf`).
> - **No prod scheduler:** `variables.tf` accepts dev, sbx and stg only, `terraform-live-scheduler.yml` doesn't offer prod, and there is no `tfvars/prod.tfvars`. A dev scheduler can only start or stop dev.
> - **Fix 3:** the scheduler role's trust requires `aws:SourceAccount` (this account) and `aws:SourceArn` (this stack's schedule group).
> - **Fix 4:** not needed. Whoever can invoke the function can only start or stop that stack's own non-prod environment from the default branch, which is what the schedule does anyway.
> - **Tests:** `lambda/test_dispatcher.py` (12: a forged prod destroy, an event naming its own environment or ref, unknown actions and a prod-configured function are all refused without reading the token or calling GitHub); `tests/envs/*.tftest.hcl` check the function's dispatch settings, the action-only inputs, the scoped trust, and that prod is refused. checkov and tflint pass.
> - **Owner checks (outside the repo, so not verifiable from the code):** each scheduled environment's `terraform-live-scheduler` apply loads the fine-grained token into Secrets Manager; the old classic token is revoked in GitHub; and no prod scheduler stack exists in the prod account. The workflow can't select prod, so a leftover one has to be removed by hand (the resources `infra-live-scheduler/terraform` defines).

**Where:** `infra-live-scheduler/terraform/secrets.tf` (PAT), `infra-live-scheduler/lambda/dispatcher.py` (the dispatch payload, now `build_dispatch`), `infra-live-scheduler/terraform/scheduler.tf` (trust policy).

**Problems:**
- A classic `repo` + `workflow` PAT can push code to every repo the owner can reach.
- `dispatcher.py:26` forwards the **raw invoke event** as the dispatch payload. Anyone allowed to invoke the function can dispatch any `ref`, `action` or `environment`, including destroy.
- The role trust policy has no `aws:SourceAccount`/`aws:SourceArn` condition.

**Fix:**
1. Use a **fine-grained PAT**: this repo only, "Actions: read & write". A GitHub App also works but requires packaging PyJWT/cryptography into the Lambda.
2. Build the payload **inside** the Lambda from fixed values: workflow file, the default branch, and an allow-listed `action ∈ {apply, destroy}` and `environment ∈ {dev, sbx, stg}`. Reject anything else.
3. Add `aws:SourceAccount` + `aws:SourceArn` to the trust policy. For EventBridge Scheduler, `aws:SourceArn` is the **schedule-group** ARN (`aws_scheduler_schedule_group.main.arn`, form `arn:aws:scheduler:…:schedule-group/<name>`).
4. Audit IAM for `lambda:InvokeFunction` on `*`. A resource policy can't restrict same-account invokers, so Fix #2 (a server-built payload) is the actual control.

**Acceptance criteria:**
- Invoking the function with `{"environment": "prod", "action": "destroy"}` is rejected.
- The token can only dispatch workflows in this repo.

---

### SEC-04 — OIDC trust documented as `repo:…:*` with AdministratorAccess 🔴

> 🔄 **Current code:** ⏸ Deferred (owner's decision): to do later, not before the next releases. ⬜ Open. The wildcard trust is documented at `docs/ci-cd.md:221-222`, `frontend-app/README.md:942` and `docs/environments.md:155` (and `:171`).

**Where:**
- `docs/ci-cd.md:168` (`repo:YOUR_GITHUB_ORG/buddy-app:*`) and `:169` (AdministratorAccess).
- `frontend-app/README.md:929` uses the wildcard `sub`; `docs/environments.md:146` also attaches AdministratorAccess. (`environments.md:140-144` already scopes `sub` to `environment:<env>`, and `ci-cd.md:168` offers `environment:dev` as an alternative.)
- This contradicts the environment-scoped advice in `environments.md:140`.

**Problem:** With a wildcard `sub`, **any branch** (and potentially any workflow, including a PR from a collaborator) can assume the prod admin role. The role ARN isn't really secret, since it appears in logs and ARNs. This makes every other pipeline control (environment reviewers, branch rules) bypassable.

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

### SEC-05 — Secrets init step can overwrite rotated secrets 🟡

> 🔄 **Current code:** ✅ Done. Fix 1: `scripts/fill-service-secrets.sh` fails on any read error. Fix 2: only keys still `REPLACE_ME` are filled (`secret_json`); every other key keeps its value and needs no GitHub value, and a secret with nothing to fill isn't written. `fill-service-secrets.test.sh` covers it (15 tests: one placeholder among rotated keys, a later optional key, a removed GitHub value). Fixes 3–5 (the Redis token) are moot: Valkey uses IAM auth, with no token. The workflow and `secrets.tf` line numbers below are out of date.

**Where:** `.github/workflows/terraform-live-backend.yml:373-376`, and `infra-live-backend/terraform/secrets.tf:51-67`.

**Problems:**
- `get-secret-value … 2>/dev/null || echo '{"JWT_PRIVATE_KEY":"REPLACE_ME"}'`: any error (a throttle, an IAM issue) is treated as "placeholder". That triggers `put-secret-value` with the **entire** JSON from GitHub secrets and overwrites manually rotated values. A single placeholder key also overwrites every key.
- `REDIS_AUTH_TOKEN` has **two sources of truth**: the Terraform variable sets ElastiCache's token, while the Secrets Manager JSON (read by the tasks) is filled on first apply only. Rotating the GitHub secret changes Redis but not what the tasks use.

> A mismatched token does **not** crash anything. Tasks stay healthy and **silently** fall back to per-task in-memory limits (with 15–200 tasks, limits become 15–200× looser). The only signal is a warning log line, which may not even be emitted (OBS-04). Tasks must also restart to pick up a rotated secret.

**Fix:**
1. Fail on any error other than `ResourceNotFoundException`.
2. Merge per key: only fill keys whose value is still `REPLACE_ME`.
3. Have **one** source for the Redis token:
   - **Preferred:** a separately managed secret created **before** the backend stack (bootstrap stack or CLI). Both Terraform and the tasks reference it.
   - **Or:** generate it in Terraform (`random_password`, ≥ 16 chars), write it into the app secret, and pass it to ElastiCache. This accepts state storage under SEC-01's controls.

   ⚠️ Pitfall: reading the **same-stack** app secret with `data "aws_secretsmanager_secret_version"` doesn't work. On first apply it holds `REPLACE_ME` (10 chars), but ElastiCache needs ≥ 16 chars, so the apply fails. The value would also land in state anyway.
4. Rotate with `auth_token_update_strategy = "ROTATE"` (old and new tokens both valid), restart tasks, then `SET`.
5. Add a startup Redis AUTH check that emits a `RedisDegraded` metric, plus an alarm on it.

**Acceptance criteria:**
- A simulated `AccessDenied` on get fails the step.
- Rotating one key never changes the others.
- Rotating the Redis token updates both ElastiCache and the task secret with no limiter fallback.
- A wrong token raises an alarm within 5 minutes.

---

### SEC-06 — Secrets exposed job-wide to every step 🟡

> 🔄 **Current code:** ✅ Done. No job- or workflow-level `env:` holds a secret. `TF_VAR_origin_verify_secret(_next)` are set on the backend and edge `terraform plan` and `plan -destroy` steps only (their applies use the saved plan), and `TF_VAR_github_pat` on the scheduler's plan, apply, plan-destroy and destroy steps (it applies without a saved plan). The rotation warning reads `ORIGIN_VERIFY_SECRET_NEXT` in its script, since a step's `if:` can't read secrets. `GITHUB_ENV` carries non-secret values only, and every `setup-terraform` has `terraform_wrapper: false`. Rules in `docs/ci-cd.md` ("Rules every workflow follows").

**Where:** Terraform workflows set `TF_VAR_*` secrets in job-level `env:` (e.g. `terraform-live-backend.yml:85-99`) and through `GITHUB_ENV` (`:196-302`).

**Problem:** Every later step, including third-party actions such as `setup-terraform` and `upload-artifact`, can read the Redis token, origin secret and PAT. This compounds CI-04.

**Fix:**
- Pass secrets as step-level `env:` on the `terraform plan`, `plan -destroy` and `apply` steps only.
- Don't write secrets to `GITHUB_ENV`.
- Set `terraform_wrapper: false` on `hashicorp/setup-terraform`. Otherwise every later `terraform` call runs through the action's Node wrapper, which still sees the step env.

**Acceptance criteria:** No `secrets.*` in any job-level `env:`; no step writes a `secrets.*`-derived value to `$GITHUB_ENV`; `terraform_wrapper: false` is set.

---

### SEC-07 — `${{ }}` interpolated directly into `run:` 🟡

> 🔄 **Current code:** ✅ Done. No `run:` script in any of the 14 workflows contains `${{ }}`: every value (inputs, `vars.*`, `matrix.*`, step outcomes) is mapped in the step's `env:` and used quoted, including `-var-file="tfvars/${ENVIRONMENT}.tfvars"`; `github.sha` and `github.repository_owner` use the runner's `GITHUB_*` variables. The five reusable workflows (`terraform-live-backend`, `-edge`, `-frontend`, `deploy-live-backend`, `-frontend`) start with a `validate` job without `environment:` that checks `environment`, `action`, the regions against `shared/routing.json` and the edge's `bootstrap_region` (`scripts/workflow-inputs.sh`, 30 tests in `workflow-inputs.test.sh`, run by `check.sh` and `check.yml`). The sixth reusable workflow, `terraform-live-all.yml` (`workflow_call` at `:74`), validates its regions in its `regions` job (`:112`, `scripts/workflow-inputs.sh`). Checked with a YAML scan of every `run:` (no expressions) and actionlint (no new findings); zizmor wasn't run locally. The "Where" list below is what the review found.

**Where (representative; fix every occurrence):**
- `terraform-live-edge.yml:144,171,216,222` (`echo '${{ inputs.backend_regions }}'`)
- `terraform-live-backend.yml:149-157,195-199,263-266,312-313,323,407`
- `terraform-live-frontend.yml:118-119,136-137,147,176`
- `terraform-live-scheduler.yml:140-141,151-152,162,187,213`
- `deploy-live-backend.yml:99,127,158-162,230-233,244,267,353`. The git branch name at `:159` can contain `$(...)`.
- `promote-live-backend.yml:79-80,157,345,446,531`
- `restart-live-backend.yml:84,108`
- `deploy-live-frontend.yml:82-85,104-105,143,149,158,182-186`. `s3_bucket` comes from SSM.
- `build-android-apk.yml:77-80,122-123`, `build-ios-ipa.yml:84-87,122-123,315`
- Every Terraform workflow's `-var-file=tfvars/${{ inputs.environment }}.tfvars`, which allows path traversal via `workflow_call`.

**Problem:** The `workflow_dispatch` inputs are `choice` types, which is low risk. But `workflow_call` string inputs, step outputs, SSM values and branch names are injected into shell unescaped. See CI-10 for the exploitable case.

**Fix:**
- Map every expression to `env:` and reference it as `"$VAR"` (quoted).
- In reusable workflows, validate `environment` against `^(dev|sbx|stg|prod)$` and regions against the allow-list in a **separate first job without `environment:`**, as `promote-live-backend`'s `validate` job already does. A step can't do this: `environment:` and its secrets are resolved before any step runs.

**Acceptance criteria:** `zizmor .github/workflows` reports no `template-injection` findings, or `actionlint` reports no expression inside `run:` scripts.

---

### SEC-08 — GuardDuty Runtime Monitoring doesn't cover Fargate 🟠

> 🔄 **Current code:** ⏸ Deferred (owner's decision): to do later, not before the next releases. ⬜ Open. Neither `infra-live-backend/terraform/security.tf:26-31` nor `infra-live-edge/terraform/security.tf:35` enables `ECS_FARGATE_AGENT_MANAGEMENT`.

**Where:** `infra-live-backend/terraform/security.tf:26-31`, and the same pattern in the edge stack's us-east-1 detector.

**Problem:** `RUNTIME_MONITORING` is enabled without `additional_configuration { name = "ECS_FARGATE_AGENT_MANAGEMENT", status = "ENABLED" }`. No GuardDuty agent is injected into the Fargate tasks, so the runtime coverage that `docs/aws-cost-estimate.md` budgets for **doesn't exist**.

**Fix:**
- Add the `ECS_FARGATE_AGENT_MANAGEMENT` additional configuration on both detectors.
- Confirm the GuardDuty-managed VPC endpoint is created. GuardDuty creates it itself when automated agent configuration is on; *uncertain*, so verify in stg. Tasks must also be able to pull the sidecar image from ECR (via NAT or the ECR endpoints).

**Acceptance criteria:** After forcing a new ECS deployment (the agent sidecar is only injected into newly started tasks), GuardDuty console → Runtime coverage shows the ECS clusters as "Healthy".

---

### SEC-09 — CloudTrail design 🟡

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases.

> 🔄 **Current code:** ⬜ Open. `is_multi_region_trail = false` (backend `security.tf:53`, edge `security.tf:52`), and `s3.tf:129-150` (the backend CloudTrail bucket statements) has no `SourceArn`; nor has the edge's `infra-live-edge/terraform/waf_logging.tf:145-160`.

**Where:**
- `infra-live-backend/terraform/security.tf:53` (`is_multi_region_trail = false`) plus the edge stack's us-east-1 trail.
- `infra-live-backend/terraform/s3.tf:101-123` (CloudTrail bucket statements).

**Problems:**
- Trails exist only in backend regions + us-east-1, so activity in any other region is unaudited.
- With a us-east-1 backend there are two trails in the same region. The second trail's management events are billed.
- The bucket policy has no `aws:SourceArn` condition, which leaves a confused-deputy risk.

**Fix:**
- Replace them with **one multi-region trail**, ideally an AWS Organizations trail, owned by a long-lived account-level stack (see DR-02), with log file validation.
- Add `aws:SourceArn`/`aws:SourceAccount` conditions to the bucket policy.

**Acceptance criteria:** One trail with `IsMultiRegionTrail=true`; the bucket policy carries a source condition.

---

## Application issues that affect infra

### APP-01 — IP rate limits use the spoofable leftmost `X-Forwarded-For` 🟠

> 🔄 **Current code:** 🟡 Partial. The client IP comes from `CloudFront-Viewer-Address`, port stripped (`backend/common/audit.py`, used by `backend/common/limiter.py`). **IPv6 is counted per /64** (`client_key`, buddy-common 0.31.0): rotating addresses inside one /64 doesn't reset the per-IP limits or the login throttle, an IPv4-mapped address counts as its IPv4 one, and the audit log keeps the full address. Still to check in a deployed environment: whether the origin request policy forwards that header (otherwise the limiter falls back to the ALB's IP).
>
> The code takes the alternative in fix 3: `source_ip` reads `CloudFront-Viewer-Address` and strips the port with `rsplit(":", 1)` (`backend/common/audit.py:77-78`), else the peer address. There is no `X-Forwarded-For` handling. So fixes 1, 2 and 5 (`TRUSTED_PROXY_HOPS`, `xff_header_processing_mode`, `_get_client_ip` and the leftmost-IP limiter test) don't apply, and nor do the uvicorn pitfalls below. Fix 4 (IPv6 /64) is done.

**Where:** the rate limiter's client-IP lookup (`return forwarded.split(",")[0].strip()`); now `source_ip`, `backend/common/audit.py`.

**Problem:** CloudFront and the ALB **append** to `X-Forwarded-For`, so the leftmost entry is whatever the client sent. An attacker rotates fake values and bypasses every per-IP limit, including the unauthenticated **login/register** buckets (credential stuffing). The code comment ("standard proxies prepend") is wrong.

**Header chain:** CloudFront appends the viewer IP, then the ALB (default `append` mode) appends the CloudFront edge IP. The backend therefore sees `<client-supplied…>, <viewer>, <cf-edge>`, so **`XFF[-2]`** is the real viewer on AWS.

**Fix:**
1. Add a `TRUSTED_PROXY_HOPS` setting: 2 on AWS (CloudFront + ALB), 1 in docker-compose (nginx, `frontend/nginx.conf:35`, `$proxy_add_x_forwarded_for`). Take `XFF[-TRUSTED_PROXY_HOPS]`. If there are fewer entries than that, use the peer address, **never** `[0]`.
2. Pin `xff_header_processing_mode = "append"` on the ALB (`alb.tf`) so the hop count stays stable.
3. Alternative: forward `CloudFront-Viewer-Address`, after confirming the `AllViewerExceptHostHeader` policy at `cloudfront.tf:184` passes it. Strip the port with `rsplit(":", 1)`, because IPv6 contains colons.
4. Bucket IPv6 addresses by `/64`.
5. Rewrite the limiter test that asserts the leftmost behaviour, and add spoofed-XFF tests for 1 and 2 hops.

⚠️ **Pitfalls:**
- In uvicorn 0.34, proxy headers are **on by default** but trusted only from `127.0.0.1` (`forwarded_allow_ips` default), so the ALB peer's XFF is ignored and `request.client.host` is the ALB node IP. That's why `BEHIND_PROXY=false` would lump every user into a few shared buckets.
- **Don't use uvicorn's proxy trust to fix this.**
  - With `FORWARDED_ALLOW_IPS=*` it returns the leftmost (spoofed) entry.
  - With `--forwarded-allow-ips=<VPC CIDR>` it walks XFF right to left and returns the first untrusted hop. That's the **CloudFront edge IP**, which isn't in the VPC, so every user would be bucketed by edge IP.
  - Keep the IP logic in `_get_client_ip`.
- Per-IP limits are per region's Redis (EDGE-01).

**Acceptance criteria:**
- A forged `X-Forwarded-For` has no effect on the limiter key.
- In a deployed environment the limiter keys on the `CloudFront-Viewer-Address` IP, not the ALB peer.
- A request without that header falls back to the peer address.

---

### APP-02 — JWT key rotation logs everyone out 🟠

> 🔄 **Current code:** ✅ Done (see the tracker): the key is picked by `kid`, and an unknown `kid` gives a 401 (`backend/common/authz.py:85-86,238-240`). `JWT_PUBLIC_KEYS` is read at `:91-108`. The per-environment key check in the pipeline isn't needed: the per-environment `iss`/`aud` every service requires (`authz.py:56`) supersedes it.

**Where:**
- The backend's token decoding (now `backend/common/authz.py`) uses a single public key, derived from the region's own private key, and ignores `kid`.
- `docs/jwt-keys.md` describes "zero-downtime rotation".

**Problem:** At jwt-keys.md Step 3, every token signed with the old key fails at the backend (while the edge still accepts it), so all users in that region are logged out. The documented zero-downtime rotation is false.

**Fix:**
- Backend gets `JWT_PUBLIC_KEYS` (a `kid` → PEM map, e.g. a JSON secret) and selects the key by the token's `kid` header at **every** decode site, the rate limiter's included. If the limiter isn't updated, users with old-`kid` tokens silently drop into IP buckets.
- Sign with the current key only.
- Keep the old public key until the maximum refresh lifetime (24 h) has passed.
- Align the edge's key map with it (the same `kid` → PEM map; a JWKS source is not planned, EDGE-04 #4).
- Reject an **unknown `kid`** with 401; never fall back to a default key.
- Cache the parsed key objects (see EDGE-04 #2).
- Update `docs/jwt-keys.md`. Note that the backend currently has **no** `JWT_PUBLIC_KEYS` setting at all; `jwt-keys.md:13` lists it as edge-only.

⚠️ **Pitfalls:**
- Login tokens are minted in the **bootstrap region** (`local.bootstrap_region`: the `bootstrap_region` input, or the first of `backend_regions` when `auto`; EDGE-01 interim) and verified in the **home region**. The `kid` → key map must be identical in **every** region. Switch the signer to the new key only after every region (backend and edge) holds the new public key.
- Use **different** key pairs in dev, stg and prod. Every service also requires `iss` and `aud` (`_REQUIRED_CLAIMS`, `backend/common/authz.py:56`), and the issuer is per environment (`JWT_ISSUER = <app>-<env>`, `infra-live-backend/terraform/services.tf:94`), so a dev token fails in prod even if the keys matched.

**Acceptance criteria:**
- A test signs with `kid=v1`, rotates to v2, and the v1 token still validates until v1 is removed.
- An unknown `kid` → 401.
- The per-environment `iss` checked by every service (`backend/common/authz.py:56`) keeps one environment's tokens out of another.

---

### APP-03 — LLM calls >60 s return 504 🟡

> 🔄 **Current code:** ✅ Done. There's no synchronous `/llm/invoke`: LLM calls run inside worker jobs (for example `backend/discover/app/generation.py:132`), so there is no 504 path. `deregistration_delay` is `llm_timeout + 30` (`alb.tf:43`). SDK retries are off (JOB-02). **Fix 2 is done (buddy-common 0.30.0):** one `invoke()` has one budget, `LLM_TIMEOUT_SECONDS`, across every fallback provider. Each provider gets what's left, and an `asyncio.timeout` ends the call there even when the SDK's per-read timeout wouldn't. So the longest call is what the worker's stop timeout and the ALB drain already allow (`+ 30 s`). **Fix 5 is done:** Gemini runs on the async `google-genai` 2.32.0 client (`client.aio`, no `retry_options`, so no SDK retries), like OpenAI and Anthropic. A timed-out Gemini call is cancelled instead of holding a thread, so it needs no thread pool, and a `MAX_TOKENS` stop is refused as a cut-off answer, as the other two do. `google-genai` needs httpx ≥ 0.28.1 and google-auth ≥ 2.56, so every service pins httpx 0.28.1 and auth pins google-auth 2.62.0. All nine services' tests pass at 100% coverage, and pip-audit finds nothing. Fixes 3 and 6 are settled by the worker design (no HTTP path waits on an LLM).

**Where:**
- `infra-live-backend/terraform/tfvars/prod.tfvars:29` (`llm_timeout_seconds = 90`) and the synchronous `/llm/invoke` route (there is none now: LLM calls run in worker jobs).
- `alb.tf` doesn't set `idle_timeout`, so the default of 60 s applies.
- `infra-live-edge/terraform/cloudfront.tf:113` (`origin_read_timeout = 60`).

**Problem:**
- Calls between 60 and 90 s return 504 to the user but still run, are paid for, and count against the user's limit.
- `deregistration_delay` defaults to 300 s, which slows deploys and scale-in.

> It's worse than the timeouts alone: neither SDK client sets `max_retries`, so OpenAI and Anthropic each **retry twice by default** on timeout or 5xx. One `/llm/invoke` can run about 3 × 90 s plus backoff, roughly **280 s**. Gemini runs as a sync call in `to_thread` and **can't be cancelled**.

**Fix:**
1. Set `max_retries=0` (or 1) on the OpenAI and Anthropic clients, and handle retries explicitly where you want them.
2. Wrap `invoke()` in `asyncio.timeout(total_budget)` so the whole call has one hard budget.
3. Make the budget fit the infra: lower `llm_timeout_seconds` (and the total budget) below 55 s, **or** raise ALB `idle_timeout` (e.g. 120) **and** CloudFront `origin_read_timeout`. Values above 60 s need a quota increase (up to 180 s).
4. Better: move long LLM calls to the async job + poll/stream model the worker already uses.
5. Gemini: use the async `google-genai` SDK. `google.generativeai` is deprecated.
6. Set `deregistration_delay` to about `total_budget + 10`, and uvicorn `--timeout-keep-alive` above the ALB `idle_timeout` (see TF-03).

**Acceptance criteria:**
- No timeout layer is shorter than the layer behind it.
- The total wall time of one `invoke` is capped (a test with a hanging provider returns within the budget).
- A test asserts the client `max_retries` setting.

---

### APP-04 — LLM limiter's Redis init latch is permanent 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.24.0). The latch is fixed: every Valkey user retries Valkey after 30 s (`backend/common/generation/llm_limit.py`, `backend/common/limiter.py`, `backend/auth/app/throttle.py`), and `common/tests/test_ops.py` brings Valkey back and sees the limits counted there again. Every fallback's log line has a top-level `valkey_degraded` field (`common.valkey.degraded`) naming what fell back: `rate_limits`, `llm_limit`, `login_throttle` or `authz_cache`. In the backend stack, a log metric filter on every runtime but the collector counts those lines into one metric, `Superpower/valkey` `ValkeyDegraded`, in every environment. The `valkey-degraded` alarm (where `enable_all_alarms`, so stg and prod) fires on two 5-minute periods in a row with any, so a single failover blip doesn't alarm. Tests: the four fallback tests assert the field, and the stack test asserts the filters and the alarm. The socket timeout stays 2 s: with the 30-second back-off, only the first request after Valkey goes away waits for it.

**Where:** the LLM limiter's Redis client setup (`_get_redis()` with `_redis_init_attempted`); now `backend/common/generation/llm_limit.py`.

**Problem:**
- If Redis is unreachable on first use, `_redis_init_attempted = True` and the client stays `None` for the **life of the process**.
- From then on, the **per-user LLM hourly limit** and the **session-cleanup lock** silently run without Redis, per task. With 15–200 tasks, LLM spend limits become 15–200× looser.
- Mid-request Redis errors on the LLM path don't latch, but each one costs up to a 2 s socket timeout.

**Fix:**
- Retry init with backoff and a circuit-breaker (half-open re-probe every N seconds) instead of a one-shot flag.
- Lower the socket timeout to about 200–500 ms on the hot path.
- Emit a `RedisDegraded` metric (also from slowapi's fallback) and alarm on it.

**Acceptance criteria:** A test starts with Redis down, then brings it up, and the LLM limiter uses Redis within N seconds without a restart. The degraded state raises an alarm.

---

### APP-05 — Sync Redis calls block the asyncio event loop 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.20.0).
> - `RateLimits` (`backend/common/limiter.py`) and auth's `LoginThrottle` (`backend/auth/app/throttle.py`) count through `limits.aio`, on redis-py's asyncio client (`implementation="redispy"`, same 2 s timeouts and IAM sign-in). A slow or unreachable Valkey holds up only the request being counted, not the event loop.
> - The API is `await limits.allow(…)` and `await throttle.is_blocked(…)`. The names are chosen on purpose: a call left un-awaited would be a coroutine, always truthy, and would silently let every request through.
> - The keys are `LIMITS:LIMITER/<prefix>/…`, and the Valkey commands `EVALSHA`, `INCRBY` and `EXPIRE`, which the RBAC users allow.
> - `common/tests/test_ops.py` checks that the loop keeps running other work while Valkey takes 0.2 s to answer. On the local stack, both the per-IP login limit and the login throttle counted in Valkey and answered 429.
> - The other Valkey users, the authz cache and the LLM hourly limit, also use the async client.

**Where:**
- The rate limiter's async dependency calls the **sync** redis client (2 s socket timeout); now `backend/common/limiter.py`, on `limits.aio`.
- slowapi's decorator wrappers on the async login/register/google/refresh/logout routes run sync storage calls on the event loop.
- `SlowAPIMiddleware` evaluates **no** limits on undecorated routes (there are no `default_limits`). It only touches Redis through `_storage.check()` while the storage is marked dead.

> The LLM `enforce` call and the cleanup-lock calls are offloaded to threads; only the slowapi paths block. A worse blocking call is Google token verification (AUTH-01).

**Problem:** With a single uvicorn process (TF-03), a slow Redis stalls **every** in-flight request on the task.

**Fix:**
- slowapi 0.1.9 **has no async storage support**. Use `limits.aio` strategies with `async+redis://…` (or `async+rediss://`) directly inside `rate_limit()`, and replace the slowapi decorators with those dependencies. Alternatively, wrap the sync calls in `await asyncio.to_thread(...)`.
- Then remove `SlowAPIMiddleware` and slowapi.
- Give `to_thread` work its own bounded executors. The default pool, min(32, cpu+4), is shared today by boto3, bcrypt (AUTH-04), Gemini (JOB-04) and the LLM limiter, so one slow dependency starves the others.

**Acceptance criteria:** A latency-injected Redis (500 ms) does not raise p99 latency of non-limited endpoints.

---

### APP-06 — Worker has no graceful shutdown 🟡

> 🔄 **Current code:** ✅ Done.
> - **Shutdown:** each `backend/<service>/worker.py` stops on SIGTERM after the job in hand and closes its clients. `WORKER_CONCURRENCY` and `claim_token` don't exist; jobs fence with `claim_id` (JOB-01).
> - **Stop timeout:** workers get `stopTimeout = min(llm_timeout_seconds + 30, 120)`, set in `infra-live-backend/terraform/services.tf` through `container.stop_timeout` in `modules/ecs-service` (validated to 2–120). That's 90 s in dev, sbx and stg and 120 s in prod: enough for an LLM call and the consumer's 20 s long poll, where ECS's default 30 s would kill a job mid-call. `llm_timeout_seconds` is validated to 10–90, so the 120 s cap always covers it. HTTP services keep the default: the ALB drains them first (`deregistration_delay`).
> - **Health check:** workers have one. `common/heartbeat.py` touches `<temp dir>/worker-heartbeat` every 15 s, and the container is unhealthy once the file is 60 s old.
> - **Checked:**
>   - module and stack `terraform test` (worker `stopTimeout` and health check; HTTP and collector unchanged; 121 refused);
>   - `common/tests/test_heartbeat.py` and every worker service's suite;
>   - on the local stack, the health check exits 0 in the grow, users and auth workers and 1 on a stale file;
>   - an idle worker stops cleanly on SIGTERM in 9 s.

**Where:** the worker process (no SIGTERM handler; now each `backend/<service>/worker.py`) and the worker task definition's `stopTimeout` (default 30 s; the Fargate maximum is 120 s).

**Problem:** On every scale-in and deploy, up to `WORKER_CONCURRENCY` (5) in-flight jobs are abandoned. They're re-claimed after about 5 minutes, and the LLM calls are paid for twice.

**Fix:**
- Handle SIGTERM: stop claiming new jobs, finish or release the in-flight ones, then exit.
- Release **only** jobs this worker still holds (fenced by `claim_token`, see JOB-01), and don't count the release as an attempt.
- Close the Mongo client and call `aclose_clients()` on exit; neither happens today.
- Set `stopTimeout = 120` (the Fargate maximum) on the worker container.
- Make the scale-in step policy conservative (it already is).
- Add a worker container `healthCheck`: only the API has one (`ecs.tf:107`). Use a heartbeat file touched by each slot loop, so a wedged worker is replaced.

**Acceptance criteria:**
- Stopping a busy worker leaves no stale claims and causes no duplicate LLM calls.
- A worker whose slots are wedged is replaced by ECS.

---

### APP-07 — No upload size cap; orphaned objects never deleted 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.29.0).
> - **S3 enforces the size.** Photos go up as a presigned **POST** (`Uploads.presign_post`, `backend/common/uploads.py`). Its signed policy pins the exact key and `Content-Type` and sets `content-length-range` to 1 byte–5 MB, so S3 refuses a bigger file, another key or another type. The presign routes (`POST /children/{id}/avatar/presign`, `POST /children/{id}/transform/photos/presign`) return `upload_url` and `upload_fields`.
> - **Clients.** Both apps send the fields, then the file, as a multipart form (`src/api/uploads.ts`). On a device, the mobile app sends the picked file by its URI as `{uri, name, type}`, the part React Native's `FormData` reads; Blobs are measured only for the 5 MB check before upload. The e2e journey scripts upload the same way.
> - **CORS.** The uploads buckets' CORS allows `POST` (`infra-live-backend/terraform/s3.tf`, asserted by the stack test), and so does the local Moto setup (`scripts/local-aws-setup.py`).
> - **Defence in depth.** The size and type are still checked after upload (`verify_uploaded`, which deletes a refused object). Orphans are swept, replaced photos deleted, and a child's purge removes its objects.
> - **Tests.** The `common` test uploads by form to a real Moto server and checks the signed policy's three conditions. Moto doesn't enforce `content-length-range` (an oversized POST was accepted there), so the 11 MB refusal itself is S3's, unproven until a deployed environment. The service tests assert the fields; the mobile tests check the fields come first and the file last, and the URI file part.
> - **Not checked:** an upload from a real device (React Native's form encoding of a `{uri}` part), and the local full journey, which wasn't run (it makes real LLM calls).

**Where:** the avatar and plan-photo presign routes (presigned **PUT**; now `Uploads.presign_post`, `backend/common/uploads.py`), `infra-live-backend/terraform/s3.tf` (lifecycle has no expiry of orphans).

**Problem:**
- A presigned PUT can't limit size, so a client can upload up to 5 GB per object.
- Every presign mints a new key, and replaced photos are never deleted, so storage grows forever (including children's data after "replace").

**Fix:**
1. Switch to a **presigned POST** with `content-length-range` (e.g. ≤ 10 MB) and conditions pinning the exact `key` and `Content-Type` (`eq`). Supporting changes:
   - S3 CORS allows only `PUT, GET` today (`infra-live-backend/terraform/s3.tf:12`), so add `POST`.
   - The web and mobile clients must switch to multipart-form POST.
2. Delete the previous object when a photo is replaced:
   - The task role has **no `s3:DeleteObject`** on uploads (`infra-live-backend/terraform/iam.tf:250`), so add it, scoped to `uploads/*`.
   - Deleting needs the old **key**, so do EDGE-05's key-only storage first.
   - The `photos` map is replaced **wholesale** on PATCH, so diff old against new to find removed entries.
3. Run a periodic orphan sweep: delete keys not referenced in Mongo and older than 24 h. Presign at 20/min mints keys that may never be used.
4. Delete the `uploads/{loc}/{child_id}/` prefix on child purge and account deletion (PRIV-02).

**Acceptance criteria:**
- An 11 MB upload is rejected by S3.
- Replacing a photo, or removing it from the plan map, deletes the old object.
- Orphans older than 24 h are swept.

---

### APP-08 — Any HTTPS URL accepted as a child's photo 🟡

> 🔄 **Current code:** ✅ Done.
> - **Keys only.** A photo is stored as an upload **key**, checked against this child and kind (`backend/common/uploads.py`, EDGE-05). An external, `http:` or `data:` URL isn't a key, so `PATCH /children/{id}` and the plan's photos refuse it with 422.
> - **CSP.** CloudFront's `img-src` (`infra-live-edge/terraform/response_headers.tf`) is `'self' data: blob:` plus each active region's uploads bucket (the presigned photo URLs), the same list `connect-src` uses, not any `https:` host. A URL elsewhere, such as a tracking pixel, isn't loaded.
>   - That covers every image the web app shows: `/app-assets/*` (self), generated avatars and FileReader previews (`data:`), a picked photo's preview (`blob:`), and the presigned photos. It doesn't show Google profile photos.
>   - The nginx copies of the CSP (`frontend/nginx.conf`, `.template`) include `blob:` too.
> - **Checked:** `terraform validate` and tflint on the edge stack, which has no tests of its own. The CSP itself is only exercised in a deployed environment.

**Where:** the child photo field validation (checks HTTPS only; photos are now upload keys checked in `backend/common/uploads.py`), combined with the CSP `img-src https:` (`infra-live-edge/terraform/response_headers.tf:88-89`).

**Problem:**
- A user can set a child's `avatar_url` to any external image, which allows tracking pixels or inappropriate content, rendered in the family's UI.
- `NinetyDayPlanPatch.photos` has **no URL validation at all**: `http:`, `data:` and external hosts are all accepted.

**Fix:**
- Accept only `https://{UPLOADS_CDN_DOMAIN}/uploads/{location}/{child_id}/…` in both schemas, or store only the key (pairs with EDGE-05).
- Tighten CSP `img-src` to `'self' data: blob:` (see L4).

**Acceptance criteria:** `PATCH /children/{id}` and `PATCH /user/ninety-day-plan` with an external, `http:` or `data:` URL → 422.

---

### APP-09 — No request-body size limit; uploads spooled before auth 🟠

> 🔄 **Current code:** ✅ Done. `backend/common/body_limit.py:20,30-60` caps every service's request body at 1 MiB (or the service's `MAX_BODY_BYTES`), applied in `backend/common/serve.py:114-122`.

**Where:** the audio upload route and the app setup (no body-size middleware); the cap is now `backend/common/body_limit.py`.

**Problem:**
- FastAPI parses the multipart body (Starlette spools it to disk) **before** resolving dependencies. So `rate_limit`, `get_current_parent` and the 10 MB check only run **after the entire upload has arrived**.
- An unauthenticated multi-GB upload fills Fargate ephemeral storage and ties up the single event loop. Large JSON bodies are parsed into memory the same way.
- WAF can't help here, because it only inspects the first 16–64 KB (WAF-01).

**Fix:**
- A pure ASGI middleware, added first, that:
  - rejects `Content-Length` > 11 MB on `/api/v1/audio/transcribe` and > 256 KB elsewhere with **413**;
  - counts streamed bytes for chunked bodies and aborts past the limit.
- Optionally run auth before reading the body for audio: parse the JWT from the header in the middleware.

**Acceptance criteria:**
- A 50 MB upload gets 413 with nothing written to disk.
- A chunked oversize body gets 413.
- An unauthenticated oversize upload never reaches the route.

---

### APP-10 — Child documents can grow without bound 🟠

> 🔄 **Current code:** ✅ Done. The child model rejects extra fields and bounds every field (`backend/children/app/main.py:231-260`), with 64 KB BSON caps in `transform/app/store.py:25` and `grow/app/main.py:489`. `visited_tabs`, the extras and `active_jobs` aren't on the child.

**Where:** the child schemas and the child `PATCH` (`$addToSet` on `visited_tabs`); now `backend/children/app/main.py`.

**Problem:**
- The 64 KB check covers only `__pydantic_extra__`. The declared free-text fields (`personality`, `strengths`, `hobbies`, `thinking_pattern`, …) have **no size limit**.
- Each PATCH can add another 64 KB of **new** extra keys, so a document grows toward MongoDB's 16 MB limit. Past that, every write to the child fails.
- `visited_tabs` grows without bound.
- Extras can set server-relevant fields such as `active_jobs` and `pending_personality_vm`.

**Fix:**
- Size-check the whole `model_dump()` (e.g. ≤ 64 KB per request).
- Add `max_length` to every str/list field; cap `visited_tabs` at about 20 entries × 50 chars.
- Cap the **number** of extra keys, and reject reserved names (server-owned fields). A silent strip of some reserved names isn't enough: cover `active_jobs` and `pending_personality_vm`, and turn the silent strip into a 422 to meet the acceptance criterion.
- Guard the stored size in the update (`$expr` with `$bsonSize` ≤ e.g. 256 KB).

**Acceptance criteria:**
- A 1 MB `personality` gets 422.
- 300 PATCHes with new keys can't push a document past the cap.
- Setting `active_jobs` via PATCH gets 422.

---

### APP-11 — Misc backend hygiene 🟢

> 🔄 **Current code:** ✅ Done. (a), (c), (d) and (g) are done; (e) is moot. **(b)** The rate limits and the login throttle use `MovingWindowRateLimiter` (the last N seconds, not the clock window), so a limit can't be spent twice across a window edge; the same Valkey keys and Lua access, so the RBAC rules are unchanged. **(f)** `build-android-apk` writes `app-assets/applications/android/latest.json` after each upload and keeps only the newest 5 APKs; `/downloads/apk` reads that one object (a bad pointer is a 503, none a 404) instead of listing every build.

| # | Where | Issue | Fix |
|---|-------|-------|-----|
| a | `/api/health` | `/api/health` publicly exposes branch and commit | Return only `{"status":"ok"}` publicly; put build info behind auth or on an internal path |
| b | slowapi config | Fixed-window limits allow a 2× burst at window edges | Use `moving-window` (or a sliding window in Lua, as the LLM limiter already does) |
| c | `requirements.txt` | `limits` package not pinned while `_hit` depends on slowapi private attributes | `slowapi==0.1.9` is already pinned; pin `limits` (5.8.0 installed, transitive), plus a test that would fail if those internals move |
| d | Google auth path | Errors logged with `exc_info=True` (token fragments and stack in logs) | Log the error **class only**. google-auth messages can contain the token itself (e.g. "Wrong number of segments in token: …"), so the message must not be logged either |
| e | Job enqueue | In-process `asyncio.Lock` used to close a TOCTOU window, which does nothing across tasks | See JOB-06 |
| f | `/downloads/apk` (now `backend/shared/app/main.py`) | `/downloads/apk` lists every APK on every request; the list grows forever with no lifecycle rule | Read a "latest" pointer object or SSM parameter; add a lifecycle rule |
| g | Motor | Motor is deprecated in favour of PyMongo's async API | Plan the migration (DB-02) |

---

## Backend application

> Findings from the full backend code review. These are **application** changes, but several block the infra plan:
> - DB-01 Stage 2 blocks EDGE-01.
> - DB-01 Stage 1 (M10/M20) caps TF-03's capacity.
> - JOB-01 blocks TF-03's Spot and concurrency changes.
> - PRIV-02 interacts with EDGE-05 and APP-07.

**Backend strengths (keep these):**
- Every child query is scoped by `{location, user_id}`, so someone else's child is simply not found, with tests in each service (for example `test_someone_elses_child_is_not_found` in `backend/children/tests/test_children.py`, `test_another_childs_job_is_not_found` in `backend/discover/tests/test_discover.py`).
- Workers scope their jobs and relays by region (`locations_for_region`, `backend/common/regions.py`).
- Cross-site writes are refused (`backend/common/origin.py`). There is no CORS middleware: the API is same-origin behind CloudFront, so browsers block cross-origin reads.
- An unhandled error returns Starlette's generic 500 with no stack trace, and a 422 doesn't echo the submitted values (`backend/common/validation.py`, PRIV-01).
- The APK download is a parent-only presigned GET with a 5-minute expiry (`backend/shared/app/main.py`).
- Upload keys lead with `location` (`uploads/{location}/{child_id}/…`, `backend/common/uploads.py`), consistent with edge routing. If a location is ever remapped to another region, its existing S3 objects stay in the old region's bucket; plan a copy job for that.

- Every response is `Cache-Control: no-store` unless its route sets its own (`backend/common/cache_control.py`, buddy-common 0.39.0). `common.serve` puts it outside everything else on both apps, so the body cap's 413 and an unhandled 500 get it too (`backend/common/tests/test_cache_control.py`).

### DB-01 — M0 → M10/M20 (ap-south-1) now → M30+ Global Cluster later 🔴

> 🔄 **Current code:** 🟡 Decided, not provisioned. **Stage 1 is M10 for prod** (the owner's choice), in ap-south-1, with compute auto-scaling up to M30 for CPU and RAM. stg is M10 too (for DB-05's Test Failover); dev and sbx stay on M0 by design.
> - **Connections:** prod's `mongodb_connection_budget` is 1050, 70% of M10's 1500 (this item's acceptance rule), and its max counts are lowered to fit: 93 tasks, 1023 connections at peak. The plan fails if they could exceed it (TF-03). Moving to M20 (3000, so 2100) is how prod grows past that; auto-scaling doesn't add connections.
> - **Atlas settings, in the console** (`docs/infra-operations.md`, "Atlas clusters"): Cloud Backup with continuous PITR, snapshot copy to a second region, storage auto-scaling, termination protection, and a timed test restore before go-live (practised on stg first, `docs/stg-first-deploy.md`).
> - **Already in place:** a database and a `MONGODB_URI` per service (`services.tf`), the user's own per service.
> - **Still open:** provisioning those clusters and their settings, and the test restore. Private connectivity is DEC-02 (done in code: PrivateLink). Runbook Step 0 doesn't apply: email ownership lives in auth's `email_index` collection, with no unique `(location, email)` index.
>
> How the Stage 1 fix steps below apply under the current code and operating model (one AWS account per environment, full apply/destroy, no data migrations):
> - **Step 4 (Atlas AWS CIDR at creation):** stg and prod use PrivateLink (`infra-live-backend/terraform/atlas.tf:2-14`), where the Atlas project CIDR doesn't matter. It is only needed if cross-region VPC peering is ever chosen (NET-01).
> - **Step 5 (users `api`/`worker`/`migrations`):** superseded. Each service has its own database user and `MONGODB_URI` (`MONGODB_URIS` in `terraform-live-backend.yml`). What's left is to verify least-privilege roles and TLS on the new clusters.
> - **Step 7 (runbook Step 0, the index drop):** superseded for Stage 1. Email ownership is auth's `email_index` collection, so the `(location, email)` unique index and worker filters cited in "Problem" below don't exist. Shard-key-compatible indexes and `location` in filters stay Stage 2 (Global Cluster) concerns.
> - **Step 8 (migrate data from M0):** doesn't apply. There are no data migrations, and dev/sbx stay on M0 by design. Instead: create the M10 clusters fresh, set `MONGODB_URIS` (each service's `MONGODB_URI`) and `ATLAS_PROJECT_ID`, then apply.

**Where:** `GLOBAL_ROUTING_MONGO.md:13-16`, `GLOBAL_ROUTING_MONGO_ATLAS.md`, `docs/infra-architecture-multi-region.md` (Deployment Order Step 0, "not started").

**Problem:**
- All prod regions use **one MongoDB Atlas M0 (free tier) cluster in ap-south-1**. M0 has:
  - no SLA, no cloud backups and no point-in-time recovery;
  - throttled operations;
  - a **500-connection** cap;
  - restricted features.
- Every request from eu-west-1 or us-east-1 crosses regions, about 120–250 ms per round trip.
- The Atlas runbook's Step 0 is the code's part, and it's in place:
  - a sharded collection's unique index must be prefixed by its **full shard key**, and every unique index on a to-be-sharded collection is `{location, _id}` (for example `backend/grow/app/store.py:117`, `backend/common/models.py:229`);
  - workers scope their work by region with `locations_for_region` (`backend/common/regions.py`).

**Plan (the agreed DB roadmap):**

| Stage | Cluster | Region(s) | What it gives | What it does **not** give |
|-------|---------|-----------|---------------|---------------------------|
| **0 (today)** | M0 free tier | ap-south-1 | — | Backups, SLA, connections, production suitability |
| **1 (near term)** | **M10 or M20 dedicated replica set** (3 nodes across 3 AZs) | **ap-south-1 only** | SLA; dedicated (non-throttled) resources; **Cloud Backup + continuous PITR**; private networking (peering/PrivateLink); compute auto-scaling; higher connection limits | Survival of an ap-south-1 outage; low latency for eu-west-1/us-east-1 backends; data residency; sharding (needs M30+); high throughput (M10/M20 are low-vCPU tiers) |
| **2 (future)** | **M30+ Global Cluster** (GEOSHARDED, one zone per backend region) | ap-south-1 + eu-west-1 + us-east-1 | Region-local reads/writes per location; residency; regional failure isolation | — |

**Fix — Stage 1 (now):**
1. Create the **M10 or M20** cluster in ap-south-1. Choose M20 if a load test (or the projected user count) shows M10 CPU or RAM saturating; the working set should fit in RAM.
2. Enable **compute auto-scaling** with a floor of M10/M20 and a ceiling of **M30**, so **sustained** growth scales the tier. Auto-scaling reacts over tens of minutes with a rolling resize, so it doesn't absorb spikes. M30's connection limit equals M20's (about 3,000), so the M30 ceiling adds CPU and RAM but no connection headroom. Enable storage auto-scaling.
3. Enable **Cloud Backup with continuous PITR**, and set **snapshot distribution (copy) to a second region** (ap-south-2 keeps it in India; e.g. eu-west-1 moves it to the EU, see `docs/data-residency.md`), so backups survive an ap-south-1 outage. Do a test restore and record the RTO.
4. **Private connectivity** (see DEC-02):
   - ap-south-1: **PrivateLink** (or VPC peering) from the backend VPC.
   - eu-west-1/us-east-1 (**only if DEC-01 = B**): cross-region VPC peering or a Transit Gateway path. This **requires NET-01** (unique CIDRs) first.
   - Set the Atlas project's **AWS CIDR for ap-south-1 before creating the Stage 1 cluster**; it can't be changed once a cluster exists (see DEC-02).
   - Until then, use the public endpoint with the IP allowlist and fix DR-02's NAT-IP churn.
5. Use **database users per service** (`api`, `worker`, `migrations`) with least-privilege roles, credentials in Secrets Manager (a `MONGODB_URI` per service), and TLS required.
6. Set the **connection budget** for the chosen tier (DB-02) and cap ECS max capacity to match (TF-03).
7. **Still do runbook Step 0 now** (unique-index redesign; `location` in every filter). It keeps the data shard-ready, so Stage 2 is a re-shard, not a rewrite.
   - ⚠️ Prerequisite: drop `location_1_email_1` and `growth_areas.location_1__id_1` **before** deploying the new `init_indexes()`. Otherwise it hits an index-options conflict and the API won't start (see DB-03).
8. Migrate the data from M0, preferably with Atlas's **in-place tier upgrade** (M0 → M10/M20; short downtime; check whether the connection string changes). Or use `mongodump`/`mongorestore` in a maintenance window. Whether live migration accepts an M0 source is *uncertain*. Update `MONGODB_URI` in Secrets Manager (and in all regions), then restart tasks.

**Fix — Stage 2 (later):**
1. Move to an **M30+ Global Cluster** with one zone per backend region.
2. Decide the primary shard's zone (it holds unsharded collections such as the `email_index`) and whether zones get electable nodes in a second region (multi-region zones).
3. Then implement EDGE-01, and revisit DEC-01, PRIV-03 residency and JOB-08.

**Acceptance criteria:**
- **Stage 1:**
  - The prod cluster is M10/M20 with auto-scaling up to M30.
  - Continuous PITR is on, snapshots are copied to a second region, and a test restore has been documented.
  - Private connectivity from ap-south-1 is in use.
  - p95 Mongo latency from ap-south-1 tasks is < 10 ms.
  - Peak connections at maximum ECS scale stay ≤ 70% of the tier limit.
  - Each service has its own database user and `MONGODB_URI`; least-privilege roles and TLS are verified on the new clusters.
  - Atlas termination protection is on. (The stg and prod M10 clusters are created fresh, with no migration from M0; dev/sbx stay on M0 by design.)
- **Stage 2:** each region's p95 Mongo latency is < 10 ms for its own locations.

---

### DEC-01 — Multi-region compute while the DB is single-region 🟠 (decision)

> 🔄 **Current code:** ✅ Decided and done: **Option A**, the owner's choice. `shared/routing.json` has `"served_from": {"stg": "ap-south-1", "prod": "ap-south-1"}` (generated into `backend/common/regions_data.py:13`; the per-environment override the pitfalls below ask for), since stg and prod each have one M10 in ap-south-1 reached by PrivateLink. The edge routes every stg and prod location to ap-south-1 (`infra-live-edge/terraform/routing.tf`). `locations_for_region` gives ap-south-1 every location there and refuses any other region (buddy-common 0.34.0). Terraform refuses prod's backend outside ap-south-1 and an edge `backend_regions` other than `["ap-south-1"]`, with a stack test. dev and sbx keep the three-region map. Recorded in `docs/infra-architecture-multi-region.md`. Leaving it: remove an environment from `served_from` once the Global Cluster exists.

**Context:** The edge routes users to eu-west-1/us-east-1 backends by location, but in Stage 1 every DB round trip from those regions goes to ap-south-1 (about 120–250 ms each). An API request typically makes several Mongo calls: auth/user lookup, the child lookup, then the read or write. So a European user served from eu-west-1 can be **slower** than if served directly from ap-south-1. Their data also physically lives in India either way.

**Options:**

| Option | Pros | Cons |
|--------|------|------|
| **A. Run backends in ap-south-1 only until Stage 2** (edge routes all locations to ap-south-1; other regions stay provisioned-but-off, or aren't deployed in prod) | Lowest DB latency per request; simpler JWT keys, rate limits, deploys and alarms; one connection budget; cheaper | Higher user↔API latency for distant users (one round trip, partly mitigated by CloudFront's backbone); no compute failover (but the DB is single-region anyway) |
| **B. Keep multi-region compute** | Ready for Stage 2; regional compute isolation | Several cross-region DB round trips per request; needs DEC-02 cross-region private networking + NET-01; triples the connection footprint against an M10/M20 cap; more operational surface |

**Recommendation:** **Option A** for prod until the Global Cluster, then switch the routing map back. Keep the multi-region Terraform and pipelines exercised in dev/stg so Stage 2 is just a config change. If you choose B, measure the p95 API latency from each region, and accept it explicitly. Under A, **don't deploy** the eu-west-1/us-east-1 prod backend stacks: "provisioned-but-off" still pays for NAT, ALB and Redis.

⚠️ **Pitfalls (Option A):**
- `shared/routing.json` is **one file for all environments**. Prod can't route everything to ap-south-1 while dev/stg stay multi-region unless routing becomes per-environment (e.g. `shared/routing.<env>.json`, or an env override applied by `scripts/sync-routing.mjs`).
- Remapping changes which locations each region serves. A region left with no locations makes `locations_for_region` raise `ValueError` at startup (`backend/common/regions.py`), so don't run backends there.
- Worker scoping (`locations_for_region`) follows the mapping, so ap-south-1 must cover every location. Otherwise eu/us jobs are never processed.

**Acceptance criteria:**
- The decision is recorded in `docs/infra-architecture-multi-region.md`, and the routing configuration matches it.
- If A: prod `backend_regions = ["ap-south-1"]`, prod (and stg) routing maps every location to ap-south-1, and dev/sbx routing is unchanged.

---

### DEC-02 — Private connectivity from backends to the ap-south-1 DB 🟠 (decision)

> 🔄 **Current code:** ✅ Decided and done in code: **PrivateLink in ap-south-1**, made end to end by Terraform (the owner's choice). stg and prod each have one M10 cluster there and are served from that region only (`shared/routing.json` `served_from`). `infra-live-backend/terraform/atlas.tf` creates Atlas's endpoint service (MongoDB Atlas provider 2.20.1, locked), the AWS interface endpoint in the private subnets (ports 1024–65535 from the service tasks only), and Atlas's acceptance of it, so a full destroy and re-apply needs no console step and no IP access list. `atlas_project_id` (the `ATLAS_PROJECT_ID` variable) is required wherever `served_from` applies; the project-scoped key comes from `MONGODB_ATLAS_PUBLIC_KEY` / `_PRIVATE_KEY`, on the plan and apply steps only. dev and sbx (M0, which has no PrivateLink) keep the public endpoint and the NAT-IP allowlist, accepted by the owner. Stack tests cover the endpoint, its security group, dev having none, and prod refusing an empty project. **Still to see:** the endpoint `Available` and tasks connecting, at the first stg apply (`docs/stg-first-deploy.md`).

**Context:** Atlas private endpoints (PrivateLink) are regional, created in the cluster's region. A single-region cluster in ap-south-1 can be reached privately from **ap-south-1** with PrivateLink or VPC peering. The other regions need one of:

| Option | Notes |
|--------|-------|
| **Atlas cross-region VPC peering** (Atlas supports inter-region peering on AWS) | Simple, but **requires a unique, non-overlapping CIDR** per backend VPC and for the Atlas CIDR (NET-01 gives every backend VPC its own) |
| **Transit Gateway / inter-region VPC peering into the ap-south-1 VPC + PrivateLink** | Also requires unique CIDRs (NET-01); more moving parts |
| **Public endpoint + IP allowlist (TLS + SCRAM)** | Works today, but has to track NAT EIPs. These churn on re-create (DR-02), so they need to be made static first |

**Recommendation:**
- If DEC-01 = A: PrivateLink in ap-south-1 only.
- If DEC-01 = B: NET-01 first, then Atlas cross-region peering.
- Either way, remove broad `0.0.0.0/0` allowlist entries, if any.

**Acceptance criteria:** No backend reaches Atlas over the public internet, or there is a documented, time-boxed exception with static EIPs.

---

### DB-02 — Mongo poll load, non-indexed claim, client defaults 🟠

> 🔄 **Current code:** ✅ Done (buddy-common 0.22.0).
> - **Claim index:** the claim's index is `(location, status, created_at)` (`backend/common/models.py`). The claim (`common/generation/jobs.py`, `claim_filter` + `CLAIM_SORT`) reads it in order and stops at the oldest due job, instead of sorting every due job in memory. Measured locally with 3,000 jobs (about 600 due): 6 keys and 6 documents read. `location` stays first, as the Global Cluster plan needs. A live-Mongo test fails if `explain()` ever shows a `SORT` stage.
> - **Poll jitter:** an idle worker waits `jobs.idle_wait(poll)`, 2 s ± 25%, so workers started together don't poll together. Used by discover, grow, transform and release.
> - **Socket timeout:** `ServiceSettings.mongo_client` sets `socketTimeoutMS=30000` alongside pool size 5, `appname` and the 5 s server selection. It's deliberately not the client-wide `timeoutMS`, which would end the outbox relay's change streams. Retries and write concern stay in the Atlas connection string.
> - **Checked:**
>   - every suite;
>   - on the rebuilt local stack, all four services' `jobs` have the new index, and the full journey completed all 9 generation jobs.
>
> The connection budget is part of DB-01, with the cluster tier.

**Where:** the worker's poll loop and job claim, the jobs index and the Mongo client setup; now `backend/common/generation/jobs.py`, `backend/common/models.py` and `ServiceSettings.mongo_client`.

**Problems:**
- **Polling:** every idle slot polls every 2 s with no backoff or jitter. At maximum scale that's 50 tasks × 5 slots ÷ 2 s ≈ **125 findAndModify/s per region** (about 375/s across three regions). It's also sustained, because scale-in removes only one task per 5 minutes.
- **Claim query:** `$or` with a `retry_after` range, plus `location $in`, plus a sort on `created_at` can't take its sort order from the index. Every claim does an in-memory **SORT** over all eligible jobs, and all slots fight over the same oldest document.
- **Client defaults:** `AsyncIOMotorClient` runs with the defaults:
  - `maxPoolSize=100`, so the API alone could open about 200 tasks × 100 × 3 regions ≈ 60k connections (M0 allows 500; even M50 caps far below that);
  - `serverSelectionTimeoutMS=30s`;
  - no socket timeout (reads can wait forever);
  - no `appname`;
  - write concern and retry settings come only from the URI. `.env.example:11` sets `retryWrites=true&w=majority`, but verify the real URI in Secrets Manager and set these explicitly in code.

**Fix:**
1. Idle backoff of 2 → 15 s with jitter, and **one poller per task** feeding the slots (or change streams on the paid tier).
2. Claim per location with **equality**. Store an `eligible_at` field (set to `created_at`, or to `retry_after` on retry), index `(location, status, eligible_at)`, and claim with `eligible_at <= now` sorted on `eligible_at`. Run one claim query per `$or` branch (`queued`, `result_ready`) instead of a single `$or`.
3. Explicit client options:
   - `maxPoolSize` derived from the Atlas connection limit ÷ (tasks × processes);
   - `minPoolSize` small;
   - `appname="api"`/`"worker"`;
   - `serverSelectionTimeoutMS≈5000`;
   - `timeoutMS` (CSOT) or `socketTimeoutMS`;
   - `w="majority"`, `retryWrites=True`, `retryReads=True`.
4. Migrate Motor → PyMongo async API (APP-11g).
5. On a dedicated tier, the worker can use change streams to **watch** `jobs` inserts (one stream per task) and fall back to slow polling. That removes almost all idle claim traffic.

**Connection and CPU budget for DB-01 Stage 1:** M10/M20 are low-vCPU tiers. Their connection limits are roughly **1,500 (M10) and 3,000 (M20)**; check the current Atlas limits page, because they change by tier and version. Atlas connection limits apply **per node**. With primary reads and writes (the default), almost all pooled connections land on the **primary**. Each client also opens about 2 monitoring connections per member (PyMongo 4.x: one monitor plus one RTT). Include the **deploy surge** (`deployment_maximum_percent`: 150%, or 200% for a service with one task; TF-03):

```
primary_conns ≈ Σ_regions Σ_services (max_tasks × surge × processes × (maxPoolSize + ~2))
target        ≤ 70% of the tier's per-node limit   (M10 ≈ 1,500; M20 ≈ 3,000; M30 ≈ 3,000)
```

Example on M10 (target about 1,050), assuming DEC-01 = A, so ap-south-1 only:
- 60 API + 20 worker tasks at maximum, 1 process each, surge 1.5
- `maxPoolSize=10`: 80 × 1.5 × (10 + 2) ≈ **1,440, over budget**
- `maxPoolSize=5`: 80 × 1.5 × (5 + 2) ≈ **840, within budget**
- or choose M20.

With DEC-01 = B (three regions), the same per-region numbers triple.

**Acceptance criteria:**
- `explain()` of the claim shows IXSCAN with no SORT stage.
- A load test at maximum ECS scale stays ≤ 70% of the tier's connection limit, and the tier's CPU stays < 70%.
- An idle cluster generates < 5 claim queries/s per region.
- `maxPoolSize` and the ECS maximum capacities are derived from the budget above and documented in `docs/infra-operations.md`.

---

### DB-03 — Index creation at startup in every task 🟡

> 🔄 **Current code:** 🟡 Code done (buddy-common 0.25.0); the acceptance check needs a deployed environment. The leader-locked background option, not a migration task:
> - **Startup makes only the collections.** Every service's `Runtime.prepare()` hands its `ensure_*` functions to `common.index_builds.prepare_database`. That creates the collections and validators at once (still needed before serving), but each `create_index` is only recorded.
> - **One build per release.** With a release (`GIT_SHA`, set in every image), a background task claims `index_builds/<service>:<release>` in the service's database, so once across every task and region, and runs one `createIndexes` per collection. Every other task waits for that build, then only checks the indexes exist (`list_indexes`). A restart or a promote of the same image builds nothing.
> - **Recovery.** A build left running for 30 minutes is taken over, and a failed one is retried by the next start, so `restart-live-backend` is the retry.
> - **Nothing stops a task.** A failed build (an option conflict, duplicates under a new unique index) or a missing index is logged with a top-level `index_problem` field, and the task keeps serving. Each runtime's log metric filter feeds `Superpower/mongo` `IndexProblems`, and the `index-problems` alarm (stg, prod) fires on any.
> - **Locally and in tests** (no `GIT_SHA`) the indexes are built at once.
> - **Tests:** 16 in `common/tests/test_index_builds.py`, against a real Mongo: one builder among five concurrent starts, a re-start skipping, a failure logged then retried after the fix, a missing index, a stale takeover, a follower's wait and time-out, a failing check. Plus the stack test, and all nine services' suites at 100% coverage.
> - **Runbook:** `docs/infra-operations.md` ("MongoDB indexes: built once per release").
> - **Not done:** proving the acceptance criterion (a new index on a 10M-document collection deploys with no task restarts) needs a deployed environment with that much data. Until a new index is built, queries that need it run unindexed, and a new unique rule isn't enforced.

**Where:** service startup (`init_indexes()` in lifespan, unguarded); now `common.index_builds.prepare_database`.

**Problem:**
- About 22 `createIndex` calls × up to 200 tasks × 3 regions run on every deploy.
- A **new** index on a large collection blocks startup until the build finishes, so the health check fails and the circuit breaker rolls back.
- An index-option conflict makes every task crash-loop.

**Fix:**
- Move index management to a **one-off migration task** in the deploy pipeline (an ECS `run-task` before the service update), or a leader-locked background task.
- At startup, only **verify** the indexes (log and alarm on missing ones) and don't fail.

**Acceptance criteria:** A deploy that adds an index to a 10M-document collection completes with no task restarts.

---

### DB-04 — Unindexed per-user deletes 🟡

> 🔄 **Current code:** ✅ Done. Every per-user collection has a `(location, user_id, …)` index (`backend/common/models.py:209,245`, `grow/app/store.py:107`, `children/app/store.py:75-77`).

**Where:** the per-user collections' indexes and `delete_account`'s deletes.

**Problem:**
- `children.delete_many({user_id, location})` can't use the partial indexes, because those require `is_deleted: false`.
- `observations` and `ninety_day_plans` have no `(location, user_id)` index.
- At scale each account deletion is a collection scan.

**Fix:** Add non-partial `(location, user_id)` indexes to every per-user collection (via the DB-03 migration path).

**Acceptance criteria:** `explain()` of every delete in `delete_account` shows IXSCAN on a `(location, user_id)` index with `totalKeysExamined ≈ nReturned`. The existing `(location, _id)` index already yields an IXSCAN over the whole location, so "IXSCAN" alone proves nothing.

---

### DB-05 — Atlas failover behaviour unspecified/untested 🟡

> 🔄 **Current code:** 🟡 Code done (buddy-common 0.27.0); the failover test needs a deployed environment.
> - **Startup retries.** Every service's startup (`prepare()` → `common.index_builds.prepare_database`) retries the collection step on a connection or "not primary" error: `ConnectionFailure`, which covers `NotPrimaryError`, `AutoReconnect` and `ServerSelectionTimeoutError`, plus the stepping-down server codes and the `RetryableWriteError` label. It waits 1, 2, 4, 8 and 16 s, about 60 s, inside the task's health-check allowance (about 150 s) and the load balancer's 90 s grace. A task starting during an election doesn't exit and get restarted in a loop. Any other error still stops it at once, and a failed startup exits 1 (`common.serve`).
> - **Writes.** Deletes run in transactions and are re-run by events. pymongo retries a single write once, and a request in flight during an election can fail.
> - **Runbook.** `docs/infra-operations.md` ("MongoDB indexes" section) has the expected behaviour and the release step: run Atlas *Test Failover* on stg while the services run.
> - **Tests:** an election ridden out (three "not primary" errors, then ready), the 60 s limit, a non-transient error raised at once, which errors count as transient, and `prepare_database` retrying its collection step.
> - **Still open:** the stg failover test itself (the acceptance criterion).

**Where:** multi-document `delete_many`/`update_many` call sites, and worker startup (a failed ping → `sys.exit`; startup now goes through `common.index_builds.prepare_database`).

**Problem:**
- Retryable writes cover one retry, and **multi-document** `delete_many`/`update_many` aren't retryable.
- The worker exits on a failed startup ping, so tasks crash-loop during a long election.

**Fix:**
- Document the expected behaviour per operation.
- Make worker startup retry with backoff instead of exiting.
- Wrap multi-document maintenance operations in idempotent, re-runnable loops.
- Run Atlas "Test Failover" in stg as part of the release checklist.

**Acceptance criteria:** During an Atlas test failover in stg, the API stays up (brief errors are acceptable), no job transitions are lost, and workers recover without restart loops.

---

### JOB-01 — Lease shorter than the LLM budget; no fencing → double runs 🟠

> 🔄 **Current code:** ✅ Done. The lease is 10 minutes, fenced by `claim_id`. A worker that loses its claim stops, and a cancelled job's `failed` state can't be overwritten by a late worker (`backend/common/generation/jobs.py:43` `STALE_CLAIM_AFTER`, `:243-257` `claim_filter`, `:259-285` `claim_next`).

**Where:** the worker's job claim (5-minute stale threshold) and follow-up updates (filtered on `{"job_id": ...}` only; a docstring claimed "atomic, no race"); now `backend/common/generation/jobs.py`.

**Problem:**
- The 5-minute lease is **shorter** than the worst-case call: 3 SDK attempts × 90 s plus backoff (APP-03). The lease is also **never renewed**.
- A job that's still running is re-claimed by a second worker, so the LLM is called twice.
- With no fencing, the slower worker **overwrites** the other's status or result, including a deadline `failed` set by `cleanup_expired_jobs`.

**Fix:**
1. At claim time, set `claim_token` (uuid4) and `claimed_by` (task ID). Every follow-up update filters on `{job_id, location, claim_token}`, and a `matched_count == 0` means "lost the lease": stop and discard the result.
2. Heartbeat `claimed_at` every ~30 s from the running slot, **or** make the lease longer than the total LLM budget (APP-03) plus margin.
3. `cleanup_expired_jobs`'s update is already atomic. When it fails a job, it must also `$unset`/rotate `claim_token`, and every worker follow-up update must filter on `{job_id, location, claim_token, status: "processing"}`. A late worker then can't overwrite the deadline `failed`.

**Acceptance criteria:**
- A test with two workers and a 6-minute fake LLM call produces exactly one provider call and one final status.
- A late result after a deadline `failed` is discarded.

---

### JOB-02 — Retries multiply LLM cost; poison jobs; no DLQ 🟠

> 🔄 **Current code:** ✅ Done.
> - **Retries:** attempts are counted at claim time, `exhausted()` stops retries, and failed jobs are kept 7 days by TTL (`common/generation/jobs.py`). The SDKs' own retries are off (`common/generation/llm.py`), so a job makes at most one provider call per attempt.
> - **Failed-jobs alarm:** every job a worker gives up on logs `<circle>.job … outcome=failed`. A log metric filter per generating worker (`FailedJobs`, `infra-live-backend/terraform/cloudwatch.tf`) counts them, and `failed_jobs` alarms on more than 2 in 15 minutes (stg, prod).

**Where:** the worker's retry handling and the TTL on finished jobs; now `backend/common/generation/jobs.py`.

**Problems:**
- Up to 3 worker attempts × 3 SDK attempts = **9 provider calls per job**.
- A re-claimed stale job **doesn't increment `llm_attempt`**, so a poison job that crashes the worker is re-run every 5 minutes until the 30-minute deadline.
- There's no DLQ: failed jobs are deleted by the TTL after 24 h, so there's no forensic trail.

**Fix:**
- Increment the attempt counter **at claim time**.
  - ⚠️ Pitfalls:
    - `handle_llm_failure` increments it again, so remove that second increment and update its comment.
    - The shared claim also returns `result_ready` jobs, which must **not** count as LLM attempts. Use a pipeline update with `$cond`, or separate claims per status (fits DB-02 #2).
- `max_retries=0` on the SDK clients (APP-03), so retries happen only at the worker level.
- An idempotency key per job (provider request IDs or `Idempotency-Key` headers where supported).
- Keep failed jobs for 7 days, or copy them to `jobs_dead`.
- Alarm on the failure rate and on the dead count.

**Acceptance criteria:**
- A job that kills its worker fails after `max_llm_attempts` total claims.
- The total provider calls per job is ≤ `max_llm_attempts`.

---

### JOB-03 — Job path bypasses LLM cost controls 🟠

> 🔄 **Current code:** ✅ Done.
> - **Already there:** the hourly limit at job start, server-built prompts, a provider the client can't choose, and every provider capped at 4,096 output tokens.
> - **Token metrics:** each `llm_call` log line carries a top-level `llm_call` field (circle, provider, model, tokens, outcome). Log metric filters sum `LlmInputTokens` and `LlmOutputTokens` per circle in every environment.
> - **Spend alarm:** `llm_tokens` alarms when all circles together pass `llm_tokens_alarm_per_hour` (default 5M) in an hour (stg, prod).
> - **Kill switch:** an SSM parameter per backend stack, `/<app>/<env>/backend/<region>/llm_generation_enabled` (`generation_switch.tf`, read by `common/generation/switch.py` about once a minute). Setting it to `false` pauses generation with no deploy: new starts get `503 generation_paused`, and workers stop claiming. Terraform never resets it. The runbook is in `docs/infra-operations.md` ("Pausing LLM generation").
> - **Checked:**
>   - unit tests for the switch;
>   - 503 and paused-worker tests in all four services;
>   - against Moto's SSM, `false` takes effect at the next minute's read, and an unreadable parameter keeps the last value;
>   - the full journey logged a top-level `llm_call` record for every call.

**Where:** job enqueue (`enqueue_job`: route limit `30/minute`; an in-flight cap of 2 per **(user, child, type)**; but **no** call to `llm_rate_limiter.enforce`), the job schema (32k-char client prompt; `provider: str | None`) and the LLM service (no output-token cap for OpenAI/Gemini); now `backend/common/generation/`.

**Problems:**
- The hourly per-user LLM quota (`LLM_HOURLY_LIMIT`) applies only to `/llm/invoke`. Jobs, the main LLM path, bypass it.
- Prompts are **fully client-supplied**, so the backend is effectively an open LLM proxy on the company's API keys.
- `provider` is a free `str`: an unknown value raises `KeyError` in the worker and burns retries instead of returning 422, and any client can choose the most expensive provider.
- There's no `max_tokens`/`max_output_tokens` on OpenAI and Gemini.

**Fix:**
1. Call `llm_rate_limiter.enforce` at enqueue. It's sync, so use `await asyncio.to_thread(...)`, as `llm.py:55` does.
2. `provider: ProviderName | None` (enum), validated at the API.
3. Set `max_tokens`/`max_output_tokens` on every provider.
4. Build prompts **server-side** from job-type templates plus validated parameters; clients send only parameters.
5. Add per-user and global daily **spend** metrics with alarms and a budget kill-switch.

**Acceptance criteria:**
- The 201st job in an hour (prod limit 200) gets 429.
- `provider="foo"` gets 422.
- Responses are capped at the configured token limit.

---

### JOB-04 — No LLM provider fallback 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.26.0; `backend/common/generation/llm.py`).
> - **Fallback.** `LlmClient.invoke` tries every configured provider in `PRIORITY` order (OpenAI, Anthropic, Gemini) until one answers. Each attempt logs its own `llm_call` line, with a new `attempt` field (2 or more means a fallback). A provider asked for by name gets no fallback.
> - **Breaker.** A provider whose call errored or timed out is skipped for `BREAKER_SECONDS` (60 s, per task), so later calls don't wait on it. An unusable answer (empty, cut off, not JSON) falls back too but doesn't trip it. If every breaker is open, all providers are tried in order rather than none.
> - **Gemini off the shared threads.** Gemini runs on the async `google-genai` SDK (APP-03, buddy-common 0.30.0), so it uses no threads at all and a timed-out call is cancelled.
> - **Tests:** an OpenAI 503 answered by Anthropic, then OpenAI skipped until the breaker closes; a bad answer falling back without tripping it; every provider failing; no fallback when one is named. `common` is at 100% coverage.
> - **Cost:** a fallback is one more LLM call for that attempt, at most one per configured provider.

**Where:** the LLM service (`resolve_provider` picks the first configured provider; Gemini runs as a sync call via `to_thread` on the shared default pool); now `backend/common/generation/llm.py`.

**Problem:**
- A 429 or outage at OpenAI fails the job even if Anthropic is configured.
- Long Gemini calls run on the same default thread pool as the Redis limiter and boto3 calls, and starve them (see APP-05).

**Fix:**
- On retryable errors, fall back to the next provider in `PRIORITY`, with a per-provider circuit breaker.
- Use the async `google-genai` SDK (`google.generativeai` is deprecated) or a dedicated executor.

**Acceptance criteria:** A mocked OpenAI 503 leads to a successful Anthropic call. A Gemini latency spike doesn't raise the limiter's p99.

---

### JOB-05 — Job polling collides with the per-user rate limit 🟡

> 🔄 **Current code:** ✅ Done, in two parts.
> - **Server:** the four job-status routes (`GET …/generation/{job_id}` in discover, grow, transform and release) allow 300 polls a minute per user. Each poll is one indexed read, and app builds already installed keep polling every 2 s, so the server has to absorb them. `grow/tests/test_grow.py` checks that five jobs polled every 2 s for a minute (150 polls) get no 429, and that a much faster client still does.
> - **Clients** (`frontend/src/api/polling.ts` and `frontend-app/src/api/polling.ts`, used by `runJob` and discover's `settlePersonality`): polls start at 2 s and slow by half each time, up to 5 s (`slower`). A 429 on a poll waits the longest interval and polls again instead of failing the generation; any other error still fails it. Covered by `frontend-app/src/__tests__/polling.test.ts`.
>
> A batch or streaming status endpoint wasn't needed.

**Where:** the web app's job polling (every 3 s, so 20 requests/min per job) and the job-status route (`60/minute` per user); now `frontend/src/api/polling.ts` and the four services' status routes.

**Problem:** Three or more concurrent jobs or tabs hit 429. Each poll also costs 2 Mongo reads.

**Fix:**
- A batch endpoint (`GET /jobs?ids=…`) or SSE/long-poll.
- Client backoff (1 s → 5 s).
- Exempt status polls from the general user bucket, or give them their own higher bucket.

**Acceptance criteria:** 5 concurrent jobs complete with no 429.

---

### JOB-06 — Enqueue not idempotent; in-process lock only 🟡

> 🔄 **Current code:** ✅ Done. `start_job` takes the target's lock in a transaction, and a duplicate start returns the running job (`backend/common/generation/jobs.py:6-9`, `start_job` at `:110-223`). This works across tasks without an `Idempotency-Key` header.

**Where:** job enqueue (an in-process `asyncio.Lock` enforces the in-flight cap); now `start_job`, `backend/common/generation/jobs.py`.

**Problem:**
- The lock doesn't hold across 200 tasks, so the "2 in flight per type" cap is soft.
- A client retry (network blip) creates a duplicate job and a duplicate LLM spend.

**Fix:**
- Accept an `Idempotency-Key` header, with a unique index on `(location, user_id, idem_key)` and `partialFilterExpression: {idem_key: {$exists: true}}`, so jobs without a key don't collide on null. Expire old keys with a **separate single-field** TTL index (e.g. on `idem_created_at`), because TTL indexes can't be compound.
- Enforce the in-flight cap atomically with a **conditional upsert on a per-(user, child, type) counter document**. A count-then-insert transaction doesn't work: concurrent transactions have no write conflict and both commit (write skew).

**Acceptance criteria:** Two identical requests with the same key create one job. 20 parallel enqueues never exceed the cap.

---

### JOB-07 — `worker.py` untested and outside the coverage gate 🟢

> 🔄 **Current code:** ✅ Done. Each service's worker is inside its 99% coverage gate (`check.yml`, `--cov=$SERVICE`), for example `grow/tests/test_grow_worker.py` and `common/tests/test_generation_jobs.py`.

**Where:** the coverage gate in `check.yml` and `check.sh` (`--cov=$SERVICE`), and each service's `worker.py` with its tests.

**Fix:**
- Write unit tests for every current transition (claim, retry, stale recovery, cleanup, failure, write-to-domain) **first**.
- Then add `--cov=worker` in both `check.sh:169` and `check.yml:116`; adding it before the tests exist fails the 99% gate immediately.
- Add the JOB-01 race tests and PRIV-02 upsert tests when those findings land.

**Acceptance criteria:** `coverage report --include=worker.py --fail-under=99` passes; a combined total over 99% isn't enough on its own.

---

### JOB-08 — Region-scoped workers have no failover 🟢

> 🔄 **Current code:** ⚪ Moot: DEC-01 is A, so stg's and prod's one region (ap-south-1) handles every location and there's no other region to fail over to. Only dev and sbx have region-scoped workers, with no drain mode; that's accepted there. Revisit with DB-01 Stage 2.

**Where:** worker region scoping (`common.regions.locations_for_region`, `backend/common/regions.py:31`).

**Problem:** If one region's workers are down, that region's jobs wait until the 30-minute deadline fails them, even when the database is reachable.

**Fix:** Either document this as accepted (residency-first), or add an opt-in cross-region drain mode for when the region's `RunningTaskCount` is 0 (only valid while data residency allows it). This only matters with multi-region compute (DEC-01 = B, or after DB-01 Stage 2).

**Acceptance criteria:** The behaviour is documented in `docs/infra-operations.md`.

---

### AUTH-01 — Google token verification blocks the event loop 🟠

> 🔄 **Current code:** ✅ Done, in `backend/auth/app/google.py`. No new dependency was needed.
> - **Cache and timeout:** `CachedCertsRequest`, a subclass of google-auth's requests transport, keeps one `requests.Session`, waits at most 5 s for Google (google-auth's default is 120 s), and caches a successful GET for its `Cache-Control: max-age`, capped at a day. Google currently sends about 6.5–7 h; `no-store`, `no-cache`, errors and non-GETs aren't cached.
> - **Own pool:** `verify_google_token` runs on its own 4-thread pool, so a slow Google can't take the default pool's threads that bcrypt uses for password logins.
> - **Unchanged:** the `aud`, `iss`, expiry and `email_verified` checks.
> - **Checked:**
>   - `auth/tests/test_auth_google_certs.py` (one fetch per max-age, the 5 s timeout, what isn't cached, the cap, the pool);
>   - in the rebuilt auth container, against Google's real certs endpoint: one fetch, then served from the cache; an invalid token refused (400 on `/api/v1/auth/google`).

**Where:** Google sign-in calls the **sync** `verify_google_token` inside an async route; now `backend/auth/app/google.py`.

**Problem:**
- google-auth's `Request()` creates a new session and downloads Google's certs **on every call**, with no caching and a default timeout of about 120 s.
- One slow Google response stalls **every request** on the single-process task.

**Fix:**
- Run the call with `await asyncio.to_thread(...)` (a dedicated small executor).
- Use a module-level `requests.Session`, and subclass `google.auth.transport.requests.Request` to pass `timeout=5`, since a `Session` has no default timeout.
- Cache the certs per their `Cache-Control` max-age with `cachecontrol.CacheControl(session)` (a new dependency) or your own cache. google-auth has no `CachedSession` class.
- Reset the cache between tests (`backend/auth/tests/test_auth_google_certs.py`).
- Keep the `aud` and `iss` checks and `email_verified`.

**Acceptance criteria:**
- Certs are fetched at most once per max-age.
- Injecting 2 s of Google latency doesn't raise p99 on other endpoints.

---

### AUTH-02 — Refresh tokens: no atomic consume, no reuse detection 🟠

> 🔄 **Current code:** ✅ Done (`backend/auth/app/main.py`, `refresh` and `_Claim`).
> - **Atomic claim.** A refresh claims its token with one `findOneAndUpdate` (`rotated_at` null → now). Of refreshes racing on one token, exactly one goes on to mint.
> - **One branch per family.** A second refresh within the 30 s window (another tab, or the mobile app retrying after a lost response) retires the first one's successor if it hasn't been used, and gets the new pair; the replaced pair can no longer refresh. If the successor has been used, it gets `409 refresh_superseded`, and its cookies are left alone. Every successor link is conditional, and a refresh that loses it deletes the session it just made. So a family never has two sessions that can refresh, the security property the criterion is after. A literal "the second refresh fails" would instead sign out a second tab or a mobile retry, so the second refresh gets a pair, but only one pair can ever refresh again.
> - **Crash recovery.** A claim whose successor isn't recorded within 2 s (that refresh stopped part-way) is taken over by the next refresh. Two takeovers can't both win.
> - **Reuse.** A reuse after the window still revokes the family and logs the account out everywhere. Its log line has `security_event: "refresh_token_reuse"`, which a log metric filter on auth counts (`Superpower/auth` `SecurityEvents`); the `auth-security-events` alarm (stg, prod) fires on any.
> - **Clients.** The web app treats a `409` from refresh as "another tab refreshed first" and carries on with the cookies it now has. In both apps, the timed silent refresh goes through the same one-at-a-time path as request-triggered ones.
> - **Tests:** a second refresh replacing the first's session; six parallel refreshes leaving exactly one session and one pair that can refresh (10 repeat runs); a `409` after the successor was used, with no cookies set; a stopped claim taken over; a lost link deleting its session; two takeovers with one winner; the reuse's security event. auth is at 100% coverage, and the stack test asserts the filter and alarm.

**Where:** the refresh route (`find_one` session → insert the new one → `delete_one` the old one); now `refresh`, `backend/auth/app/main.py`.

**Problem:**
- Two concurrent refreshes with the same token **both succeed** and fork the session.
- A replayed, already-used refresh token just gets 401, and nothing else happens: theft of a refresh token is never detected.

**Fix:**
- Consume atomically with `find_one_and_update({"_id": jti, "user_id": uid, "location": loc, "consumed_at": None}, {"$set": {"consumed_at": now}})`. Only the winner mints new tokens. Keep the consumed session as a **tombstone** until `expires_at`. With `find_one_and_delete` the record is gone and reuse can't be detected.
- This replaces the deliberate insert-before-delete crash-retry design; the grace window below covers that case.
- Add a `family_id` to sessions. On reuse of a validly signed, unexpired but already-consumed `jti`, **revoke the entire family** and log a security event.
- Allow a short grace window (e.g. 10 s) to tolerate mobile retries.

**Acceptance criteria:**
- Of two parallel refreshes, exactly one succeeds.
- Replaying an old refresh token revokes the family and emits a security log/metric.

---

### AUTH-03 — Account unlock revives pre-lock sessions; no admin audit 🟡

> 🔄 **Current code:** ✅ Done. Locking deletes the sessions, unlock keeps `tokens_revoked_at`, and every admin action is audited (`backend/auth/app/admin.py`: `_apply` revokes and deletes sessions at `:188,195`, `lock_account` `:302-316`, `unlock_account` `:327-340`).

**Where:** admin lock (sets `tokens_revoked_at` but doesn't delete sessions) and unlock (sets `tokens_revoked_at = None`, with a comment saying it must); now `backend/auth/app/admin.py`.

**Problem:**
- A refresh token stolen **before** the lock works again after unlock.
- The comment's reasoning is wrong: tokens issued after a fresh login already have an `iat` later than the revocation time, so clearing `tokens_revoked_at` isn't needed.
- Admin actions don't log the acting admin's ID, so there is no audit trail.

**Fix:**
- On lock: `delete_many` the user's sessions.
- On unlock: leave `tokens_revoked_at` unchanged, and update the admin test (`backend/auth/tests/test_auth_admin.py`) that asserts `tokens_revoked_at is None` after unlock.
- Log `{admin_id, action, target_user_id, timestamp}` for every admin action (an `admin_audit` collection or structured log line).

**Acceptance criteria:**
- A refresh token issued before a lock is rejected after unlock.
- Every admin action produces an audit record.

---

### AUTH-04 — Brute force only per-IP; bcrypt cost and 72-byte truncation 🟡

> 🔄 **Current code:** ✅ Done.
> - **Per-account backoff** (`backend/auth/app/throttle.py`): on top of 5 failures per (email, IP), 10 failures for one email in 15 minutes, from any IPs, slow its logins to one attempt a minute until the window ends. It's a backoff, not a lockout, so nobody can lock the owner out on purpose.
> - **Own pool:** bcrypt runs on its own bounded thread pool (`tokens._bcrypt_pool`, 2–4 threads), not the default one.
> - **72 bytes:** hashing and checking cut the UTF-8 password at 72 bytes themselves (`BCRYPT_MAX_BYTES`), exactly as bcrypt 4.x did silently. Every existing hash still matches, long passwords included, and bcrypt 5.x (which raises past 72) won't break login. Registration refuses passwords over 72 bytes; both apps' forms check the same.
> - **Checked:**
>   - `auth/tests/test_auth_passwords.py`: an old long-password hash, a simulated bcrypt 5, bytes versus characters, the pool, the register limit, 20 failures from 20 IPs;
>   - auth's suite at 100%;
>   - on the local stack, a 73-byte password gets a 422 and the account-deletion e2e passes.

**Where:** slowapi route limits (login 10/min, register and google 5/min, per IP), password hashing (bcrypt, default 12 rounds; now `backend/auth/app/tokens.py`), `requirements.txt` (bcrypt 4.2.1).

**Problems:**
- The only protection is per-IP, which is bypassable today (APP-01) and per region (EDGE-01). There's no per-account throttle.
- bcrypt at 12 rounds costs about 250 ms of CPU per hash, on the shared default thread pool, so a login storm starves boto3 and limiter calls.
- bcrypt 4.x **silently truncates** at 72 bytes while the field allows 128 characters. bcrypt 5.x **raises** instead, so upgrading would break register and login for long passwords.

**Fix:**
- Add a per-email exponential backoff in Redis (not a hard lockout, to avoid denial-of-service against victims).
- Run bcrypt on a dedicated, bounded executor.
- Limit passwords to 72 **bytes** (validate UTF-8 length), or pre-hash with HMAC-SHA256 before bcrypt (and migrate on next login).

**Acceptance criteria:**
- 20 failed logins for one email from 20 IPs trigger backoff.
- A 100-byte password is handled consistently across bcrypt versions.

---

### AUTH-05 — Refresh token returned to web JS; cookie scope; no Origin check 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.26.0).
> - **No tokens in a browser's body.** Register, login, Google and refresh return `access_token`/`refresh_token` only to a client that isn't a browser (`common.origin.is_browser_request`: no `Origin` and no `Sec-Fetch-*`, headers a page's script can't remove). That's the mobile app, which reads them from the body. A browser gets `null`s and the HttpOnly cookies, so injected script can't read the refresh token. There's no new client header to forge, and installed app builds keep working.
> - **Host-only, prefixed cookies.** The cookies set no `Domain=` (there is no `COOKIE_DOMAIN`), so other subdomains never receive them. Deployed, their names are `__Host-access_token` and `__Secure-refresh_token` (`backend/common/cookies.py`). Browsers accept those only with `Secure` (and, for `__Host-`, `Path=/` and no `Domain`), so a sibling subdomain can't set or overwrite them, and a bare-named cookie it plants is never read. That covers auth, `common.authz` and the Lambda@Edge validator. Locally (`APP_ENV=local`, plain HTTP, where prefixed cookies are dropped) the names are bare, and outside local auth refuses to start with `COOKIE_SECURE=false`.
> - **Origin check.** Every service's public app (`common.serve`) has `OriginCheckMiddleware`. A `POST`/`PUT`/`PATCH`/`DELETE` carrying the session cookies is refused (`403 cross_site_request`) when its `Origin` isn't in `PUBLIC_ORIGINS`, or, without `Origin`, when `Sec-Fetch-Site` shows another site.
>   - A request with neither header can't come from a browser page, so it passes. That matters because React Native keeps a cookie jar, so the mobile app may send the cookies too.
>   - Cookies are parsed as Starlette parses them: a stricter parser would stop at a malformed cookie planted first and miss the session cookie.
>   - `PUBLIC_ORIGINS` (`https://<cookie_domain>`) is set on every runtime by `services.tf`, and stg and prod refuse to start without it.
> - **Tests:** `common/tests/test_origin.py` (16) and `test_cookies.py`; `common.authz` reading only the prefixed access cookie when deployed; in auth a browser login and refresh with no tokens in the body, host-only cookies, the prefixed names with `Secure` and their paths, and a cross-site refresh refused while our own origin's passes; and in the edge validator's tests (41), the prefixed names, with a bare-named cookie ignored. CloudFront's `/api/*` behaviour forwards all viewer headers (AllViewerExceptHostHeader), so `Origin` and `Sec-Fetch-*` reach the services. Local runs (no `PUBLIC_ORIGINS`) don't check.

**Where:** the register, login, Google and refresh responses (`AuthTokenResponse` returns both tokens in the body for **all** clients) and the auth cookies (`Domain=cookie_domain`); now `backend/auth/app/main.py` and `backend/common/cookies.py`.

**Problems:**
- Returning the refresh token in the body to web clients defeats `HttpOnly` if there is ever an XSS.
- `Domain=` cookies are sent to sibling subdomains. With `SameSite=lax`, body-less POSTs (`refresh`, `logout`) can be triggered from same-site subdomains.

**Fix:**
- Return tokens in the body **only for mobile** (e.g. an `X-Client-Type: mobile` header plus app attestation where possible). Web uses cookies only.
- Drop `Domain=` so sibling hosts don't **receive** the cookies.
  - The access cookie (`Path=/`) can use the `__Host-` prefix.
  - The refresh cookie uses `Path=/api/v1/auth/`, and `__Host-` requires `Path=/`, so it can only use `__Secure-`.
  - Dropping `Domain` doesn't stop same-site subdomain POSTs, since `SameSite=lax` is per site. The Origin check below does.
- Check the `Origin` header against `CORS_ORIGINS` on cookie-authenticated state-changing endpoints.

**Acceptance criteria:**
- A web login response body contains no refresh token.
- A cross-origin POST to `/auth/refresh` is rejected.

---

### AUTH-06 — Session-cleanup task can die silently; runs in every region 🟡

> 🔄 **Current code:** ⚪ Moot. Sessions expire through a TTL index (`backend/auth/app/store.py:169`), and there is no cleanup task. The reaper that exists is a different job (stale registrations).

**Where:** the session-cleanup background task (the lock `r.set` is **outside** the `try`).

**Problems:**
- A single Redis error kills the background cleanup task permanently, and the exception is **never logged**: `gather(..., return_exceptions=True)` swallows it.
- `sessions` has no TTL index, so expired sessions only go away through this task.
- Each region's lock lives in its own Redis, so **every region** deletes sessions across **all** locations (`_ALL_LOCATIONS`): N× redundant work and cross-zone deletes once on a Global Cluster.

**Fix:**
- Wrap the whole cycle in `try/except`, with logging and a metric.
- Add a TTL index on `sessions.expires_at` (and keep the task only for extra hygiene, or remove it).
- Scope deletes to `locations_for_region(settings.aws_region)`, which is derived from `shared/routing.json`; under DEC-01 = A, ap-south-1 covers every location. It returns `None` locally and raises for unmapped regions, so fall back to `_ALL_LOCATIONS`.
- Adding the TTL index contradicts the sessions index's comment, so update it. Single-field TTL indexes are fine on sharded collections.

**Acceptance criteria:**
- A Redis error during one cycle doesn't stop later cycles.
- Expired sessions disappear via TTL even with the task disabled.

---

### AUTH-07 — No fail-fast config validation for stg/prod 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.19.0). In `stg` and `prod` (`STRICT_ENVS`), a runtime with unsafe settings stops at startup:
> - **Every runtime** (`ServiceSettings.unsafe_settings`, `backend/common/settings_base.py`): `REDIS_URL` must be set and use TLS (`rediss://`), `REDIS_USERNAME` must be set (IAM sign-in), and `AWS_ENDPOINT_URL` must be unset (no local emulator). `AWS_ENDPOINT_URL_S3` must be unset too, and `PUBLIC_ORIGINS` must be set (`backend/common/settings_base.py:132-135`).
> - **auth** (`AuthSettings.unsafe_settings`): `COOKIE_SECURE` must be true, and `DELETION_PARTICIPANTS` must name all seven services.
> - **HTTP runtimes only** (`common.serve.unsafe_http_environment`): `BEHIND_PROXY` must be true, and `MONGODB_URI` must be set, since an unconfigured image would otherwise answer 503 to everything. Strictly, the check is the service's `CONFIGURED_BY` variable (`common/serve.py:52,81-83,173`): `MONGODB_URI` by default, `JWT_PUBLIC_KEYS` for `shared`, which has no database. Workers have no proxy in front of them, so they aren't checked for it.
>
> The error is an `UnsafeSettingsError` naming every problem, not a pydantic `ValidationError`, whose message would print part of the settings input (the secrets). `common.serve` also exits 1 when an app's startup fails, so a refused start doesn't look like a clean stop. Checked on the local stack: auth started with `APP_ENV=prod` and `COOKIE_SECURE=false` exits 1 with the list of problems. The CORS and `TRUSTED_PROXY_HOPS` checks don't apply; the per-environment JWT key check stays with APP-02.

**Where:** settings validation (only warnings); now `backend/common/settings_base.py`.

**Problem:** With `APP_ENV=prod`, the app starts happily with:
- a localhost CORS default;
- a missing `REDIS_URL` (silent in-memory limits);
- `BEHIND_PROXY=false`;
- `COOKIE_SECURE=false`.

**Fix:** A pydantic `model_validator`, **scoped to the API process**, that **raises** for `stg`/`prod`. The worker shares `Settings` with `APP_ENV=prod` but has no CORS/COOKIE/BEHIND_PROXY env (`ecs.tf:227-234`), so an unscoped validator would crash every worker. The validator should raise when required settings are missing or unsafe: CORS origins, `REDIS_URL`, `BEHIND_PROXY`, `COOKIE_SECURE`, distinct JWT keys, and `TRUSTED_PROXY_HOPS` (APP-01).

**Acceptance criteria:** Starting with `APP_ENV=prod` and `COOKIE_SECURE=false` fails at boot with a clear error.

---

### PRIV-01 — Plaintext passwords and child PII written to logs 🟠

> 🔄 **Current code:** ✅ Done. Validation errors aren't logged. FastAPI's default 422 response echoes the submitted values in `detail[].input`: a too-short `password`, and for a missing field the **whole body**. `backend/common/validation.py` returns only each error's `type`, `loc` and `msg`, and `common.serve` installs it on both apps of every service (`backend/common/serve.py`, `build_servers`), keeping any handler a service sets itself (buddy-common 0.17.0, pinned by every service). Tests: `common/tests/test_validation.py`, `test_serve.py`. Checked against the local stack's auth (`POST /api/v1/auth/register`).

**Where:** the 422 handler (`log.warning("422 validation_error … errors=%s", exc.errors())`, and the response echoes `exc.errors()`); now `backend/common/validation.py`.

**Problem:**
- Pydantic error dicts include the `input` value. A register request whose password fails `min_length` or the complexity check writes the **plaintext password** to CloudWatch.
- Any 422 on child/personality data logs that data the same way.
- The response echoes it back.

**Fix:**
- Log only `loc` and `type` per error.
- Build `safe = [{k: v for k, v in e.items() if k != "input"} for e in exc.errors()]`, log only `loc` and `type`, and return `jsonable_encoder(safe)` (keep the `ctx` handling).
- ⚠️ Pitfall: FastAPI's `RequestValidationError.errors()` takes **no arguments**. The `include_input=` kwarg belongs to pydantic's `ValidationError.errors()`; passing it here raises `TypeError` and turns every 422 into a 500.
- Purge existing CloudWatch log data that may contain passwords (lower retention, or delete the affected streams), and consider forcing a password reset for affected users.

**Acceptance criteria:** A test shows a weak-password register 422 contains no password in captured logs or in the response body.

---

### PRIV-02 — Deletion incomplete; worker recreates data; no 30-day purge 🟠

> 🔄 **Current code:** ✅ Done. Deletion runs across every service with tombstones and guards: jobs are cancelled, S3 objects deleted, and a 30-day purge runs (`backend/common/deletion.py`, `children/worker.py:56-98`, `children/app/lifecycle.py:57,125-170`, `transform/app/lifecycle.py:152-163`, `cancel_jobs`, `common/generation/jobs.py:424-447`). The e2e account-deletion script checks every store.

**Where:** `delete_account`, the child soft-delete (its docstring promises "purged by a scheduled hard-delete job"), the worker's `write_to_domain` (`upsert=True`), the purge index (it exists, but **no purge job exists anywhere**), `docs/api.md`. Now `backend/common/deletion.py` and the services' lifecycle modules.

**Problems:**
- `delete_account` leaves `jobs` in place. Jobs contain `payload.prompt` with the child's data, and their TTL applies only to completed/failed jobs.
- **S3 objects** (photos) are never deleted, and the task role lacks `s3:DeleteObject` (APP-07).
- The worker's `write_to_domain` uses `upsert=True`, so an in-flight job **recreates** growth_areas, observations, ninety_day_plans or a `children` document after the account or child was deleted.
- The promised 30-day hard-delete of soft-deleted children **doesn't exist**.
- This conflicts with GDPR Art. 17 and COPPA deletion obligations.

**Fix:**
1. `delete_account`:
   - `is_being_deleted` is set first; next, cancel/delete the user's jobs (all statuses);
   - then delete every per-user collection and the S3 prefixes `uploads/{loc}/{child_id}/` for each child.
   - Make it idempotent and re-runnable.
2. Worker: `upsert=False` for `children`. For the other collections, **check the owner** (exists, not `is_being_deleted`) **before** writing, and drop the result otherwise. A filter on `growth_areas` can't reference `users`, so also have the deletion sweeper (#4) re-run after in-flight leases expire.
3. Implement the **30-day purge** as a scheduled task (ECS scheduled task or EventBridge + Lambda) covering the child's documents, jobs and S3 objects. Use the existing purge index.
4. Add a sweeper that re-runs deletion for users stuck in `is_being_deleted`.
5. Document retention per data type, including CloudWatch logs (PRIV-01) and LLM provider retention (PRIV-03).

**Acceptance criteria:**
- Deleting an account while a job is processing leaves **zero** documents or S3 objects for that user afterwards.
- A soft-deleted child is fully gone 30 days later.
- Tests cover both.

---

### PRIV-03 — Children's voice/PII sent to LLM providers out of region 🟡

> 🔄 **Current code:** 🟡 Partial: documented; the legal steps are the owner's.
> - **Residency matrix:** `docs/data-residency.md` lists each kind of personal data, where it's stored, which processor receives it and in which region, for today and for later. Today stg and prod store every user's data in ap-south-1 (India): one M10 each, served from there only (DEC-01, DEC-02), the owner's deliberate, temporary choice. What leaves India: generation prompts (the child's first name, age, pronouns, onboarding answers, personality and growth-area answers) and voice recordings to OpenAI, Anthropic or Gemini on their global endpoints; redacted WAF logs (us-east-1); backup copies if their copy region is abroad (ap-south-2 keeps them in India).
> - **Prompts:** built on the server from stored data; no endpoint accepts a client-built prompt, and no email, address or parent name is sent.
> - **Docs:** `GLOBAL_ROUTING_MONGO.md`, `GLOBAL_ROUTING_MONGO_ATLAS.md` and `docs/infra-architecture-multi-region.md` don't suggest per-location residency is in effect.
> - **Still open (the owner's, not code):** processing agreements with zero data retention with the three AI providers; the transfer basis and privacy policy for the markets served (DPDP Act for India; GDPR SCCs and a transfer risk assessment for any EU users; COPPA for US children); a qualified review. In-region AI processing per location (for example Azure OpenAI or Bedrock) waits for per-location storage (DB-01 Stage 2).

**Where:** audio transcription (→ OpenAI Whisper), `/llm/invoke` and the job prompts (all providers are global endpoints).

**Problem:**
- Children's voice recordings and personality data leave the user's data region, whatever their `location`. That conflicts with the per-location residency design (GDPR Chapter V transfers, COPPA).
- `/llm/invoke` and jobs accept client-built prompts, so any PII can be sent.

**Fix:**
- Sign DPAs with **zero-data-retention** agreements with each provider.
- Prefer in-region endpoints where available (e.g. Azure OpenAI or Amazon Bedrock in the user's region), with a provider choice per location.
- **Database residency.** Until DB-01 Stage 2, **all users' data (including EU/US children) is stored in ap-south-1 (India)**. Document the transfer basis (e.g. EU SCCs plus a transfer impact assessment) and update the privacy policy. Correct `GLOBAL_ROUTING_MONGO*.md` and `docs/infra-architecture-multi-region.md` wherever they imply per-location residency is in effect.
- Build prompts server-side (JOB-03) with minimised PII.
- Document a **residency matrix** (data type × location × processor).

**Acceptance criteria:**
- A residency matrix is documented and approved.
- EU users' requests are processed by an in-region or contractually covered provider.
- The ap-south-1 database transfer basis (SCCs + TIA) is documented and the privacy policy updated.
- `GLOBAL_ROUTING_MONGO*.md` and `docs/infra-architecture-multi-region.md` no longer claim per-location residency.

---

### PRIV-04 — Soft-deleted child's data still readable 🟢

> 🔄 **Current code:** ✅ Done. A soft delete publishes an event, and the copies then return 404 on `is_deleted` (`backend/grow/app/access.py:94,126`, `children/app/main.py:570-576`). This is eventually consistent.

**Where:** the GETs of a child's observations, growth areas and ninety-day plan, which skip `_require_child`; now `backend/grow/app/access.py`.

**Fix:** Gate on `is_deleted: false` (call `_require_child`), or cascade the soft-delete to the child's related documents.

**Acceptance criteria:** GETs of observations, growth areas and the ninety-day plan for a soft-deleted child return 404.

---

### SEC-10 — API task role can overwrite the public APK 🟠

> 🔄 **Current code:** ✅ Done. Only `shared` can read the assets bucket, and only `GetObject`/`ListBucket` on the Android prefix (`infra-live-backend/terraform/services.tf:249-258`). No role can `PutObject` there.

**Where:** `infra-live-backend/terraform/iam.tf:78` (`ecs_task_s3`: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the whole **assets** bucket).

**Problem:**
- The API only needs to list and read APKs (`backend/shared/app/main.py`).
- A compromised API task can replace `app-assets/applications/*.apk`, which CloudFront serves publicly (MOB-01). Combined with the debug signing key, that's a malware-distribution path.
- The API-side auth on `/downloads/apk` is also moot, because the same file is public via `/app-assets/*`.

**Fix:**
- Reduce the policy to `s3:ListBucket` (with an `s3:prefix` condition `app-assets/applications/android/`) and `s3:GetObject` on `app-assets/applications/android/*`.
- Move uploads of the mobile builds to the CI role only.

**Acceptance criteria:** `PutObject` to the assets bucket from the task role is denied.

---

### OBS-04 — No app logging config, request IDs or structured logs 🟡

> 🔄 **Current code:** ✅ Done (buddy-common 0.28.0).
> - **Logs.** Every line is JSON with `request_id`, `trace_id` and level, at INFO (`backend/common/logging.py`, `common/telemetry.py`).
> - **Access line.** `RequestIdMiddleware`, on every service's public and internal app, writes one line per request (logger `common.access`) with `method`, `path`, `route` (the template), `status`, `latency_ms`, `request_id` and `user`. `user` is the first 16 hex characters of the SHA-256 of the signed-in user's id, which `common.authz` records on the request. Successful health checks are left out. A request that raises before responding logs status 500.
> - **The request id follows the work.**
>   - Internal calls already sent it.
>   - A generation job stores the id of the request that started it (`start_job`), and `claim_next` makes it current, so the worker's lines for that job carry it.
>   - An event carries it as a `request_id` SNS attribute and outbox field, like `traceparent`, so the message body and the consumers' schemas are unchanged. `Event.new` takes the current id, and the consumer makes it current while the handler runs.
>   - Audit records use `current_request_id`, so a request id this service generated is recorded too, not only one that came in a header.
> - **Tests:** the access line's fields and route template, the user hash through `common.authz`, quiet health checks, a 500 before any response, the id on a job and back on its claim, and the id on an event, its outbox row, its attribute and in the consumer's handler. `common` and all nine services are at 100% coverage.
> - **Docs.** `docs/infra-operations.md` ("Finding a request in the logs") has the Logs Insights queries. The cost estimate's log volume already assumed about one line per request.
> - **Not checked:** that the lines arrive in CloudWatch, which needs a deployed environment.

**Where:** API startup (no `logging.basicConfig`/dictConfig), `backend/CLAUDE.md`; the worker configures plain-text INFO logging. Logging is now `backend/common/logging.py`.

**Problem:**
- `log.info` lines (`auth.login.ok`, `session_cleanup`, `llm_rate_limiter: Redis connected`, …) are probably **dropped**, because the root logger defaults to WARNING.
- `X-Request-Id` is never logged.
- Logs are plain text, so CloudWatch Logs Insights queries and correlation with ALB, CloudFront and X-Ray are hard.

**Fix:**
- JSON logging (e.g. `python-json-logger` or `structlog`) configured at startup, for API and worker.
- `request_id_middleware` already reads/creates `X-Request-Id` and returns it. **Extend** it (e.g. with a `contextvars` log filter) so the ID appears in every log line and is propagated to worker jobs.
- Log levels set per environment.
- Never log tokens or PII (PRIV-01).

**Acceptance criteria:** An API log line is JSON with `request_id`, `user_id` (hashed), `path`, `status` and `latency_ms`; info-level events appear in CloudWatch.

---

## Mobile

### MOB-01 — Prod mobile builds debug-signed and publicly downloadable 🟠

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases.

> 🔄 **Current code:** ⬜ Open. Release builds are debug-signed (`frontend-app/android/app/build.gradle:126,131`, `versionCode 1` at `:91`), and the builds are public (`build-android-apk.yml:231,236`, `build-ios-ipa.yml:336-337,406`, `cloudfront.tf:144`). The APK prefix is `APK_PREFIX` in `backend/shared/app/main.py:52` (`APK_LATEST` at `:55`).

**Where:**
- `frontend-app/android/app/build.gradle:116-131`: `release` uses `signingConfigs.debug`, the committed `debug.keystore` with password `android`.
- `build.gradle:91`: `versionCode 1` is hard-coded.
- `.github/workflows/build-android-apk.yml:231` and `build-ios-ipa.yml:406` copy the builds to `s3://<assets>/app-assets/applications/...`, which CloudFront serves **publicly** via `/app-assets/*` (`infra-live-edge/terraform/cloudfront.tf:137`).
- iOS uses the `ad-hoc` export method (`build-ios-ipa.yml:336-337`), which is capped at 100 registered devices.

**Problems:**
- Anyone can download the prod builds.
- Anyone can sign a tampered APK with the same key, so users can't tell it from the real one.
- Updates can't be published properly (`versionCode 1`).
- iOS ad-hoc distribution doesn't scale.

**Fix:**
1. **Android:** generate a real upload keystore and store it as base64 in GitHub secrets with its passwords. Write it to `$RUNNER_TEMP` and delete it after the build. Wire `signingConfigs.release` from env vars. Derive `versionCode` from `github.run_number` or a tag. Distribute via **Play Console** (internal testing → production), using Play App Signing. Build with `bundleRelease` (an **.aab**), since Play requires App Bundles for new apps.
2. **iOS:** distribute via **TestFlight/App Store** (`app-store` export method + App Store Connect API key).
3. Remove prod builds from the public `/app-assets/` path. If side-loading is needed for dev, use a private bucket with presigned URLs. Update `APK_PREFIX` (`backend/shared/app/main.py:52`) and SEC-10's prefix condition together.
4. Delete the decoded p12/profile files in the iOS cleanup step (`build-ios-ipa.yml:365`, only deletes the keychain). This is low risk on hosted runners, but tidy.

**Acceptance criteria:**
- The release APK is signed with a non-debug key (`apksigner verify --print-certs`).
- No `.apk`/`.ipa` is reachable via CloudFront.
- `versionCode` increments per build.

---

## Disaster recovery & destroy safety

### DR-01 — Prod can be destroyed quickly and unrecoverably 🔴

> 🔄 **Current code:** ⏸ Deferred (owner's decision): to do later, not before the next releases. ⬜ Open. No `prevent_destroy` anywhere. `secrets.tf:31` (backend) and `infra-live-scheduler/terraform/secrets.tf:25` allow immediate deletion. ECR is one repository per service with `force_delete` (`ecr.tf:18`). The ALB is in `modules/alb` (`main.tf:56`). `terraform-live-backend.yml:8-16` offers destroy with no confirmation input.

**Where:**
- `infra-live-backend/terraform/secrets.tf:44`: `recovery_window_in_days = 0` (all environments including prod).
- `infra-live-scheduler/terraform/secrets.tf:25`: `recovery_window_in_days = 0`.
- `infra-live-backend/terraform/ecr.tf:17`: `force_delete = true`. Prod images are lost on destroy.
- `infra-live-backend/terraform/alb.tf:14`: deletion protection is off (checkov `CKV_AWS_150` skipped).
- There is no `prevent_destroy` anywhere, and CloudFront, WAF and Route 53 are unprotected.
- `destroy`/`plan-destroy` are offered for prod in every Terraform workflow and in `terraform-live-all.yml:197-238`, with no confirmation input.

**Existing protection (credit):** the scheduler never targets prod: it accepts only dev, sbx and stg, and builds every dispatch from its own stack (`infra-live-scheduler/terraform/variables.tf`, `lambda/dispatcher.py`; SEC-03).

**Fix:**
1. Make protection settings environment-aware:
   - `recovery_window_in_days = var.environment == "prod" ? 30 : 0`
   - `force_delete = var.environment != "prod"`
   - `enable_deletion_protection = var.environment == "prod"` on the ALB
2. `prevent_destroy` can't be conditional. For prod-critical resources (ECR, the secret, the CloudFront distribution, Route 53 records, ElastiCache), either use a prod-only wrapper module or rely on (1) + (3).
3. Block prod destroy at the **environment** level, not only in YAML. Create a separate `prod-destroy` GitHub Environment (with required reviewers and branch rule `main`), used only by the destroy path, and require an input `confirm = <environment name>`.
   - Put the guard in a **separate first job without `environment:`**, so it runs before any job receives prod secrets.
   - Put it in each **called** workflow, not only in `terraform-live-all`.
   - The `prod-destroy` environment needs its own copy of every prod secret, and an OIDC trust entry for `environment:prod-destroy`.
   - Select it with an expression, e.g. `environment: ${{ inputs.action == 'destroy' && format('{0}-destroy', inputs.environment) || inputs.environment }}`.
   - `terraform-live-all` must pass `confirm` through to the called workflows.
4. Document DR: ECR re-population (promotion from stg, or ECR replication), the Secrets Manager source of truth, and RTO/RPO targets.
5. **Database backups are an action item, not a documentation task.** M0 (dev and sbx, by design) has **no cloud backup and no point-in-time recovery**. On the stg and prod M10 clusters (DB-01 Stage 1, `tfvars/prod.tfvars:67-73`):
   - enable **continuous Cloud Backup (PITR)**;
   - copy snapshots to a **second region**;
   - test a restore;
   - document the **"ap-south-1 is down"** scenario. While the DB is single-region, that is a **full outage**: recovery means restoring the latest snapshot/PITR into a new cluster in another region, re-pointing `MONGODB_URI`, and re-routing the edge. Record the resulting RTO/RPO, and decide whether that's acceptable until DB-01 Stage 2.
   - Enable Atlas **termination protection** on the M10/M20 cluster.

⚠️ **Pitfall:** `workflow_dispatch` runs the workflow file **from the selected branch**, so a guard step alone can be deleted on a feature branch. Environment rules (CI-01) and the OIDC trust (SEC-04) are the real controls.

**Acceptance criteria:**
- Running destroy on prod without the `prod-destroy` approval and `confirm` input is refused by the guard job before any AWS call.
- If forced, a prod `apply -destroy` fails on ALB deletion protection, and on the ECR repo while images exist (`force_delete = false`). Neither affects `plan`; only `prevent_destroy` fails at plan time.
- The prod secret has a 30-day recovery window.
- Atlas: continuous PITR is enabled, termination protection is on, and a test restore into another region is documented with measured RTO/RPO.

---

### DR-02 — Account-wide services live in the stg stack; NAT EIPs churn 🟡

> 🔄 **Current code:** ⚪ Moot by the account model. Each environment gets its own AWS account (`docs/environments.md`, section 1), so GuardDuty and CloudTrail belong to the one environment they're applied and destroyed with, and a destroy of one environment never affects another. While an environment is destroyed, the account's CloudTrail Event history (90 days of management events) still records activity. The NAT Elastic IPs stay per environment. stg and prod don't need them for Atlas (PrivateLink, DEC-02); in dev and sbx, after each apply, the owner updates the Atlas IP access list by hand (`docs/infra-operations.md`, "After every apply of an environment"). Sharing an account stays possible, with the one-GuardDuty rule in `docs/environments.md` section 5.

**Where:**
- `docs/environments.md:187` (the shared account's GuardDuty is owned by stg), and `stg.tfvars:62-63` + `security.tf:34` (stg's trail is the shared account's only CloudTrail; `enable_cloudtrail = false` in dev/sbx).
- `infra-live-backend/terraform/vpc.tf` (`aws_eip.nat`).
- `docs/environments.md:256` (MongoDB Atlas IP allowlist).

**Problems:**
- If stg's nightly destroy schedule is enabled, account-level detection and audit go down every night.
- NAT Elastic IPs are recreated on each scheduled re-create, which breaks the Atlas IP allowlist until someone updates it.

**Fix:**
- Move GuardDuty, CloudTrail, and (optionally) the NAT EIPs into a long-lived `infra-account-baseline` stack that's never scheduled for destroy. Reference the EIPs by allocation ID from the backend stack.
- Better for Atlas: private connectivity per DEC-02, which also removes NAT data costs for DB traffic.
  - With the Stage 1 cluster in ap-south-1, **PrivateLink is only native in ap-south-1**.
  - Other regions need cross-region peering (which needs NET-01) or the static-EIP allowlist above.

**Acceptance criteria:** A nightly destroy/re-create of stg leaves GuardDuty, CloudTrail and the Atlas connectivity unchanged.

---

## Observability

### OBS-01 — Alerting goes nowhere useful; edge/Redis not monitored 🟠

> 🔄 **Current code:** 🟡 Partial. Alerting stays on AWS only: email through SNS, with no third-party paging, by the owner's choice.
> - **stg alerts too:** `enable_ops_email` and `enable_all_alarms` are on in stg as well as prod, so every alarm emails `OPS_EMAIL` there.
> - **ALB 5xx is a rate:** `alb_5xx` is the services' 5xx plus the load balancer's own (`HTTPCode_ELB_5XX_Count`) as a share of requests, over 5% for 3 of 5 minutes. Minutes under 20 requests count as 0, and `FILL` covers minutes with no 5xx data.
> - **Slow responses:** an `alb_slow` alarm fires on p95 `TargetResponseTime` over 3 s for 3 of 5 minutes.
> - **Valkey:** `valkey` alarms (where `enable_all_alarms`) on engine CPU over 80%, memory over 80%, and any evictions, each across every node.
> - **Edge** (`infra-live-edge/terraform/alarms.tf`, `enable_alarms`, stg and prod): an alert topic in us-east-1, emailing `OPS_EMAIL` (passed to the edge workflow), and a `cloudfront_5xx` alarm on the distribution's `5xxErrorRate` over 5%. That's a free default metric, and it covers Lambda@Edge failures, since they reach viewers as 5xx.
> - **Checked:** stack `terraform test` assertions for the ALB and Valkey alarms (and none in dev); validate, tflint and checkov for both stacks.
>
> Still open: CloudFront access logs, an outside uptime check (CloudWatch Synthetics), and push notifications to the AWS Console Mobile app (AWS User Notifications). On-call paging would need Incident Manager, which may not be open to new accounts.
>
> Also still open: fix 4 (the healthy-hosts alarm is `< 1`, `cloudwatch.tf:157`, not relative to the minimum), fix 6's `ReplicationLag` (the Valkey alarms at `cloudwatch.tf:331-339` cover CPU, memory and evictions only), and fix 7 (no retention is set on the Lambda@Edge log groups). Fix 1 is settled as email only (the owner's choice), so the first acceptance criterion reads "a test alarm email arrives in stg".

**Where:**
- `infra-live-backend/terraform/cloudwatch.tf:38`: an email subscription that has to be confirmed by hand.
- `enable_ops_email` is `false` in dev, sbx **and stg** (`stg.tfvars:57`) and true only in prod. Stg has basic alarms that notify nobody.
- `cloudwatch.tf:117`: the healthy-hosts alarm fires at `< 1`.
- `cloudwatch.tf:143`: the 5xx alarm is an absolute count of 10, Target only (no `HTTPCode_ELB_5XX_Count`).
- `infra-live-edge/terraform/cloudfront.tf:45`: no CloudFront logging. The edge stack has no `aws_cloudwatch_log_group` at all.

**Existing alarms:**
- Basic (stg/prod): healthy hosts, 5xx.
- Prod only: API/worker CPU and memory 85%, worker processing-stuck, pending-jobs > 100, Redis `CurrConnections < 1`.
- All environments: the two scaling alarms.

**Not covered:** Redis CPU, memory and evictions; worker running-task count; latency; ELB 5xx; CloudFront and Lambda@Edge errors; WAF blocks.

**Fix:**
1. Route SNS to **PagerDuty/Opsgenie** (HTTPS) and/or **Slack** (AWS Chatbot) in stg and prod.
2. Enable CloudFront standard logging (v2) in prod.
3. **Edge alarms** (us-east-1, namespace `AWS/CloudFront`, dimension `Region=Global`): `5xxErrorRate > 1%`, plus `LambdaExecutionError`, `LambdaValidationError` and `LambdaLimitExceededError`. Use dimensions `DistributionId` + `Region=Global`. These are **default** (free) metrics; the `Lambda*Error` ones are believed default too (*uncertain*). Additional (paid) metrics are only needed for per-status-code error rates, `OriginLatency` and `CacheHitRate`.
4. Healthy-hosts threshold relative to the minimum, e.g. `< ceil(api_min_capacity * 0.5)`.
5. 5xx as a **rate** with metric math, `(FILL(Target_5XX,0) + FILL(ELB_5XX,0)) / RequestCount * 100 > 1`, for 3 of 5 periods. Without `FILL`, missing 5xx data makes the expression empty. Add a p95 `TargetResponseTime` alarm.
6. **Redis alarms:** `EngineCPUUtilization > 70`, `DatabaseMemoryUsagePercentage > 75`, `Evictions > 0`, `ReplicationLag`.
7. **Lambda@Edge log retention:** logs are created in **every regional-edge-cache region** (about 13), not just the three provider aliases. Use a scheduled script/Lambda that sets retention on every `/aws/lambda/us-east-1.<fn>` group across regions.
8. **Per-region synthetic health:** `/api/health` through CloudFront only ever hits the bootstrap region (`tpl:65`). Add **CloudWatch Synthetics** canaries that hit each regional ALB directly with the origin-verify header. Route 53 health checks **can't** send custom headers, so they'd get the ALB's 403.
9. Keep each service's `/health` (its `app/main.py`) **shallow** for the ALB, as it is today: it doesn't check Mongo or Redis, which correctly avoids cascading failure. Add a separate dependency signal (a metric for Mongo/Redis reachability per task) instead of deepening the health check.

⚠️ **Pitfall:** `Region=Global` applies to `AWS/CloudFront`, not `AWS/Lambda`. Lambda@Edge's `AWS/Lambda` metrics are per region, under the function name `us-east-1.<fn>`.

**Acceptance criteria:**
- A test alarm email arrives in stg (email only, by the owner's choice).
- Edge, Redis and latency alarms exist.
- No log group has unlimited retention.

---

### OBS-02 — "Processing stuck" alarm will fire constantly 🟡

> 🔄 **Current code:** ✅ Done.
> - **Stuck jobs:** the stuck alarm uses `OldestRunningJobAgeSeconds` > 600 (`cloudwatch.tf`).
> - **Due jobs only:** `pending_count` counts only due jobs (not ones waiting out a retry delay), so retries don't scale workers out.
> - **Waiting jobs:** `OldestPendingJobAgeSeconds` (the longest a due job has waited, since it was made or its retry came due) is published by each circle's leader, with a `jobs-waiting` alarm over 300 s for 3 of 5 minutes (stg, prod).
> - **Checked:** tests in `common`; on the local stack, all four circles publish it.

**Where:** `infra-live-backend/terraform/cloudwatch.tf:52-63`. It fires when Maximum `ProcessingJobCount > 0` for 10 minutes, which is always true under steady load.

**Fix:**
- Emit and alarm on the **age of the oldest processing job** (`OldestProcessingJobAgeSeconds`). Base the threshold on the **real lease / total LLM budget** (JOB-01), not on `llm_timeout`.
- Also emit `OldestPendingJobAgeSeconds`. It works as a queue-latency SLO and is a better scale-out signal than the count.
- Scope both metrics with the same region scoping the worker uses (`_LOCATION_SCOPE`).
- `PendingJobCount` also counts jobs whose `retry_after` is still in the future, which inflates scale-out during provider outages. Exclude them, or emit them separately.

⚠️ **Pitfall:** every task in a region emits the **same** region-wide count, which is harmless because the alarms use Average/Maximum and the step policy uses `metric_aggregation_type = "Average"`. **Never change these to Sum**: that multiplies the value by the task count. Metrics go to each region's own CloudWatch, so regions don't collide. Add a `Region` dimension before building cross-region dashboards or metric streams.

**Acceptance criteria:** The alarm stays OK under steady load and fires when a job is stuck.

---

### OBS-03 — Dead workers raise no alarm 🟡

> 🔄 **Current code:** ✅ Done.
> - **Job metrics:** one leader per region emits the job metrics, and `pending_jobs_missing` breaches when they stop.
> - **Health checks:** workers have a heartbeat health check (APP-06), so ECS replaces a hung one.
> - **No running tasks:** a `no_tasks` alarm for every runtime (HTTP services, workers, the collector) fires when it has had no running task for 3 minutes. It uses the free `AWS/ECS` CPU metric: missing data is breaching, since ECS publishes it only while a task runs. So it doesn't need Container Insights (on only in prod).

**Where:** the `PendingJobCount` metric, which only the workers emit. All the related alarms use `treat_missing_data = "notBreaching"` (`autoscaling.tf`).

**Problem:** If workers crash-loop, no metric arrives, so nothing alarms and nothing scales out. The queue silently grows.

**Fix:**
- Alarm on ECS `RunningTaskCount < worker_min_capacity` (Container Insights, which is on in prod only: `enable_container_insights`).
- Emit `PendingJobCount` from **one leader per region** (a Redis lock, like session cleanup), not from all 15–200 API tasks. Use the same region scoping as the worker (`locations_for_region(settings.aws_region)`). A small scheduled Lambda also works.
- Use `treat_missing_data = "breaching"` on a dedicated "metric missing" alarm.
- Note that the first datapoint only arrives after the worker's first 60 s sleep, so allow for that in startup alarms.
- Add a worker container health check (APP-06), because a worker with wedged slots keeps emitting metrics.

**Acceptance criteria:** Stopping all workers raises an alarm within 5 minutes.

---

## Networking

### NET-01 — Prod VPC CIDRs identical in every region 🟠/🟡 (High if DEC-01 = B; Medium until Stage 2 if A)

> 🔄 **Current code:** ✅ Done (see the implementation note below): `vpc_cidrs` per environment and region, for example `tfvars/prod.tfvars:11`. No Atlas project CIDR is needed: stg and prod reach Atlas through PrivateLink (`atlas.tf:2-14`), where it doesn't matter; it is only needed if cross-region VPC peering is ever chosen.

> With the DB in ap-south-1 only (DB-01 Stage 1), **any private path from eu-west-1/us-east-1 to Atlas** (cross-region VPC peering, or Transit Gateway into the ap-south-1 VPC) needs unique, non-overlapping CIDRs for every backend VPC **and** for the Atlas project CIDR (pick an Atlas CIDR outside `10.0.0.0/8` ranges used here, e.g. `192.168.248.0/21`). The Atlas project's AWS CIDR for a region (/21–/24) must be set **before the first dedicated cluster is created in that region**, and can't be changed afterwards. This is required if DEC-01 = B. If DEC-01 = A (ap-south-1 only), it remains important for Stage 2 but isn't urgent.

**Where:** `infra-live-backend/terraform/tfvars/prod.tfvars:9-16`. CIDRs are set per **environment**, so every prod region uses `10.22.0.0/16`. The environments themselves don't overlap (10.2/10.12/10.22/10.32).

**Problem:** Identical CIDRs rule out VPC peering, Transit Gateway, and per-region Atlas peering later.

**Fix:**
1. A per-region CIDR map, e.g. `vpc_cidrs = { "ap-south-1" = "10.22.0.0/16", "eu-west-1" = "10.23.0.0/16", "us-east-1" = "10.24.0.0/16" }`, or `cidrsubnet()` from a per-environment /12.
2. `/20` private subnets **before** adopting smaller tasks, derived with `cidrsubnet()`.

⚠️ **Pitfalls:**
- Changing the VPC CIDR **or any subnet CIDR** forces replacement of the subnets and everything inside them: ECS services, Redis and endpoints. For already-deployed regions, either keep the existing CIDR (change only new regions) or plan a blue/green VPC migration.
- New `/20`s must not overlap the existing `10.22.1–6.0/24`.

**Acceptance criteria:** Every (environment, region) pair has a unique CIDR; private capacity is ≥ 3× the maximum task count.

> ✅ **Implemented** before any environment was deployed, so nothing had to be replaced. `vpc_cidrs` in each `tfvars/<env>.tfvars` gives one `/16` per region: dev `10.2–4`, stg `10.12–14`, prod `10.22–24`, sbx `10.32–34`, ap-south-1 first. All three regions are listed even when not deployed, so their blocks are reserved. `modules/network/main.tf:40-41` derives public `/24` ×3 (`10.x.1–3.0`) and private `/20` ×3 (`10.x.16/32/48.0`) (`vpc.tf` calls the module): about 12,270 private IPs per region against a prod peak of about 520. Terraform validates the shape (`10.x.0.0/16`) and uniqueness within an environment; uniqueness across environments follows the numbering plan. **Only if cross-region VPC peering is ever chosen** (stg and prod use PrivateLink): set the Atlas project's AWS CIDR for ap-south-1 (outside `10.0.0.0/8`, e.g. `192.168.248.0/21`) **before** creating the first dedicated cluster. It can't be changed afterwards.

---

## Terraform structure & configuration

### TF-01 — No reusable modules; adding a region is manual everywhere 🟠

> 🔄 **Current code:** ✅ Done. Modules: `modules/{alb,ecs-service,events,network,redis}`, with lock files and `-lockfile=readonly`. `local.split_services` (`services.tf`) gives 9 HTTP runtimes, 8 workers and an OTel collector, all on `modules/ecs-service`. **Region input and allow-list (fix 4):** every region input (`aws_regions`, `backend_regions`, `target_aws_regions`, and `bootstrap_region`) is free text, a comma-separated list, or a JSON array from a caller. Each workflow's first job checks it against `shared/routing.json`'s regions and turns it into the JSON array later jobs read (`regions_json`, `scripts/workflow-inputs.sh`, 50 tests); terraform-live-all and the scheduler have that job too. Terraform's region validations (backend `aws_region` and `vpc_cidrs`, edge `backend_regions`, scheduler `target_aws_regions`) read the same file, and a stack test refuses a region outside it. There are no hand-written 2ⁿ − 1 dropdowns, so allowing a region is one entry in `shared/routing.json` (each environment still adds that region's `vpc_cidrs`, certificate and buckets). An `edge-origin` module isn't needed: the edge stack no longer has per-region providers or origins to repeat.

**Where:**
- All `infra-live-*/terraform` stacks: e.g. hand-written `public_1/2/3` and `private_1/2/3` in `infra-live-backend/terraform/vpc.tf`, and per-region blocks in `infra-live-edge/terraform/data.tf:21-37` and `provider.tf`.
- Workflow region-conditional code: per-region secret checks at `terraform-live-backend.yml:149-157`, and `case` blocks at `:195-200`, `:226-243` and `terraform-live-edge.yml:172-177`.
- The 2ⁿ−1 region dropdown appears in **seven** workflows: `terraform-live-backend.yml:37-43`, `terraform-live-edge.yml:45-51`, `terraform-live-all.yml:65-71`, `terraform-live-scheduler.yml:66-72`, plus `deploy-`/`promote-`/`restart-live-backend.yml`.
- No `.terraform.lock.hcl` is committed, and `terraform init` doesn't use `-lockfile=readonly`.

**Fix:**
1. A `modules/` directory with `network`, `ecs-service` (shared by API and worker), `redis`, `alb` and `edge-origin`.
2. Regions driven by one list/map (as built: `shared/routing.json`).
3. Replace the per-region **secrets** `case` blocks with GitHub **variables** (`vars.*`), since ACM ARNs and bucket names aren't secret. Dynamic lookup works today, so the `case` blocks can go now:
   - for example, `vars[format('ACM_CERTIFICATE_ARN_{0}', …)]`;
   - the comment at `terraform-live-backend.yml:184` ("does not support dynamic secret references") is wrong.
4. Replace the dropdown with a comma-separated input validated against the allow-list.
5. Commit `.terraform.lock.hcl` (`terraform providers lock -platform=linux_amd64 -platform=darwin_arm64`) and use `init -lockfile=readonly` in CI.

> ✅ **Fixes 3 and 5, and the edge part of 2:**
> - **Lock files:** a `.terraform.lock.hcl` is committed per stack (linux_amd64, darwin_arm64 and darwin_amd64 hashes), and the four Terraform workflows run `init -lockfile=readonly`.
> - **Per-region values:** they're environment **variables** holding JSON maps keyed by region (`ACM_CERTIFICATE_ARNS`, `UPLOADS_BUCKET_NAMES`, `REGIONAL_LOGGING_BUCKET_NAMES`), read with `jq`/`fromJSON`. The suggested `vars[format('ACM_CERTIFICATE_ARN_{0}', …)]` **doesn't work**: GitHub expressions have no `upper()`/`replace()` to turn `ap-south-1` into `AP_SOUTH_1`, and variable names can't contain hyphens.
> - **Edge providers:** `infra-live-edge` has no per-region providers or bucket lookups; its CSP hosts come straight from `uploads_bucket_names`.
>
> **Modules (1):** `modules/network`, `modules/ecs-service`, `modules/alb`, `modules/redis` and `modules/events`, called from `infra-live-backend`. Each module has `terraform test` coverage against a mock provider, and `infra-live-backend/terraform/tests/stack.tftest.hcl` checks the wiring. CI and `check.sh` lint, scan and test `modules/`. See `modules/README.md`.
>
> **Services:** every ECS service is one entry in `local.services` (`infra-live-backend/terraform/services.tf`). Its task role, security group, log group, ECS service, scaling and alarms are created with `for_each`, and it's listed in the `ecs_services` SSM parameter. The deploy, restart and promote workflows read that list (shared logic in `scripts/ecs-services.sh`, tested against a fake aws CLI), so a new service needs no workflow change. The ALB routes to every HTTP service (`modules/alb` `targets`: one target group and listener rule each, path-routed rules first and at most one catch-all last, all requiring `X-Origin-Verify`).
>
> Fixes 2 and 4 are done too, per the 🔄 note at the top of this item (`shared/routing.json` is the region list; free-text region inputs replace the dropdowns).

⚠️ **Pitfall:** use `moved {}` blocks. The refactor plan must show **0 to destroy**.

**Acceptance criteria:** A fourth region is a config-only change; the refactor plan shows only moves.

---

### TF-02 — Task definition `:latest` bootstrap and config drift 🟡

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases.

> 🔄 **Current code:** ⬜ Open. The bootstrap uses `:latest` (`infra-live-backend/terraform/ecs.tf:79`), and `modules/ecs-service/main.tf:166` ignores `task_definition` and `desired_count`.

**Where:**
- `infra-live-backend/terraform/ecs.tf:52,216`: the image is `:latest`, which is never pushed (the repos are IMMUTABLE).
- `ecs.tf:185,313`: `ignore_changes = [task_definition, desired_count]`.
- Deploy and promote clone the **latest revision** of the family (`deploy-live-backend.yml:269,365`, `promote-live-backend.yml:448,540`).
- Restart uses `--force-new-deployment` with the pinned revision (`restart-live-backend.yml:145-148`).

**Problems:**
- **Fresh apply, including every nightly re-create:** services start on the nonexistent `:latest` and fail until a deploy runs.
- Terraform-only changes (env vars, CPU/memory, the ADOT sidecar) create a new revision that nothing rolls out until the next deploy. Restart **does not** pick them up; it only refreshes Secrets Manager values.

> Restart's `--force-new-deployment` is harmless here, because restart reuses the pinned revision.

**Fix (A recommended):**
- **A:** Terraform owns the task definition. The image tag comes from an SSM parameter written by deploy/promote (`/app/env/backend/region/image_tag`). Drop `task_definition` from `ignore_changes` and keep `desired_count` ignored. The fresh-apply problem is solved because the parameter holds the last good tag.
- **B:** Add a **"redeploy current image"** mode to `deploy-live-backend` (none exists today: it always rebuilds from the checked-out ref) and trigger it after `terraform apply` when the task definition changed.

**Acceptance criteria:**
- A fresh environment apply comes up healthy without a separate deploy (if an image exists).
- An env var change reaches running tasks automatically.

---

### TF-03 — Prod sizing: single-process uvicorn makes CPU scaling inert 🟠

> 🔄 **Current code:** 🟡 Partial. Sizing is per tier in `runtime_sizes`, with desired = min, and every fix that doesn't need a deployed environment is done (buddy-common 0.32.0):
> - **Fix 2:** each service sets `deployment_maximum_percent`: 150 where the desired count is 2+, else 200 (one extra task), with the minimum 100% healthy (`modules/ecs-service`, which refuses a surge with no room for an extra task).
> - **Fix 3:** already in place: HTTP runtimes track ALB requests per target (1000/min), CPU and memory. LLM calls are in workers, so long requests don't skew it.
> - **Fix 5:** workers run on a capacity provider strategy: the first task on demand, then 3 `FARGATE_SPOT` per on-demand one (`worker_spot`; `spot_weight = 0` turns it off). Switching an existing service to a capacity provider strategy replaces it; under full apply/destroy that is part of a normal apply, with no data at stake.
> - **Fix 6:** `common/serve.py` keeps idle connections `HTTP_KEEP_ALIVE_SECONDS` (the ALB's explicit 60 s idle timeout + 5) and gives in-flight requests 25 s on SIGTERM, inside ECS's 30 s. No proxy trust was added.
> - **Fix 8:** `mongodb_connection_budget` (required) fails the plan when every Mongo runtime at its peak × (pool 5 + 6 monitoring) exceeds it. stg is on M10 (for DB-05's Test Failover), so its budget is 1050 (70% of M10's 1500) and its max counts are 5 / 4 / 3 / 5 (76 tasks, 836). By the owner's choice (DB-01: prod on M10), prod's budget is 1050 too, and its max counts are http 7, auth 9, worker 3, generating-worker 4: 93 tasks, 1023 connections.
> - **Tests:** the stack test (8 runs: surge, Spot, keep-alive, the budget and its failure), the module test (18), `test_serve.py`.
> - **Fixes 4 and 7 need no change:** workers already run at 256–1024 CPU, and there's one process per task (no `--workers`). **Still open:** the stg load test (fix 1's counts, with fix 9's bcrypt cost in a login storm), and raising prod's max counts with a larger Atlas tier (DB-01).

**Where:** `infra-live-backend/terraform/tfvars/prod.tfvars`, `backend/Dockerfile:52` (uvicorn, no `--workers`), `ecs.tf:31,151,287`.

**Problems:**
- **Single-process uvicorn on a 4 vCPU task** uses at most about 1 vCPU, roughly 25% task CPU. The 60% CPU target-tracking policy and the 85% CPU alarms **can never fire**, so scaling happens only on request count and memory. The worker is also one asyncio process on 4 vCPU.
- `desired_count = 2` vs `api_min_capacity = 15`, and `worker_desired_count = 2` vs `worker_min_capacity = 5`: the desired counts are meaningless.
- `deployment_minimum_healthy_percent`/`maximum_percent` aren't set, so the defaults of 100/200 apply. Deploys temporarily **double** the tasks, and so the Fargate vCPU quota needed: about 1,000 vCPU at maximum scale, 2,000 during a deploy.
- `ALBRequestCountPerTarget = 1000/min` hasn't been validated against long LLM calls.

**Fix:**
1. **Right-size:** about 1 vCPU / 2 GB tasks with one uvicorn process (or 2 vCPU with `--workers 2`). Recalculate min/max counts from a load test, and set `desired_count = min`.
2. Set `deployment_maximum_percent = 150` (or similar) to bound the deploy surge, and request Fargate quota for peak × surge in each region.
3. Prefer scaling on `ALBRequestCountPerTarget` and/or `TargetResponseTime`. Keep CPU as a guard.
4. Workers: an I/O-bound worker needs about **0.5 vCPU / 1 GB** with concurrency 20–50, not 4 vCPU / 8 GB with concurrency 5 (`prod.tfvars:36-40`). Raising concurrency multiplies Mongo polling, so do **DB-02's poll redesign first**.
5. Put part of the worker capacity on **Fargate Spot**. Add `FARGATE_SPOT` to `aws_ecs_cluster_capacity_providers` (`ecs.tf:31`) and replace `launch_type` (`:151`, `:287`) with `capacity_provider_strategy`. Spot interruptions need APP-06 and JOB-01.
   - ⚠️ Changing `launch_type` → `capacity_provider_strategy` is believed to force **service replacement**, i.e. destroy then create, with downtime. Confirm with `terraform plan`, and use a new service name + `create_before_destroy`, or a maintenance window.
6. **uvicorn flags** in `backend/Dockerfile:52`:
   - `--timeout-keep-alive` = ALB `idle_timeout` + 5. Derive it from the ALB value (60 today, maybe 120 after APP-03) rather than hard-coding it. Uvicorn's default of 5 s against the ALB's 60 s causes intermittent **ALB 502s**.
   - `--timeout-graceful-shutdown` must be **below** ECS `stopTimeout` (default 30): e.g. 25, or raise `stopTimeout`.
   - **Don't** enable uvicorn proxy trust (`--forwarded-allow-ips`); see APP-01's pitfall. Client-IP logic stays in `_get_client_ip`.
7. **If using `--workers N`:** each process runs lifespan separately: its own `init_indexes` (DB-03), its own cleanup task (AUTH-06), its own in-memory limiter fallback, and its own Mongo pool (Motor default `maxPoolSize=100`).
8. **Budget Atlas connections** as tasks × workers × pool per region × regions, and keep it under the Atlas tier limit (DB-02).
   - With an M10/M20 database, the **DB, not Fargate, is the scaling ceiling**.
   - Set `api_max_capacity` and `worker_max_capacity` from DB-02's budget, e.g. tens of tasks in total, not hundreds.
   - Raise them only together with the Atlas tier (auto-scaling ceiling) after a load test.
   - The DB's CPU (2 vCPU on M10/M20) is likely to saturate before ECS does. Watch Atlas `System CPU` and `Normalized Process CPU`, and add Atlas alerts to the on-call route (OBS-01).
9. Include **bcrypt CPU** (about 250 ms per hash at 12 rounds; AUTH-04) in login-storm sizing.

⚠️ **Pitfall:** smaller tasks multiply the task count, so do NET-01's `/20` subnets first. They also multiply Mongo connections (DB-02).

**Acceptance criteria:**
- A load test shows CPU-based scaling engaging.
- Quotas are documented per region.
- Desired equals min.
- `api_max_capacity`/`worker_max_capacity` equal the DB-02 budget values documented in `docs/infra-operations.md`.

---

### TF-04 — Redis oversized and mis-shaped for future caching 🟡

> 🔄 **Current code:** 🟡 Partial. Valkey 8.0 on right-sized `cache.t4g.*` nodes: dev/sbx `cache.t4g.micro`, stg `cache.t4g.small`, prod `cache.t4g.medium` × 2 (primary + 1 replica, multi-AZ). `engine_version` is a variable (default `"8.0"`, parameter group family derived from it, `create_before_destroy`), and the `elasticache.tf` comment matches the tfvars. The `modules/redis` parameter group sets `maxmemory-policy = noeviction`, and `modules/redis/tests/redis.tftest.hcl` asserts it; it takes effect in place at the next apply of each backend stack. Every key here has a TTL (rate-limit counters, LLM limits, leader locks, the `authz:{sub}` cache auth writes at sign-in), so ElastiCache's default `volatile-lru` could evict counters and locks under memory pressure. Every runtime except the collector uses Valkey (`services.tf:346`). Still open: confirm the working set with a load test before moving prod to `cache.r7g.large`.

**Where:** `infra-live-backend/terraform/elasticache.tf`, `prod.tfvars:19-21` (`cache.r6g.4xlarge`, `elasticache_replica_count = 2`, multi-AZ). The parameter group is empty (`elasticache.tf:47-54`), so the default `volatile-lru` applies. `engine_version = "7.1"` is hard-coded (`:68`).

**Fix:** see [Appendix A](#appendix-a--caching-recommendation).

**Acceptance criteria:**
- The node type is justified by a working-set estimate.
- `maxmemory-policy` is set explicitly per workload.
- The engine version is a variable.
- The node-type comment at `elasticache.tf:4-12` matches the tfvars.

---

### TF-05 — Bucket policies: no TLS-only deny; manual buckets 🟡

> 🔄 **Current code:** ✅ Done. Every Terraform-managed bucket policy ends with `DenyInsecureTransport`, and **the uploads buckets have one too** (`aws_s3_bucket_policy.uploads`, `infra-live-backend/terraform/s3.tf`): the only statement, since access is the task roles' IAM. It's removed with the environment, like the uploads CORS and lifecycle rules, while the bucket and its photos stay; the stack test asserts it. **The buckets stay outside Terraform state, by the owner's choice** (no `import {}`). They're created by hand and outlive the environment on purpose (uploads and logs must survive a destroy, as the Atlas data does), so an environment stack owning them would delete them, or fail on a non-empty bucket, at every destroy.

**Where:** `infra-live-edge/terraform/s3_backend_policy.tf`, `infra-live-frontend/terraform/s3_policy.tf`, `infra-live-backend/terraform/s3.tf` (uploads and `regional_logging`).

> Each bucket has **one** owning stack (enforced by `docs/environments.md` §5): assets → edge, uploads → backend, SPA → frontend, global logging → edge, so no two stacks overwrite each other. The real risk is that `aws_s3_bucket_policy` wipes any **manually** added statements on these manually created buckets.

**Fix:**
- Add a `Deny` statement on `aws:SecureTransport = false` to every policy.
- Bring the buckets under Terraform (`import {}` blocks) with versioning, encryption, public-access block and lifecycle in code.
- Keep the single-owner rule documented.

**Acceptance criteria:** Every bucket policy denies non-TLS; the buckets themselves are in Terraform state.

---

### TF-06 — Cross-stack SSM coupling is order-sensitive 🟡

> 🔄 **Current code:** ✅ Done. `terraform-live-frontend.yml:130-169` and `terraform-live-edge.yml:253-298` check the SSM parameters first and fail with "Ensure infra-live-… has been applied". The order is in `docs/infra-operations.md`.

**Where:** `infra-live-edge/terraform/ssm_read.tf:14`, `infra-live-frontend/terraform/ssm_read.tf:6`. The chain is backend → SSM → edge → SSM → frontend.

**Fix:**
- Add a **workflow pre-check** step that runs `aws ssm get-parameters` for every required path and fails with a clear "run X first" message.
- Or use `data "aws_ssm_parameters_by_path"` with a `postcondition` on its returned names.
- Keep `terraform-live-all.yml` as the recommended entry point, and document the order in `docs/infra-operations.md`.

**Acceptance criteria:** Applying the frontend stack before the edge stack fails fast with a clear "run terraform-live-edge first" message.

⚠️ **Pitfall:** a `precondition`/`check` on `data "aws_ssm_parameter"` doesn't work, because a missing parameter makes the data source read itself fail before any condition is evaluated.

---

## WAF

### WAF-01 — CRS 8 KB body limit blocks audio/LLM; rate-limit gaps 🟠

> 🔄 **Current code:** 🟡 Partial: fix 1 is done in `infra-live-edge/terraform/waf.tf`.
> - The Core Rule Set's `SizeRestrictions_BODY` is overridden to `count`.
> - A new `BodySizeLimit` rule (priority 15) blocks a body over 8 KB with a 413 `body_too_large`, the services' own answer. Anything past CloudFront's 16 KB inspection window counts as over (`oversize_handling = MATCH`).
> - Four routes are exempt (`local.large_body_paths`, an anchored regex on the URI path). Each is capped by its service instead (APP-09):
>   - `POST /api/v1/speech/transcriptions` (10 MB);
>   - `PUT /api/v1/children/{id}/onboarding` (about 11 KB);
>   - `PATCH /api/v1/children/{id}/transform` (64 KB);
>   - `PUT /api/v1/children/{id}/growth-areas/{area_id}` (64 KB).
>
> The regex was checked against every route in `backend/openapi/*.json`: only those four match, and routes under them (`…/generation`, `…/photos/presign`) keep the 8 KB limit. A new route whose bodies pass 8 KB has to be added to `local.large_body_paths`.
>
> - **Rate rule (part of fix 3):** `RateLimitPerIP` counts only requests whose path starts with `/api/` (`scope_down_statement`), and its limit is 3,000 per 5 minutes per IP (`local.api_rate_limit_per_5_minutes`). The web app's own files don't count, so many people behind one address (a mobile carrier's shared IPs, an office) aren't blocked for loading the site. The services' per-route limits stay the finer check.
>
> ⏸ **Deferred (owner's decision):** the rest of fixes 2–4. That's a count-mode switch for new rule groups, a strict WAF rule on the auth routes (the services already limit them per IP and per account, AUTH-04), pinned managed-group versions, and the anonymous-IP list.
>
> Still open:
> - the acceptance check (a 5 MB recording through stg CloudFront), which needs a stg apply;
> - watching the CRS `*_BODY` rules' counts on `speech/transcriptions`, since they still inspect the first 16 KB of a recording.

**Where:** `infra-live-edge/terraform/waf.tf`:
- Geo block (priority 5, custom rule, `:38-62`)
- Core Rule Set (p10)
- KnownBadInputs (p20)
- IpReputation (p30)
- `RateLimitPerIP` (p40, `:139-143`: `limit = 1000`, `evaluation_window_sec = 300`, aggregates on IP, no scope-down, covers the whole distribution)

No `version` is pinned and there are no `rule_action_override`s. WAF is enabled only in stg/prod (`enable_waf = false` in dev/sbx).

**Request-body sizes per route (the services' own caps):**

| Route | Max body accepted by the service |
|---|---|
| `POST /api/v1/speech/transcriptions` (multipart) | 10 MB recording plus 512 KB (shared's `MAX_BODY_BYTES`) |
| `PUT /api/v1/children/{id}/onboarding` | about 11 KB |
| `PATCH /api/v1/children/{id}/transform` | 64 KB (transform's `MAX_BYTES`) |
| `PUT /api/v1/children/{id}/growth-areas/{area_id}` | 64 KB (grow's `MAX_AREA_BYTES`) |
| All others | under 8 KB; every service refuses a body over 1 MiB (`backend/common/body_limit.py`) |

**Problems:**
- **CRS body rule:** `SizeRestrictions_BODY` (8 KB) blocks the four routes above. It runs in count mode, with `BodySizeLimit` and its exemptions in its place (fix 1). dev and sbx have no WAF, so a new large-body route breaks only in stg and prod.
- Every rule group blocks immediately, with no count-mode trial.
- The single global rate limit counts static assets and throttles carrier-NAT users. There's no stricter limit on `/api/v1/auth/login|register|google|refresh`.
- Managed rule group versions aren't pinned.

**Fix:**
1. `rule_action_override { name = "SizeRestrictions_BODY" action_to_use { count {} } }` on CRS. Then add custom size rules:
   - **Skip** body-size inspection for `/api/v1/audio/*`. A CloudFront web ACL inspects only the first **16 KB** of a body (configurable up to 64 KB), so WAF **can't** enforce 10 MB. Enforce that in the app (APP-09); WAF can at most check the `Content-Length` header.
   - For the JSON-heavy paths (`/api/v1/llm/*`, `/api/v1/jobs`, `/api/v1/children*`, `/api/v1/user/{observations,ninety-day-plan,completed-growth-areas}`), size rules run in **count mode only**. Valid LLM/job bodies can reach about 200 KB when escaped, and children's bodies are unbounded today. Enforce the real limits in the app (APP-09, APP-10).
   - To evaluate bodies above 16 KB, set `association_config { request_body { cloudfront { default_size_inspection_limit = "KB_64" } } }` on the web ACL. There's an extra per-request charge above 16 KB.
   - 8 KB for everything else, including auth.
   - Also cap prompts by **bytes** (not characters) in the app.


   > ⚠️ A blanket 8 KB limit would break the six JSON endpoints above.
2. A variable to deploy new rule groups in `count` mode.
3. Scope the global rate rule to `/api/*` and raise it. Add a strict rule on `/api/v1/auth/(login|register|google|refresh)`, e.g. 20–50 per 5 minutes, using **custom keys** (IP + JA3 fingerprint; check whether JA4 is available as a rate-based key).
4. Add `AWSManagedRulesAnonymousIpList`, and consider Bot Control / ATP (paid). The SQLi rule set adds little against MongoDB. Pin `version` on every managed group.

⚠️ **Pitfalls:**
- Don't aggregate on `X-Forwarded-For`. On a CloudFront web ACL, WAF already sees the real client IP, and XFF is client-spoofable.
- Paths are `/api/v1/...`.
- Capacity: CRS 700 + KBI 200 + IPRep 25 + AnonIP 50 + rate/custom rules is about 1,000 WCU, under the 1,500 included.

**Acceptance criteria:**
- A 5 MB audio upload succeeds through stg CloudFront.
- Auth endpoints have their own limit.
- New rules can ship in count mode.

---

## Scheduler

### SCH-01 — Duplicate dispatch via Lambda async retries; no timeout/alarm 🟡

> 🔄 **Current code:** 🟡 Code done: fixes 1–4. Fix 5 is SEC-03 (done), and the acceptance check needs an applied environment.
> - **1:** `dispatcher.py` calls GitHub with `timeout=GITHUB_TIMEOUT_SECONDS` (10 s, inside the function's 30 s).
> - **2:** `aws_lambda_function_event_invoke_config.dispatcher` (`infra-live-scheduler/terraform/lambda.tf`) sets `maximum_retry_attempts = 0` and `maximum_event_age_in_seconds = 300`, so a failed or timed-out invocation never runs again and can't start a second apply or destroy. The CKV_AWS_116 skip now gives that reason.
> - **4:** the function logs to a Terraform-managed group with 30-day retention, `/<app>/<env>/scheduler/github-dispatcher` (through `logging_config`). It isn't the default `/aws/lambda/…` name, which Lambda creates itself and which would clash on apply. The role can only write to that group, and the unused `aws_caller_identity` data source is gone.
> - **Tests:** `infra-live-scheduler/lambda/test_dispatcher.py` (standard library only) checks the request, the timeout, and that GitHub errors and timeouts fail the invocation. It runs in `check.sh` and `check.yml`.
>
> - **2 (the rest):** where `enable_alarms` (stg; the scheduler can't run for prod), a topic, `<app>-scheduler-alerts-<env>`, emails `OPS_EMAIL` (`infra-live-scheduler/terraform/alarms.tf`). The `scheduler-dispatch-failed` alarm fires on any `AWS/Lambda` `Errors` of the function. The event invoke config's `on_failure` destination publishes the failed invocation (the schedule's event and the error) to the same topic, through a `sns:Publish` grant on the function's role. The workflow passes `TF_VAR_ops_email` from the `OPS_EMAIL` variable.
> - **3:** before dispatching, the function lists the workflow's `workflow_dispatch` runs from the last 60 minutes and skips if one has this dispatch's title. The title is `terraform-live-all.yml`'s `run-name` (action, environment, regions), and a test checks the two stay the same. If the runs can't be listed, it dispatches anyway: a missed start or stop is worse than a duplicate, which the workflow's concurrency group would run one after the other.
> - **Tests:** `test_dispatcher.py` also covers a duplicate skipped, other runs not counted, a failed list still dispatching, an event without the title inputs, and the title matching the run-name. `terraform validate` and tflint pass for the stack.
>
> Still open:
> - the acceptance check (one run and one alert after a simulated timeout), which needs an applied environment.

**Where:**
- `infra-live-scheduler/lambda/dispatcher.py:37` (`urlopen(req)` with no timeout).
- `infra-live-scheduler/terraform/scheduler.tf:97-100,138-141` (schedule retry policy).
- `infra-live-scheduler/terraform/lambda.tf:67` (CKV_AWS_116 skip), `:79` (timeout 30 s).
- The Lambda log group is unmanaged (no retention).

**Problem:** If GitHub accepts the dispatch but the call then errors or times out, the function fails. **Lambda's own async retries** (2 by default, because EventBridge Scheduler invokes Lambda asynchronously) run it again, which can start a second apply or destroy.

> The scheduler retry policy and the schedule's `dead_letter_config` cover only **delivery to Lambda**, so setting the scheduler's `maximum_retry_attempts = 0` doesn't fix the duplicate.

**Fix:**
1. `urlopen(req, timeout=10)`.
2. `aws_lambda_function_event_invoke_config` with `maximum_retry_attempts = 0`, `maximum_event_age_in_seconds = 300` (otherwise throttled or system-error events keep being retried for up to 6 h), and an `on_failure` destination (SQS/SNS), plus an alarm on Lambda `Errors` and on the destination.
3. Optional idempotency: before dispatching, list workflow runs created in the last N minutes for the same inputs and skip if one exists.
4. Manage the Lambda log group with retention.
5. See SEC-03 for the payload and trust hardening.

**Acceptance criteria:** A simulated timeout after a successful dispatch produces exactly one workflow run and one alert.

---

## GitHub Actions / pipelines

### CI-01 — Prod deploy/apply possible from any branch 🔴

> 🔄 **Current code:** 🟡 Partial. The branch rule (fix 1) is ⏸ deferred (owner's decision): to do later, not before the next releases. There's no CODEOWNERS file and no `main`-only ref guard on the deploy or apply workflows. By the owner's request (prod gets only what came through stg), every way into prod goes through stg:
> - **Application code:** only `promote-live-backend` and `promote-live-frontend`, from stg (CI-03); the deploy workflows refuse prod.
> - **Infrastructure:** a prod `apply` of `terraform-live-backend`, `-edge` or `-frontend`, alone or through `terraform-live-all`, first checks that the same commit had a successful stg apply of that stack (alone or in a full-stack run), and refuses otherwise. The check is `check_stg_first` in `scripts/workflow-inputs.sh`, in each workflow's `validate` job, before any prod credentials; it reads this repo's run history (`actions: read`), so no access to stg's AWS account is needed. Tests: `scripts/workflow-inputs.test.sh`. A prod `plan` or `destroy` isn't checked.
> - **Scheduler:** there is no prod scheduler (SEC-03).
> - **Not code changes:** `restart-live-backend` (same images) and `rollback-live-frontend` (an earlier prod release) stay as they are.
>
> Still open: the branch rule (fix 1, deferred), so a commit applied to stg from a feature branch could still follow to prod; and the mobile builds (`build-android-apk`, `build-ios-ipa`): their first `validate` job refuses prod unless the run is on the default branch, but a build doesn't need a stg build of the same commit first (the release signing is MOB-01, deferred).

**Where:** Every `workflow_dispatch` deploy, Terraform, promote, restart and mobile workflow. No workflow checks the ref (the only `github.ref*` use is the concurrency key at `check.yml:11`).

**Problem:** Anyone with write access can dispatch from a feature branch and apply that branch's Terraform, or deploy that branch's code, to **prod**. GitHub Environment "deployment branch" rules may exist in repo settings, but nothing in the repo shows or documents them.

**Fix:**
1. **Primary control:** repo settings → Environments → `prod` (and `stg`):
   - Deployment branches = `main` (and/or `v*` tags).
   - Required reviewers.
   - Prevent self-review.
2. **OIDC trust** scoped to `environment:prod` (SEC-04). Combined with (1), this ties AWS access to the ref.
3. Branch protection on `main`: required reviews, required `Check` status, no force-push. Add a CODEOWNERS entry (none exists) for `.github/workflows/` and `infra-live-*/`.
4. Optional in-YAML guard: a **separate first job without `environment:`** that checks `GITHUB_REF`, so it runs before any prod secrets are issued. This is defence-in-depth only, because it can be deleted on a branch.
5. `promote-live-frontend` checks out a SHA from SSM, not `GITHUB_REF`, so a ref guard does nothing there. See CI-10.
6. Document the settings in `docs/ci-cd.md`.
7. Check the GitHub plan. In **private** repos, deployment-branch rules and required reviewers need GitHub Pro/Team/Enterprise, and some protection options may need Enterprise; *uncertain*, so verify for this org.

⚠️ **Pitfall:** `workflow_dispatch` executes the YAML from the chosen branch, so in-workflow guards alone are not a control.

**Acceptance criteria:** Dispatching a prod job from a non-main branch is refused by GitHub (environment rule) before the job starts.

---

### CI-02 — Plan and apply in one job; scheduler applies with no plan 🔴

> 🔄 **Current code:** ⏸ Deferred (owner's decision): to do later, not before the next releases. ⬜ Open. Plan and apply share a job: backend `:408/:441`, edge `:329/:361`, frontend `:196/:223`. The scheduler applies with no plan (`terraform-live-scheduler.yml:233,267`).

**Where:**
- Backend: plan `terraform-live-backend.yml:321-323`, apply `:346-348`.
- Edge: `terraform-live-edge.yml:242`/`:270`.
- Frontend: `terraform-live-frontend.yml:145`/`:170`.
- **Scheduler (worse):** `terraform-live-scheduler.yml:185-187` runs `terraform apply -auto-approve` with **no saved plan and no summary**, and destroy is `apply -destroy -auto-approve` (`:211-213`). A plan is only produced when the action is `plan` (`:160`).
- `check.yml` never runs `terraform plan`.

**Problems:**
- Environment approval happens before the plan exists, so the reviewer approves blind.
- Plan and apply share the same `ROLE_ARN` (write/admin).
- In `terraform-live-all`, each called job has its own `environment:`, so one full-stack prod run needs several separate approvals (about 3 infra-only, about 6 with deploy), each given before its plan exists.

**Fix:**
1. Two jobs per stack:
   - `plan`: runs in a separate **`prod-plan`** environment (branch-restricted to `main`, no reviewers), with a plan role trusted for `environment:prod-plan`. Uploads the **encrypted** binary plan (it contains secrets; e.g. `age` with a key in secrets) plus the text summary.
     - Plan needs the environment's secrets (`ROLE_ARN`, `TF_VAR_*`), which only an environment-bound job can read, so "no environment" doesn't work.
     - With `use_lockfile = true`, the "read-only" plan role still needs `s3:PutObject`/`s3:DeleteObject` on `<state-key>.tflock`.
   - `apply`: `environment: prod` with reviewers, `needs: plan`. Shows the summary, downloads the plan, and applies that exact plan. Alternatively, re-plan in the apply job and fail if `terraform show -json` differs from the reviewed one.
2. Give the scheduler workflow the same plan → approve → apply flow.
3. Add a `terraform-plan-pr.yml` workflow: on `pull_request` touching `infra-live-*/**`, plan dev (optionally stg/prod with a read-only role) and post a PR comment.
4. Use separate OIDC roles: a plan role (read-only + state read + lockfile write) and an apply role trusted only for `environment:<env>` (SEC-04). A `pull_request` job's OIDC `sub` is `repo:<org>/buddy-app:pull_request`, so the **dev plan role** for PR plans may trust that subject. Fork PRs get no OIDC token and no secrets.
5. Restructure `terraform-live-all` so prod approval happens once, after all plans are shown (a plan-all job → a single approval job → apply jobs).

**Acceptance criteria:**
- Prod apply is approved **after** the plan is visible.
- Every infra PR gets a plan comment.
- The scheduler never applies without a reviewed plan.

---

### CI-03 — Deployed image ≠ scanned image; prod deploy bypasses promotion 🟠

> 🔄 **Current code:** ✅ Done (all six fixes). **Signing (fixes 1–2):** deploy-live-backend signs each region's pushed image with cosign keyless (GitHub OIDC; v2.6.5, checksum-pinned in `scripts/install-cosign.sh`) and attaches its CycloneDX SBOM as a signed attestation. Deploy and promote check the signature against this repo's `deploy-live-backend.yml` identity before each rollout (`verify_signature`) and register task definitions as `<repo>@<digest>`, so ECS runs only the checked image; promote copies the signature and attestation with the image (`copy_signatures`) and reads a digest-pinned source's tag from ECR (`tag_for_digest`). A higher-priority ECR lifecycle rule keeps 60 `sha256-*` items apart from the 30 releases (fix 5's lifecycle concern). `ecs-services.test.sh` (77 tests) covers signing, re-runs, a signature from another workflow or repo, a ref by tag, attestation, copying and an unsigned promote. **Also done:** no direct prod deploy (fix 3), the digest-pinned base without `apt-get upgrade` (fix 4; one pinned package upgrade until a base digest has it, see below), the registry copy by digest (fix 6, CI-09). **Not done, by choice:** SLSA build provenance (it needs `buildx` attestations and a different scan-then-push order); the SBOM attestation covers what's inside. The first real signature happens at the first stg or dev deploy.
> - **No fresh build reaches prod.** `deploy-live-backend` and `deploy-live-frontend` don't offer `prod`, and their `validate` job refuses it through `workflow_call` too (`check_deploy_environment` in `scripts/workflow-inputs.sh`). For prod, `terraform-live-all` applies infrastructure and skips both deploy steps; a `prod-deploy-skipped` job says so in the run. The scheduler can never start prod (`infra-live-scheduler/terraform/variables.tf`), so no daily run is affected.
> - **The pushed image is the scanned image.** Each build in `deploy-live-backend` is scanned by Trivy (HIGH/CRITICAL with a fix fails, `.trivyignore` as in `check.yml`) before any push. Each pushed image also gets a `<tag>-scanned` ECR tag on the same digest, written by copying the manifest, so it can't point at another image. A re-run that finds the tag already pushed (another build of the commit) pulls and scans that image before marking it.
> - **Promote moves only scanned images.** The export job requires the marker on the live image's digest in the source. The promote job marks the copy in the target, so stg → prod accepts it in turn, and refuses a target tag that already holds a different digest (CI-09).
> - **Tests:** `scripts/ecs-services.test.sh` covers the marker (60 tests with CI-09's), and `workflow-inputs.test.sh` covers the prod refusal. Both push loops were run, as written in the YAML, against fake `aws`, `docker` and `trivy`: new tag, re-run, unmarked tag in ECR, and unmarked tag in the target.
> - **Fix 4:** `backend/Dockerfile` builds both stages `FROM python:3.13.18-slim-trixie@sha256:d0a9e3…`, with no `apt-get upgrade` layer or per-commit cache-bust, so two builds of a commit start from the same base. Debian fixes arrive as Dependabot's weekly tag-and-digest bumps (`.github/dependabot.yml`). A local build of `users` scanned clean: Trivy found 0 HIGH/CRITICAL fixable issues, Debian 13.7 packages included.
>   - **Exception:** the final stage of `backend/Dockerfile` runs `apt-get install --only-upgrade libzstd1=1.5.7+dfsg-1+deb13u1` (CVE-2026-124851), because no `python:3.13-slim-trixie` digest has that fix yet. The version is pinned, so builds stay the same; the step goes with the next base bump that includes it. If Debian supersedes the version first, the build fails at that step and the pin is moved.
> - **By design:** `promote-live-frontend` rebuilds for the target, because `VITE_*` values are baked into the bundle, but only from a commit already deployed to stg.

**Where:**
- `check.yml:562` builds and scans its own image.
- `deploy-live-backend.yml:154-164` runs a plain `docker build`: no buildx, no cache, no provenance/SBOM, no scan, no signing.
- `deploy-live-backend.yml:25` offers `prod`.
- `terraform-live-all.yml:171-179` (backend) and `:185-192` (frontend) call deploy with `environment: inputs.environment`, which can be prod.
- The builds aren't reproducible: `backend/Dockerfile:15-16` runs `apt-get upgrade` with a cache-bust per SHA, and `python:3.13-slim` isn't pinned by digest. Two builds of the same commit differ.

**Fix:**
1. Build **once** on merge to `main` with `docker/build-push-action` (buildx, cache, `provenance: true`, `sbom: true`). Then scan (Trivy, which must fail on HIGH/CRITICAL), **sign** (cosign keyless via OIDC), and push to the dev ECR or a central ECR. Deploy and promote reference the **digest**.
2. Verify the signature (`cosign verify`) before registering a task definition.
3. Remove `prod` (and probably `stg`) from `deploy-live-backend`/`deploy-live-frontend`. Add a guard job in the called workflows so `workflow_call` with prod also fails. Stop `terraform-live-all` from deploying to prod (the infra-only path for prod).
4. Pin the base image by digest, and remove `apt-get upgrade` (rely on rebuilding from the updated base, which Dependabot can bump).
   - ⚠️ The Dockerfile comment names CVEs that only the upgrade fixes. Expect the Trivy gate to fail until the base image catches up, and use a time-boxed `.trivyignore` entry if needed.
5. ⚠️ `provenance`/`sbom` push an OCI index plus attestation manifests:
   - `docker save`-based promotion (CI-09) drops them, so **land CI-09 first**;
   - copy signatures with `cosign copy` or a referrers-aware copy (`crane copy` of the image alone doesn't move `.sig` tags);
   - check interaction with IMMUTABLE tags and the "keep last 30" lifecycle rule (*uncertain*; newer cosign uses OCI 1.1 referrers).
6. Update `promote-live-backend.yml` to support digest references (it currently rejects `@sha256`).

**Acceptance criteria:**
- The prod image digest equals the CI-scanned digest.
- No path deploys a fresh build directly to prod.

---

### CI-04 — Actions pinned by tag; binaries downloaded unverified 🟠

> 🔄 **Current code:** ✅ Done.
> - **Actions:** all 126 third-party `uses:` in `.github/workflows/` (the 8 local `./` calls aside) name a full commit SHA with the exact version as a comment. Each was resolved from its tag through the GitHub API, `@v5`/`@v3`-style majors to the release they point to (for example `actions/cache` → v5.1.0, `codeql-action` → v3.39.1). The acceptance grep below prints nothing.
> - **Downloads:** `check.yml` checks every binary against a pinned SHA-256 before running it (`echo "<sha256>  <file>" | sha256sum --check --strict`, tested with GNU coreutils). The hashes come from GitHub's recorded asset digest for gitleaks, and from each release's checksums file for Dockle and Nuclei, whose releases have no recorded digest.
> - **Download retries:** every release download in `check.yml` (gitleaks, Dockle, Nuclei, the retire.js repository) and in `promote-live-backend.yml` (crane) uses `curl --retry 5 --retry-all-errors --retry-delay 10`, so a GitHub blip doesn't fail the run. `scripts/install-cosign.sh:15` downloads cosign without a retry.
> - **Gradle:** the Android build's wrapper pins `distributionSha256Sum` (`frontend-app/android/gradle/wrapper/gradle-wrapper.properties`, from Gradle's own `.sha256`), so it refuses a different Gradle 9.3.1 download.
> - **Dependabot:** `.github/dependabot.yml` opens grouped weekly PRs for actions, pip (one PR across every backend requirements file, which must move together), npm (web and mobile) and the Dockerfiles, plus monthly Terraform providers. It ignores `buddy-common`, which is built from this repo, so it never looks that name up on PyPI.
>
> **Every image is pinned by digest.** The backend base (CI-03 fix 4); the frontend's `node:22.23.4-alpine3.24` and `nginx:1.31.6-alpine` (the local gateway's version); docker-compose's `mongo`, `valkey`, `moto` and the gateway's `nginx`; CI's `mongo` (`scripts/ci-start-mongo.sh`) and `valkey` service containers; and the OpenTelemetry collector that ECS runs (`otel_collector_image`). Each is `tag@sha256:…`, the digest read from the registry. Dependabot bumps the Dockerfiles and docker-compose (a `docker-compose` ecosystem); the CI copies and the collector have no ecosystem, so `.github/dependabot.yml` says to move them with the compose PR. **Exception:** `backend/Dockerfile` also pins one Debian package, `libzstd1` (see CI-03 fix 4), until a base digest has it.
> Still open: nothing in this item. (The repo setting that requires SHA-pinned actions is optional, not open work.)

**Where:**
- Tag-pinned actions everywhere: `aquasecurity/trivy-action@v0.36.0` ×10, `aws-actions/configure-aws-credentials@v6.1.1` ×14, `hashicorp/setup-terraform@v4.0.1` ×6, `actions/cache@v5` ×7, `actions/upload-artifact@v7/@v7.0.1`, `actions/dependency-review-action@v5`, `github/codeql-action/*@v3`, `actions/setup-java@v5`, `hadolint/hadolint-action@v3.3.0`, `terraform-linters/setup-tflint@v6.2.2`. Some are **major-only** tags (`@v5`, `@v3`).
- Nuclei (`check.yml:778-783`) and Dockle (`:579-583`) are downloaded with `curl` and **no checksum** (gitleaks at `:285-292` does verify).
- The service containers `mongo:7` and `redis:7-alpine` are tag-only.
- There's no `.github/dependabot.yml`.

**Problem:** Tags can be moved; `trivy-action` has had its tags hijacked before. A compromised action runs with the workflow's OIDC role and, because of SEC-06, with every secret in the job.

**Fix:**
- Pin every third-party action to a full commit SHA with a version comment.
- Verify the checksums of downloaded binaries.
- Pin service images by digest.
- Add Dependabot for `github-actions`, `docker`, `pip` and `npm`.
- Optionally enable the repo setting "Require actions to be pinned to a full-length commit SHA".

> `check.yml` sets top-level `permissions: contents: read`, so a top-level `permissions: {}` adds little. Keep permissions minimal per job, especially when splitting jobs (CI-02).

**Acceptance criteria:**
- `grep -nE 'uses: [^.][^@ ]*@' .github/workflows/*.yml | grep -vE '@[0-9a-f]{40}([[:space:]]|$)'` returns nothing. This catches non-`v` tags and branches too.
- Every downloaded binary is checksum-verified.

---

### CI-05 — All regions deployed at once; no canary/bake 🟠

> ⏸ **Deferred (owner's decision):** to do later, not before the next releases.

> 🔄 **Current code:** ⬜ Open. Regions deploy in one `fail-fast: false` matrix (`deploy-live-backend.yml:324`), and there's no ECS `alarms {}` block in `modules/ecs-service/main.tf`.

**Where:** `deploy-live-backend.yml:203-206`, `promote-live-backend.yml:113-116,308-311` and `restart-live-backend.yml:65-70` all use a `matrix.aws_region` with `fail-fast: false`. Restart in `all` mode also restarts backend **and** worker in parallel (`:70`), whereas deploy goes API first and then worker.

**Problem:** A bad release that passes health checks reaches every region simultaneously.

**Fix:**
1. Prod waves: first region → bake 10–15 minutes → check that region's alarms (5xx rate, latency, healthy hosts) → next region. Use `max-parallel: 1` **and `fail-fast: true`** plus an alarm-check step, or explicit wave jobs chained with `needs:`. With today's `fail-fast: false`, a failed region-1 leg doesn't stop region 2.
   - Under DEC-01 = A (prod in ap-south-1 only), apply waves to multi-region **stg**, and rely on ECS deployment alarms (#2) in prod.
2. Wire ECS **deployment alarms** (`aws_ecs_service.alarms { alarm_names, enable, rollback }`) so ECS itself rolls back on CloudWatch alarms.
3. Consider ECS blue/green (CodeDeploy, or ECS native blue/green) for the API, with 10% → 100% traffic shifting.

**Acceptance criteria:** A prod rollout stops after region 1 when its alarms fire.

---

### CI-06 — Polling and register-TD scripts duplicated 🟡

> 🔄 **Current code:** ✅ Done, as a shared script rather than composite actions. `scripts/ecs-services.sh` (`register_with_image:278`, `wait_stable:343`, `deploy_image:420`) is the one implementation; deploy, promote and restart use it, and CI tests it (`check.yml:394`). The CI-11 fix is in the same script.

**Where:** the ~25-line 15-minute wait loop (`for i in $(seq 1 60) … sleep 15`):

| File | Line | Step |
|------|------|------|
| `.github/workflows/deploy-live-backend.yml` | 313 | Deploy new task definition to ECS (API) |
| `.github/workflows/deploy-live-backend.yml` | 400 | Deploy Worker task definition to ECS |
| `.github/workflows/promote-live-backend.yml` | 492 | Deploy to target ECS service (API) |
| `.github/workflows/promote-live-backend.yml` | 575 | Deploy worker to target ECS service |
| `.github/workflows/restart-live-backend.yml` | 154 | Restart wait (matrix over service) |

The duplicated "register task definition" jq block: `deploy-live-backend.yml:275,369`, `promote-live-backend.yml:454,544`.

**Fix:** composite actions `.github/actions/ecs-register-td` (inputs: family, container, image) and `.github/actions/ecs-wait-stable` (inputs: cluster, service, expected task-definition ARN or deployment ID, timeout). Port the CI-11 fix into it.

> Autoscaling changing `desiredCount` mid-deploy only delays success (the loop re-reads it each poll), so it isn't a bug. The real bug is CI-11.

**Acceptance criteria:** One implementation is used in all five places, and the CI-11 tests pass.

---

### CI-07 — Frontend deploy deletes live chunks; no rollback 🟠

> 🔄 **Current code:** ✅ Done: fixes 1–4 (fix 2 as kept releases), and pruning.
> - **One script:** deploy and promote both publish through `scripts/frontend-publish.sh`. Promote checks out the script from its own commit, since the commit being promoted can predate it.
> - **Fix 1:** `assets/` (Vite's hashed chunks) is synced **without** `--delete`, before `index.html` and the other unhashed files (which keep `--delete`). The live `index.html` and tabs opened before a deploy keep finding their chunks.
> - **Fix 3:** only the unhashed files (and `/`) are invalidated, not `/*`. App routes are cached as `/index.html`, because `spa_rewrite` runs on viewer request.
> - **Pruning:** after a successful deploy, a last step deletes chunks the new build doesn't contain *and* that are over 30 days old. That counts age from upload but never touches the current build, so the age-based-expiry problem in fix 2 doesn't arise.
> - **Tests:** `scripts/frontend-publish.test.sh` (fake aws; in `check.sh` and `check.yml`) covers the sync order and flags, the invalidation paths, and pruning (only old unused chunks, an empty bucket, and batches of 1,000).
>
> ✅ **Fix 2 (as releases) and fix 4:**
> - **Releases.** Every deploy and promote also keeps its build's unhashed files, with the list of the chunks it uses, under `releases/<sha>/` (about 450 KB). It keeps the last 10 (`prune_releases`).
> - **Pruning.** The prune keeps every chunk a kept release uses, so a rollback never finds its chunks gone. The root sync doesn't delete `releases/`.
> - **Rollback.** `rollback-live-frontend.yml` takes an environment (prod included) and a commit SHA, or none, meaning the newest saved release that isn't live. It checks every chunk the release needs is still there, copies the release back over the root (`restore_release`, `publish_unhashed`), invalidates those files and records the SHA as deployed. It shares the deploy's concurrency group, and has a `validate` job for the free-text SHA. It rolls back to that environment's own earlier build, never a fresh one (CI-03).
> - **Tests.** `scripts/frontend-release.test.sh` (21, against a stateful fake S3; in `check.sh` and `check.yml`) covers: a release per build, a publish keeping the releases, the prune keeping a release's chunks, a restore bringing the old `index.html` back without publishing the chunk list, an unknown release and one with a missing chunk refused, the default target, and keeping only the newest releases.
> - **Docs.** `docs/infra-operations.md` ("Rolling the frontend back") has the runbook.
>
> Still open:
> - promote still rebuilds from source, so prod isn't byte-identical to stg (fix 5, runtime config);
> - the deploy roles need `s3:ListBucket`/`s3:DeleteObject` on the bucket, which they already use for `sync --delete`; check them on the first deploy, and check a rollback once there.
> - The acceptance criterion (zero failed chunk loads during a deploy) needs a deployed environment.

**Where:** `deploy-live-frontend.yml:142` (`aws s3 sync frontend/dist/assets/ … --delete`), `:148` (`index.html` and the rest, `--exclude "assets/*"`), `:159` (invalidation `/*`). The same at `promote-live-frontend.yml:261,267`.

**Problems:**
- The `assets/` sync with `--delete` runs **before** the new `index.html` is uploaded. During that gap the **live** `index.html` references deleted chunks, so this breaks **new page loads**, not only open sessions.
- Users with an older page open get `ChunkLoadError`s.
- Missing chunks come back as **200 HTML** (EDGE-03), so the browser shows a MIME error rather than a recoverable 404.
- The `/*` invalidation also purges immutable assets.
- There's no rollback workflow, and `promote-live-frontend` rebuilds from source (`:28-31,235-256`), so prod isn't byte-identical to stg.

**Fix:**
1. Drop `--delete` on `assets/`. Hashed files are immutable, so keep them.
2. Upload each build to `releases/<sha>/` as well, and expire only **non-current** releases (a cleanup job keeping the last N). Don't use plain age-based expiry: S3 expiry counts from the upload date, so a 30-day rule would delete the live build after 30 days without deploys.
3. Invalidate only `/index.html` (and other non-hashed files).
4. Add a `rollback-live-frontend.yml` workflow that takes a SHA (SSM parameter history keeps up to 100 versions of `deployed_git_sha`) and restores `releases/<sha>/index.html`.
5. Longer term: runtime config (`/config.json`) so one build can be promoted unchanged.
6. Fix EDGE-03 so missing assets return a real 404.

**Acceptance criteria:**
- A deploy causes zero failed chunk loads for open sessions and new loads.
- Rollback takes under 5 minutes without a rebuild.

---

### CI-08 — CodeQL non-gating; no SARIF upload; required checks unverified 🟢

> 🔄 **Current code:** ✅ Done.
> - **SARIF uploaded.** The security scan writes SARIF from semgrep (`--sarif-output`), checkov (`-o sarif`) and a whole-repo `trivy config`, as the `sarif-reports` artifact. A separate `code-scanning` job, the only one besides CodeQL with `security-events: write`, uploads each under its own category. It skips fork and Dependabot PRs, whose token is read-only.
> - **checkov scans every root.** Given several `-d`, checkov 3.2.529 scans the first directory once per flag, so CI and `check.sh` scan from the repo root once. The edge and scheduler findings that shows are skipped with reasons in the code: Lambda@Edge can't use a VPC, DLQ or X-Ray; the scheduler's Lambda environment and schedule input hold no secrets.
> - **Rulesets: not added, by the owner's choice.** With one maintainer, `main` keeps its existing `MergeToMainBranch` ruleset (no deletion or force-push, PRs only), and the `Check` results and CodeQL alerts are read before merging rather than enforced. `docs/ci-cd.md` (`code-scanning`) describes the ruleset to add if more people join.
> - **Upload tuning:** the `code-scanning` job drops SARIF results marked `suppressions` (an in-code `#checkov:skip=` with its reason) before upload (`check.yml`, "Drop the suppressed results", a `jq` filter), so an alert is only a finding nobody has justified. "Download SARIF reports" is `continue-on-error`, so a scan job that stopped before any scanner ran leaves only its own failure to read. "Trivy config (SARIF report)" runs only if the gating `trivy config` steps ran.
> - **CodeQL alerts:** auth's admin account-id path parameter must be a UUIDv4 (`UUID_PATTERN`, `backend/auth/app/admin.py:127-128`); anything else is a 422 before the handler runs.

> Every `continue-on-error` step is listed in its aggregator. `check.yml:641-672` covers all 23 security-scan steps (gitleaks, hadolint ×2, bandit, semgrep, pip-audit, checkov, npm audit, yarn audit, retire ×2, trivy vuln ×3, license ×3, config ×4, image, dockle), and `:795-806` covers openapi_drift, spectral and nuclei. The `outcome == failure` logic is correct.

**Gaps:**
- CodeQL `analyze` uploads results but never fails the build.
- No SARIF upload for trivy, checkov or semgrep, so there's no triage history in GitHub code scanning.
- Whether `Check` is a **required status check** on `main` can't be verified from the repo.

**Fix:**
- Upload SARIF from trivy, checkov and semgrep (`github/codeql-action/upload-sarif`).
- Add a code-scanning merge-protection rule (CodeQL severity ≥ high blocks merges).
- Make `Check` a required status check and document it in `docs/ci-cd.md`.

---

### CI-09 — Promotion moves images via `docker save` artifacts 🟡

> 🔄 **Current code:** ✅ Done.
> - **No tarballs.** The export job uploads only `images.json` (each live image's tag and digest, read with jq, never sourced). There are no `docker save`/`load` steps or image artifact.
> - **Registry to registry, by digest.** The promote job installs `crane` v0.22.1, checked against its release SHA-256, signs in to the source and target registries with one ECR token on stdin (`ecr_login`), and copies `<source repo>@<digest>` to `<target repo>:<tag>` (`copy_image` in `scripts/ecs-services.sh`).
> - **Digest verified.** `copy_image` fails when the target tag already holds another digest, or when the copy's digest isn't the source's. An existing tag on the same digest is a no-op, so a re-run is safe. The scan marker is then added in the target as before (CI-03).
> - **Across accounts:** `ecr_pull_account_ids` (`infra-live-backend`, default empty) adds a pull-only repository policy to every service repository for the listed accounts. The target role's own IAM policy, outside this repo, must allow the same pull actions (`docs/infra-operations.md`).
> - **Tests:** `scripts/ecs-services.test.sh` (60 tests) runs the helpers against a fake ECR and a fake `crane`: copy, re-run, tag clash, a copy that changes the digest, a source by tag. The stack test checks the policy is pull-only and absent by default.
> - **Signatures:** promote copies each image's signature and SBOM attestation (`copy_signatures` in `scripts/ecs-services.sh`, called from `promote-live-backend.yml:361`); every rollout then checks the signature (`verify_signature`, `scripts/ecs-services.sh:202`).

**Where:** `promote-live-backend.yml:251-294` (`docker save | gzip` at `:278`, artifact retention 1 day at `:292`), and `:392` (`source promote/images.env`).

**Problems:**
- Slow for large images.
- The tarball is downloadable by anyone with repo read access while it exists.
- The digest isn't verified.
- `source promote/images.env` **executes** a file produced by the source-environment job inside the target (prod) job's shell. ECS image-name validation blocks abuse today, but this is fragile.

**Fix:**
- Registry-to-registry `crane copy` / `skopeo copy` (preserves the digest), or ECR cross-account/cross-region replication. Also copy signatures and attestations (`cosign copy`) once CI-03 signs images.
- Verify the digest and cosign signature after the copy.
- Pass values via job `outputs`, not a sourced file.

**Acceptance criteria:** No image tarball artifacts; the target digest equals the source digest.

---

### CI-10 — `promote-live-frontend` trusts the SSM SHA 🟠

> 🔄 **Current code:** 🟡 Partial. `promote-live-frontend.yml` refuses an SSM value that isn't a 40-character lowercase commit SHA (in `source_ref`, and again before use), checks out full history and requires `git merge-base --is-ancestor <sha> origin/<default branch>`, and passes the SHA to `run:` through `env:` only (the `Record deployed git SHA` step too). A SHA recorded by a branch deploy therefore can't be promoted. Still open: restricting `ssm:PutParameter` on `*/edge/deployed_git_sha` to the deploy roles, which lives in IAM outside this repo.

**Where:** `promote-live-frontend.yml:126-136` (reads `/<app>/<source_env>/edge/deployed_git_sha`), `:238` (`checkout ref: ${{ needs.source_ref.outputs.git_sha }}`, unvalidated), `:300` and `:303` (interpolated into `run:`).

**Problem:** Anyone who can write the **dev/stg** SSM parameter can point it at **any commit** (anyone with repo write access can push one). `npm ci`/`npm run build` then runs that commit's code with **prod credentials** and deploys it to prod. Shell injection via `:300`/`:303` is also possible if the value is a valid ref name that survives `actions/checkout` at `:238`.

**Fix:**
- Pass the value via `env:`.
- Validate it against `^[0-9a-f]{40}$`.
- Verify `git merge-base --is-ancestor "$SHA" origin/main` after fetching.
- Restrict `ssm:PutParameter` on `*/edge/deployed_git_sha` to the deploy roles.

**Acceptance criteria:** Setting the SSM value to `$(id)` or a non-main SHA makes the promote fail at validation.

---

### CI-11 — A rolled-back deploy can be reported as success 🟠

> 🔄 **Current code:** 🟡 Code done; the acceptance check below needs a deployed environment. `roll_out` (`scripts/ecs-services.sh`) takes the ID of the PRIMARY deployment that `update-service` starts, and `wait_stable CLUSTER SERVICE DEPLOYMENT_ID` follows that deployment. It fails when it's `FAILED` (even behind the rollback) or no longer listed, and succeeds only when it's the one deployment left, PRIMARY and `COMPLETED`, with every task running. Restart (`restart-live-backend.yml`) uses `roll_out` without a task definition, so it waits on its `--force-new-deployment` the same way. `ecs-services.test.sh` covers the rollback in progress and the finished rollback (the old revision with every task running).

**Where:** all 5 wait loops (CI-06 table), e.g. `deploy-live-backend.yml:321` (`ROLLOUT=… .deployments[0].rolloutState`) and `:328` (success when `DEPLOYMENTS -eq 1 && RUNNING == DESIRED`).

**Problem:** When the circuit breaker rolls back, ECS creates a new PRIMARY deployment of the **old** revision, and the failed one moves behind it in the list. `deployments[0]` is then the rollback, so the `FAILED` check rarely fires. Once only one deployment remains, the loop prints "Deployment complete" and **exits 0 while the old version is running**. This compounds CI-05 and could also let promote pick up a bad image.

**Fix:**
- Track the deployment created by `update-service` (its `id`, or `select(.taskDefinition == $NEW_TD_ARN)`). Fail if that deployment's `rolloutState == "FAILED"`.
- Succeed only when that deployment is PRIMARY with `rolloutState == "COMPLETED"` **and** `services[0].taskDefinition == $NEW_TD_ARN`.
- For restart, track the deployment ID returned by `update-service --force-new-deployment`.

**Acceptance criteria:** Deploying an image whose health check fails makes the workflow **fail** (verify in dev with a deliberately broken image).

---

### CI-12 — Concurrency groups per service allow overlapping deploys 🟡

> 🔄 **Current code:** ✅ Done. Deploy, promote and restart lock per environment. When a rollout fails part-way, `deploy_image` (`scripts/ecs-services.sh`) adds a `Mixed images` warning annotation and a run-summary table: each service, whether it's on the new image or the previous one (rolled back by ECS), and the `service=` re-run that ends it. Nothing is rolled back automatically, since that could undo a good release; every change already has to work across versions (`docs/infra-operations.md`). `ecs-services.test.sh` covers both the mixed and the all-failed cases (63 tests).

**Where:** `deploy-live-backend.yml:67`, `promote-live-backend.yml:62` and `restart-live-backend.yml:52` all use `group: deploy-live-backend-superpower-<env>-<service>`.

**Problem:** `all`, `backend` and `worker` land in **different** groups, so a deploy of `all` and a restart of `backend` can hit the same ECS service at the same time. This contradicts the comment at `deploy-live-backend.yml:63-65`. Separately, if the API succeeds and the worker fails in `all` mode, API and worker are left on different images and nothing reconciles them.

**Fix:**
- Key the group on environment only (`deploy-live-backend-<env>`).
- Or split into per-service jobs with per-service groups, where `all` acquires both.
- On a worker failure in `all` mode, either roll the API back or clearly flag the mismatch.

**Acceptance criteria:** A concurrent `all` deploy and `backend` restart are serialised.

> deploy, promote and restart lock on `deploy-live-backend-superpower-<env>` only (promote on the target environment). That matters because `service` is free text: `all` and different lists of services would otherwise take separate locks over the same services. Deploy and promote roll all selected services out **in parallel**. A failed service doesn't stop the rest: the ECS circuit breaker rolls it back, the others finish, and the step fails naming the services left on their previous image and the `service=` value to re-run them with. Nothing re-runs or rolls back automatically, so the environment stays on mixed images until someone re-runs. Every change must therefore work across versions while a deploy is in flight.

---

### CI-13 — `npm ci` runs with prod AWS credentials loaded 🟡

> 🔄 **Current code:** 🟡 Partial. `deploy-live-frontend` and `promote-live-frontend` run `npm ci --ignore-scripts` and the build before "Configure AWS Credentials", which comes right before the SSM, S3 and CloudFront steps (a missing edge apply fails after the build). `--ignore-scripts` is safe: the only install scripts in the lock file are husky's hook setup and macOS-only `fsevents`. **Open:** the job still has `id-token: write`, so package code in a build step could request its own OIDC token for the deploy role. Closing that needs the two-job split (build without `id-token`, then deploy). Because `VITE_GOOGLE_CLIENT_ID`, `SUBDOMAIN` and `DOMAIN_NAME` are environment variables, that build job would need `environment:` too, which adds a second approval wherever the environment requires reviewers. Moving those three values to a repository variable would avoid that.

> ⏸ **Deferred (owner's decision):** the two-job split. No environment has required reviewers, so either form of the split would add no approval yet.

**Where:** `deploy-live-frontend.yml:64-70` (configure credentials) runs before `:130` (`npm ci`). Similarly, `promote-live-frontend.yml:169` runs before `:249`.

**Problem:** Any dependency's install script (supply-chain attack) can use the prod deploy role.

**Fix:**
- Build first, in a job or step without AWS credentials (`npm ci --ignore-scripts` where possible), then configure credentials only for the S3 sync and invalidation steps. Note: the build needs the environment secret `VITE_GOOGLE_CLIENT_ID`. A separate build job therefore also needs `environment:`, which adds an approval; ordering steps within one job avoids that.
- Or use two jobs: build (no `id-token`), then deploy (downloads `dist/` as an artifact).

**Acceptance criteria:** No step that runs third-party package code has AWS credentials available.

---

### CI-14 — Promote reads PRIMARY even while it's still rolling out 🟡

> 🔄 **Current code:** ✅ Done. `live_image` (`scripts/ecs-services.sh`) promotes only a service with exactly one deployment that is `PRIMARY` and `COMPLETED`, so a run mid-rollout or mid-rollback fails, naming the deployment states. Each export also uploads its `images.json`, and a `same_release` job (no environment) compares them before anything is pushed: every source region must list the same services at the same tags, or promote stops and prints each region's tags. Tags are compared rather than digests, because deploy-live-backend pushes one build under one tag to every region. Tests: 10 cases in `scripts/ecs-services.test.sh`, plus a dry run of the comparison step.

**Where:** `promote-live-backend.yml:200-203` (``deployments[?status==`PRIMARY`]``). The comment at `:179-182` claims this is the stable image.

**Problem:**
- PRIMARY means "newest", not "stable", so promote can pick an image that is mid-rollout or about to be rolled back.
- Regions are exported independently, so different prod regions can receive **different** images.

**Fix:**
- Require `rolloutState == "COMPLETED"` and a single deployment in the source.
- Resolve one tag/digest **across all selected regions** and fail if they differ.
- Better: promote by digest recorded at deploy time (CI-03).

**Acceptance criteria:** Promoting while the source is mid-rollout fails; promoting with mismatched regions fails.

---

### CI-15 — Terraform CI checks thinner than documented 🟡

> 🔄 **Current code:** ✅ Done. `check.yml`'s Terraform Lint job and `check.sh` run `terraform init -backend=false` and `terraform validate` on all four stacks and five modules, with a shared provider cache in CI and a 20-minute job timeout. A repo-root `.tflint.hcl` enables the AWS ruleset (`tflint-ruleset-aws` 0.49.0, pinned) next to the recommended Terraform preset. Every tflint run passes it with `--config`, after `tflint --init`. All nine directories pass both. On a scratch config, validate refused a misspelled argument ("Unsupported argument") and tflint refused an invalid ElastiCache node type. `docs/ci-cd.md` and `docs/code-quality.md` list the checks. Not done: `deep_check` (needs AWS credentials, which Check doesn't have), and the PR plan, which stays with the deferred CI-02.

**Where:** `check.yml` (terraform-lint job): no `terraform validate`; `tflint` runs with no `.tflint.hcl` and no AWS ruleset. `docs/ci-cd.md` overstates the coverage.

**Fix:**
- Per stack, run `terraform init -backend=false && terraform validate`.
- Add `.tflint.hcl` with `plugin "aws"` (pinned version) and `deep_check` where credentials allow.
- Add the PR plan (CI-02 #3).

**Acceptance criteria:** A typo'd resource attribute fails `Check` on the PR.

---

### CI-16 — No job timeouts; queued runs silently cancelled 🟢

> 🔄 **Current code:** ✅ Done. Every job in all 14 workflows sets `timeout-minutes` (the 8 `terraform-live-all` jobs that only call a reusable workflow can't, and get the called jobs' limits instead). The limits are well above a normal run: Terraform backend 60, edge 90, frontend and scheduler 30; deploys, promotes and restarts 30–45, so a 15-minute rollout wait still fits; Android 60 and iOS 90; validate jobs 5. `docs/infra-operations.md` ("If a Terraform job timed out or was cancelled") covers recovery (re-plan, `force-unlock`, import on "already exists") and the one-pending-run-per-group behaviour. A fail-fast check for an already queued run wasn't added.

**Where:** no job in the 12 workflows other than `check.yml` sets `timeout-minutes` (the default is 6 hours). All 10 `check.yml` jobs already set it. All backend/Terraform groups use `cancel-in-progress: false`.

**Problems:**
- A hung apply holds the concurrency lock for 6 hours.
- GitHub keeps only **one pending** run per concurrency group, so a third dispatch silently cancels the queued one. That includes scheduled runs.
- Cancelling a run leaves the ECS rollout going, with no cleanup.

**Fix:**
- Set `timeout-minutes` per job (e.g. Terraform 60, deploy 30, build 30).
- Document the pending-run behaviour.
- Consider failing fast if a run is already queued for the same group.

**Acceptance criteria:** Every job in every workflow sets `timeout-minutes`.

---

### CI-17 — Misc CI hygiene 🟢

> 🔄 **Current code:** ✅ Done. (a) The retire.js cache key includes the ISO week. (b) CodeQL is `codeql-action` v4.39.1 with `build-mode: none` (no autobuild), and `check.yml` runs weekly (Monday 03:23 UTC) as well. (c) A skipped edge or frontend plan is a `Partial plan` warning and a line in the run summary, not a notice; it doesn't fail, since a first plan on a fresh environment has nothing to read. (d) was done earlier. (e) dependency-review comments on the PR when it fails (`comment-summary-in-pr: on-failure`). (f) is moot. (g) isn't needed: one admin, no approvers.

| # | Where | Issue | Fix |
|---|-------|-------|-----|
| a | `check.yml:438-439` | retire.js DB cache key depends only on lockfiles, so the DB can be months old (`check.sh:71-77` refreshes weekly) | Add a week/date component to the cache key |
| b | `check.yml` (CodeQL job) | No `schedule:` trigger; `codeql-action@v3` (v4 is current); `autobuild` is unnecessary for Python/JS | Add a weekly schedule, upgrade, drop autobuild |
| c | `terraform-live-edge.yml:222-224`, `terraform-live-frontend.yml:125-127` | On a fresh environment the plan is **skipped** with a notice, so a full-stack `plan` "passes" without planning those stacks | Fail, or clearly mark the run as partial |
| d | `check.yml:679-687` | DAST service containers have no health checks (unlike `backend-test`), so the job is flaky | Add `options: --health-cmd …` |
| e | `check.yml:847` | dependency-review has `pull-requests: write` but `comment-summary-in-pr` isn't set | Drop the permission, or enable the comment |
| f | `deploy-live-backend.yml:388` | Worker service name from SSM isn't checked as non-empty before `update-service` | Validate it, as the API name is |
| g | matrix jobs with `environment:` | Two prod approvals per deploy run: the build job, then all regional matrix legs together (legs waiting on the same environment are approved in one review) | Single approval gate job, then deploy jobs without re-approval (or a deployment-protection rule) |

---

## Documentation

### DOC-01 — Documentation drift 🟢

> 🔄 **Current code:** ✅ Done. Fixed: dependency-review's comment (`docs/ci-cd.md`, true since CI-17 e), restart and env changes (`docs/ci-cd.md`), and the deployed CSP coming from CloudFront, not nginx (`docs/static-assets.md`). Checked and already right: the frontend promotion paths and APK environments, the pip-audit ignore list, the coverage gate, tflint, the edge's location *hint* (`docs/jwt-keys.md`), zero-downtime key rotation (true since APP-02) and the CKV_AWS_116 reason. The `AdministratorAccess` wording stays with SEC-04 (deferred).

| Doc | Statement | Reality |
|-----|-----------|---------|
| `docs/ci-cd.md:168-169`, `frontend-app/README.md:929`; `docs/environments.md:146` | Wildcard OIDC `sub` (`ci-cd.md`, README); AdministratorAccess (`ci-cd.md:169`, `environments.md:146`) | Insecure; see SEC-04 |
| `docs/ci-cd.md:21` | Restart "picks up … env changes" | Only Secrets Manager values; Terraform env changes need a deploy (TF-02) |
| `docs/ci-cd.md:18-20` | Frontend promotion paths; APK environments | `:18` omits the frontend paths actually allowed (dev↔sbx, dev→stg, sbx→stg, stg→prod); `:19-20` omit sbx for APK builds. (`:17` already lists the backend paths correctly) |
| `docs/ci-cd.md:105`, `docs/code-quality.md:117` | pip-audit ignores PYSEC-2026-175/177/178/179 | CI and `check.sh:197` ignore only PYSEC-2025-183 |
| `docs/code-quality.md:114` | Coverage "not yet gated" | Gated at 99% (`check.sh:169`, `check.yml:116`) |
| `docs/ci-cd.md:136` | dependency-review v4 "posts a comment" | v5, posts nothing |
| `docs/ci-cd.md` | tflint coverage | No config/ruleset (CI-15) |
| `docs/jwt-keys.md` | "zero-downtime rotation" | Logs users out (APP-02) |
| `docs/jwt-keys.md:3` | Refresh/logout/register hints are "unverified" | Signature-verified; only expiry is ignored (`tpl:223`) |
| `docs/infra-operations.md:128` | Worker isn't autoscaled | It is (`autoscaling.tf:159`) |
| `GLOBAL_ROUTING_MONGO*.md`, `docs/infra-architecture-multi-region.md` | Per-location data residency | All data is in ap-south-1 until DB-01 Stage 2 (PRIV-03) |
| `docs/static-assets.md:264` | Production CSP from `frontend/nginx.conf` | Prod is S3 + CloudFront; CSP comes from `response_headers.tf`. `frontend/Dockerfile` is only used by `docker-compose.yml` and CI lint |
| `infra-live-backend/terraform/elasticache.tf:4-12` | Prod t4g.medium, 2 nodes | Tfvars: r6g.4xlarge, 3 nodes  ✅ **Fixed:** prod tfvars use `cache.t4g.medium` × 2, matching the comment (TF-04). |
| `docs/aws-cost-estimate.md` | t4g Redis nodes; stg CloudTrail off; GuardDuty runtime coverage | Tfvars use `cache.t3.*` in dev/sbx/stg (t4g is cheaper); `stg.tfvars:63` enables CloudTrail; Fargate runtime coverage isn't active (SEC-08)  ✅ **Fixed:** the estimate was rewritten from the current tfvars: `cache.t3.*` prices, stg CloudTrail on, GuardDuty Runtime Monitoring at $0 with the SEC-08 gap noted, auth/admin tasks, prod fixed at its tfvars, WAF request and logging fees, Container Insights, public IPv4 and log storage. |
| `infra-live-scheduler/terraform/lambda.tf:67` | CKV_AWS_116 skip reason | Inaccurate (SCH-01) |
| The child soft-delete docstring, `docs/api.md` | Soft-deleted children "purged by a scheduled hard-delete job" | No such job exists (PRIV-02) |
| The worker's `cleanup_expired_jobs` docstring | `cleanup_expired_jobs` is "atomic, no race" | Races with late workers; no fencing (JOB-01) |
| The admin unlock comment | Unlock must clear `tokens_revoked_at` | Wrong; it revives pre-lock sessions (AUTH-03) |
| The rate limiter's client-IP comment | "Standard proxies prepend the client IP" | CloudFront and ALB **append** (APP-01) |
| `docs/jwt-keys.md:13` | `JWT_PUBLIC_KEYS` is edge-only | The backend has no multi-key support at all (APP-02) |
| `infra-live-backend/terraform/ecs.tf` (worker CKV_AWS_336 skip) | Needs a writable root for bytecode/pip | `PYTHONDONTWRITEBYTECODE=1` is set and pip is removed; re-evaluate the read-only root (L12) |

---

## Low-severity items

The "Where" column is from the review; the status column gives the current locations.

| # | Where | Item | Fix | Status |
|---|-------|------|-----|------|
| L1 | all `provider.tf` | `~> 6.28`, no committed lock file | Commit `.terraform.lock.hcl`; `init -lockfile=readonly` (TF-01) | ✅ Lock files committed; workflows use `-lockfile=readonly` |
| L2 | `default_tags` | Only Project/Environment/ManagedBy | Add `Owner`, `CostCenter`, `Repo`, `DataClassification` | ✅ Done: `Repo` (from the workflows' `github.repository`) and `DataClassification` per stack (backend confidential, edge and scheduler internal, frontend public). `Owner`/`CostCenter` left out: one owner, no cost centres |
| L3 | `infra-live-edge/terraform/response_headers.tf:175` | CORS allow-methods omits PUT. The backend has no PUT routes, and CloudFront `allowed_methods` can't drop PUT (it accepts only {GET,HEAD}, {GET,HEAD,OPTIONS} or all 7) | Leave as-is with a comment, or add PUT to CORS for symmetry | ✅ Done: PUT added to the API's CORS methods (`response_headers.tf:176`), since onboarding's answers and grow's growth areas are PUT routes. It mattered little (the web app calls `/api/*` on its own origin, so no preflight), but the list now matches the routes |
| L4 | `response_headers.tf:88-89` | CSP `img-src https:` and `style-src 'unsafe-inline'` | `img-src 'self' data: blob:`, with APP-08. `blob:` is needed for upload previews (`frontend/src/hooks/useNinetyDayPlan.ts:334`, `URL.createObjectURL`); add the uploads CDN host only if it differs from the SPA host. Keep `style-src 'unsafe-inline'`: the CSP is a static CloudFront policy over S3, so nonces aren't possible, and framer-motion needs inline styles | ✅ Done with APP-08: `img-src 'self' data: blob:` plus the uploads buckets (`response_headers.tf:95`); `style-src 'unsafe-inline'` kept, as the fix says |
| L5 | `response_headers.tf:79,214,252` | HSTS `preload` on a subdomain does nothing | Remove it, or preload the apex deliberately | ✅ Done: `preload = false` on all three policies; checkov's CKV_AWS_259 skipped with the reason |
| L6 | `infra-live-backend/terraform/variables.tf:194` | `jwt_key_id` description says "CloudFront Function" | Say "Lambda@Edge" | ✅ Done (`variables.tf:256`) |
| L7 | `jwt-validator-lambda.js.tpl:151,155,322` | 503 body leaks the location/region name | Generic message; log details | ✅ Done: the 503 body is a generic `Service Unavailable`; the location or region goes to the function's log (test checks the body) |
| L8 | `elasticache.tf:68` | `engine_version = "7.1"` hard-coded | Variable (Appendix A) | ✅ Variable (`modules/redis/variables.tf:90`) |
| L9 | `ecs.tf:123,259` | ADOT image `v0.40.0` hard-coded twice | Variable/local; keep current. The image lives in one place (`modules/ecs-service`), and the sidecar is **off everywhere** because the app isn't instrumented. | ✅ Variable (`otel_collector_image`, `variables.tf:185-189`) |
| L10 | `vpc.tf:10` | VPC flow logs disabled (CKV2_AWS_11) | Enable in prod (S3, Parquet) | ⬜ Open (`modules/network/main.tf:57`) |
| L11 | `autoscaling.tf` | SNS topic unencrypted (CKV_AWS_26) | **Customer-managed** KMS key whose policy allows `cloudwatch.amazonaws.com`. The AWS-managed `alias/aws/sns` key **can't** be used with CloudWatch alarms | ⬜ Open: three alert topics are unencrypted, each with a `CKV_AWS_26` skip: backend `cloudwatch.tf:8-9`, edge `infra-live-edge/terraform/alarms.tf:20-21` and scheduler `infra-live-scheduler/terraform/alarms.tf:13-14`; the events topics are KMS-encrypted |
| L12 | `ecs.tf` (API + worker) | No `readonlyRootFilesystem`, no `stopTimeout`. The container is already non-root (`Dockerfile:42-45`) | Read-only root plus a task-level ephemeral `volume` (no host path) mounted at `/tmp`; Fargate doesn't support `linuxParameters.tmpfs`. `stopTimeout` ≤ 120 (the Fargate maximum); worker see APP-06 | ⬜ Open (`stopTimeout` is done for workers, `min(llm_timeout_seconds + 30, 120)` at `services.tf:418`, set at `ecs.tf:92`; only the read-only root filesystem remains), on hold until stg can be tested: a read-only root needs a writable `/tmp` the non-root user can write on Fargate (the worker heartbeat), and the usual root init container would keep the never-pushed `:latest` image, since deploys update only the main container |
| L13 | — | `.DS_Store` files: gitignored and untracked, not committed | No action | — No action |
| L14 | `terraform-live-backend.yml:139-141,279-283`; `docs/ci-cd.md:214-218` | Non-secret config stored as **secrets**: model names, `APP_NAME`, `DOMAIN_NAME`, `SUBDOMAIN`, `HOSTED_ZONE_ID`, ACM ARNs, bucket names, `STATE_BUCKET`, `JWT_PUBLIC_KEYS`. They show as `***` in logs (hard to review) but appear unmasked in the `tfplan.txt` artifact (the ACM ARNs reveal the account ID) | Move to environment **variables** (`vars.*`) | ✅ Moved to `vars.*` (`terraform-live-backend.yml:114`) |
| L15 | `jwt-validator-lambda.js.tpl:56,60,96` | `${kid}`, `${jwt_key_id}`, `${region}` interpolated into single-quoted JS without `jsonencode` | Use `jsonencode` (as `:87` already does) | ✅ Done: the region keys are `jsonencode`d too; no plain `${…}` is left in the template |
| L16 | The S3 client helper; `/downloads/apk` | A cached S3 client must not ignore a later `region` argument, and the APK route must not build a client per request | Cache per region, and reuse the cached client for the APK link | ⚪ Moot: `backend/common/uploads.py:107` builds a client per config and region |
| L17 | `modules/network/endpoints.tf` | No `monitoring` interface endpoint, so `PutMetricData` goes via NAT | Add it in stg/prod | ⬜ Open (`modules/network/endpoints.tf:25-31`) |
| L18 | `services.tf` (`secret_keys`) | A runtime must not receive `JWT_PRIVATE_KEY` unless it signs user tokens | Inject it into auth only, and make the shared settings accept its absence | ✅ Only auth gets `JWT_PRIVATE_KEY` (`services.tf:148`) |
| L19 | `ecr.tf` | Basic scan-on-push only; no continuous rescanning | `aws_ecr_registry_scanning_configuration { scan_type = "ENHANCED" }` with a repository filter, in the prod account. It's registry-level (per account and region, not in `ecr.tf`) and replaces basic scan-on-push | ⬜ Open |
| L20 | `vpc.tf:1` | `aws_availability_zones` doesn't filter `opt-in-status`; opting into a Local Zone would reorder the AZs and shift all subnets | Filter `opt-in-not-required`, or pin AZ IDs | ✅ Done: `opt-in-status = opt-in-not-required` filter (`modules/network/main.tf`) |
| L21 | `tfvars/{dev,sbx,stg}.tfvars` | `cache.t3.*` Redis nodes | Switch to `cache.t4g.*` (cheaper, Graviton)  ✅ **Done:** all environments use Valkey `cache.t4g.*` (TF-04) | ✅ Done |

---

## Suggested implementation order

> 🔄 The table is the original plan. Almost all of it is done; what's left, by phase:
> - **0:** provisioning the Atlas M10 clusters with backups, PITR and termination protection, and a timed restore (DB-01; owner steps, `docs/infra-operations.md` "Atlas clusters"). DEC-01 and DEC-02 are decided and done in code.
> - **1:** SEC-04, CI-01 and MOB-01 (deferred); the stg checks for EDGE-02, EDGE-03, APP-01 and CI-11; CI-10's IAM restriction (outside the repo).
> - **2:** CI-02 and CI-13's two-job split (deferred). CI-03, CI-09 and the rest are done.
> - **3:** SEC-08, SEC-09 and WAF-01 #2–4 (deferred); PRIV-03's owner steps (agreements, privacy policy, transfer basis).
> - **4:** CI-05 (deferred); the stg checks for DB-03, DB-05 and SCH-01; OBS-01's CloudFront logs and canary.
> - **5:** TF-02 (deferred); the TF-03 and TF-04 load tests. TF-04's `maxmemory-policy = noeviction` is done.
> - **6:** L10, L11, L17 and L19; L12 on hold for stg.
> - **7:** the Global Cluster and what waits for it.

| Phase | Findings | Why |
|-------|----------|-----|
| **0 — Database (blocker)** | DB-01 **Stage 1** (M10/M20 in ap-south-1; auto-scaling to M30; continuous PITR; cross-region snapshot copy; termination protection; per-service DB users; Atlas CIDR set before cluster creation; runbook Step 0); DEC-01 + DEC-02 **decided and implemented** (if A: prod `backend_regions = ["ap-south-1"]`, per-environment routing mapping every prod location to ap-south-1); PrivateLink in ap-south-1; DB-02 **connection budget + client options (#3)**; TF-03 **#8** (cap ECS max capacity); DR-01 **#5**. If DEC-01 = B: NET-01. If the Atlas public endpoint is used even briefly: DR-02 (static NAT EIPs) | There's no backup of any user or children's data today; the M10/M20 limits define how far everything else can scale |
| **1 — Stop the bleeding** (small, high value) | SEC-04, CI-01 (#1, #2, #7: environment rules + OIDC + plan check), PRIV-01, EDGE-03, EDGE-01 **interim** (explicit `bootstrap_region`), WAF-01 **#1** (body-size override), APP-01, APP-09, CI-11, CI-10, MOB-01 **#3** (remove public builds), SEC-10, DR-01 **(#1–4)**, CI-04, SEC-02, SCH-01 **(#1–2)**, JOB-03 **(#1–3)** | Closes the paths to prod admin, password leaks, live user-facing breakage, spoofable limits and uncapped LLM spend |
| **2 — Pipeline gates** | CI-02, CI-09 (before CI-03's attestations), CI-03, SEC-06, SEC-07, CI-13, CI-12, CI-14, CI-06, CI-15, SEC-05, JOB-07 (current transitions), AUTH-07 | Every later change goes through a reviewed, scanned, digest-pinned path, with fail-fast config |
| **3 — Auth, secrets & data** | EDGE-05, APP-07, PRIV-02, AUTH-02, AUTH-01, AUTH-03, APP-02, EDGE-04, EDGE-02, SEC-01, SEC-03, APP-08, APP-10, AUTH-04, AUTH-05, SEC-08, SEC-09, PRIV-03, PRIV-04, CI-01 **(#3–6)**, WAF-01 **(#2–4)**, MOB-01 **(#1, #2, #4)**, JOB-03 **(#4–5)**, SCH-01 **(#3–5)** | Security posture and legal obligations for real users and children's data |
| **4 — Resilience & correctness** | JOB-01, JOB-02, APP-03, APP-06, DB-02 **(#1, #2, #4, #5)**, DB-03, DB-05, CI-05, CI-07, OBS-01, OBS-02, OBS-03, OBS-04, APP-04, APP-05, AUTH-06, JOB-04, JOB-05, JOB-06, DR-02 (if not done in Phase 0) | Survive a bad release, a Redis/Atlas failover, and duplicate work |
| **5 — Scale & structure** | TF-03 **(#1–7, #9)** (needs DB-02 + JOB-01 + APP-06 first), NET-01 (if not done in Phase 0; before smaller tasks), TF-01 (modules, `moved {}`), TF-02, TF-04, TF-05, TF-06, DB-04 | Large refactors; do them once the gates are in place |
| **6 — Polish** | CI-08, CI-16, CI-17, DOC-01, APP-11, LOW items | Anytime |
| **7 — Global Cluster (future)** | DB-01 **Stage 2** (M30+ Global Cluster), EDGE-01 (full fix), JOB-08, PRIV-03 residency, NET-01 (if DEC-01 = A), re-enable multi-region prod compute (revisit DEC-01), CI-05 prod waves | Only once the M30+ Global Cluster exists |

**Key dependencies:**
- DB-01 Stage 1 → DB-02 budget → TF-03 maximum capacities.
- DEC-01 → DEC-02 → NET-01 urgency (only needed now if DEC-01 = B).
- DB-01 **Stage 2** (M30+ Global Cluster) → EDGE-01, JOB-08, PRIV-03 residency, and returning to multi-region compute if DEC-01 = A.
- Runbook Step 0 (location in indexes and filters) → DB-01 Stage 2 (do it during Stage 1).
- DB-02 + JOB-01 + APP-06 → TF-03 (worker concurrency, Spot).
- EDGE-05 (key-only storage) → APP-07 (delete old objects) → PRIV-02 (S3 cleanup).
- EDGE-04 backend `aud` support → issuing `aud`.
- APP-02 → any JWT key rotation.
- APP-01 → AUTH-04 (per-IP limits must be trustworthy first).

---

## Appendix A — Caching recommendation

### Current state

> 🔄 **Current code:** Valkey (`backend/common/valkey.py`, IAM auth with a user per service) holds:
> - login throttles (`backend/auth/app/throttle.py`);
> - the per-user rate limits (`backend/common/limiter.py`) and LLM limits (`backend/common/generation/llm_limit.py`);
> - an `authz:{sub}` cache, written by auth at sign-in (`backend/auth/app/sessions.py`) and read by every service (`backend/common/authz.py`).
>
> So a cache shares one cluster with the counters, and the "separate workloads by eviction" advice below applies. The parameter group sets `maxmemory-policy = noeviction` (TF-04), the right policy while counters, locks and the `authz:` cache share one cluster; split the workloads only once LRU/LFU caching is needed. `REDIS_URL` is set in `infra-live-backend/terraform/services.tf:73`. The RBAC user groups the sketch suggests are in place.

- `modules/redis`: Valkey `8.0`, cluster mode disabled. Prod runs `cache.t4g.medium` × 2 (primary + 1 replica, multi-AZ); stg `cache.t4g.small`; dev/sbx `cache.t4g.micro`. The "right now" recommendation below is done on burstable `t4g` nodes; `cache.r7g.large` is the next step when sustained load needs it.
- All keys are small and TTL-bound. Sessions live in **MongoDB**, and the job queue is each service's Mongo `jobs` collection.

### Recommendation

**Right now (current keys only):** a small **non-cluster** Valkey primary + 1 replica on `cache.m7g.large` or `cache.r7g.large`, with multi-AZ. Cluster mode is unnecessary for this key volume.

**When application caching grows:** ElastiCache for **Valkey**, cluster mode **enabled**, Graviton `r7g`/`m7g`, scaling **out** with shards.

| Choice | Recommendation | Why |
|--------|----------------|-----|
| **Engine** | **Valkey 8.x** (ElastiCache for Valkey) | Redis-compatible (same `redis-py` client). AWS prices Valkey node-based about 20% lower and Serverless about 33% lower than Redis OSS. Valkey 8 improves multi-threaded I/O. In-place engine upgrade from Redis OSS 7.x is supported. |
| **Topology** | **Cluster mode enabled** (`num_node_groups` + `replicas_per_node_group`) once the data set or throughput outgrows one node | Scale horizontally with online resharding instead of buying ever-bigger nodes |
| **Node family** | **`cache.r7g`** (memory-heavy caching) or **`cache.m7g`** (small working set, throughput-bound) | Graviton3; better price/performance than r6g |
| **Prod start (with app caching)** | **2 shards × (1 primary + 1 replica) of `cache.r7g.large`** (~13 GiB each, ~26 GiB total, ~19.5 GiB usable after 25% reserved memory), multi-AZ | Far cheaper than 3 × r6g.4xlarge; add shards as the data set grows |
| **stg** | 1 shard × (1 + 1) `cache.m7g.large` or `cache.t4g.medium` | Same code path as prod |
| **dev/sbx** | 1 node `cache.t4g.micro`/`small`, no replica | Cost |
| **Alternative** | **ElastiCache Serverless for Valkey** | Good while traffic is unknown or spiky: no capacity planning, multi-AZ built in. Billed per GB-hour + ECPU, so usually pricier at sustained high throughput. No Global Datastore with Serverless. |

### Separate workloads by eviction behaviour

Future caching mixes data with **different durability needs**. Never let cache entries evict rate limits or locks.

| Workload | Example keys | Eviction policy | Where |
|----------|--------------|-----------------|-------|
| Rate limits, quotas, locks, idempotency keys (today's keys: the `LIMITS:LIMITER/…` moving-window counters, the LLM limits, leader locks) | `LIMITS:LIMITER/…`, `idem:{req}` | `noeviction` (all have TTLs, so a `volatile-*` policy **could evict rate-limit keys** under memory pressure) | Cluster **A** ("state") |
| Refresh-token denylist (if added) | `revoked:{jti}` | `noeviction` | Cluster **A** |
| Application data cache | user profile, location config, routing, feature flags, computed dashboards/aggregates, Mongo query results | `allkeys-lfu` | Cluster **B** ("cache") |
| LLM response cache | `llm:{model}:{sha256(prompt+params)}` (exact match) | `allkeys-lfu`, TTL hours–days | Cluster **B** |
| Semantic LLM cache (future) | vector similarity on prompt embeddings | `allkeys-lfu` | Cluster **B**: Valkey 8.2+ vector search, or MemoryDB vector search |
| Leaderboards / counters / feeds | sorted sets, HyperLogLog | `noeviction` if source of truth, else LFU | A or B |
| Pub/sub, real-time fan-out | sharded pub/sub | n/a | B |

- **Small scale:** one cluster with `noeviction`. Size it so memory stays under 75%, and give cache keys short TTLs so they **expire** rather than get evicted. Split into two clusters once LRU/LFU caching is needed.

  `volatile-*` would evict today's TTL-bearing state keys.
- **Large scale:** two clusters. A is small with `noeviction`; B is larger with `allkeys-lfu`.
- If any cached data becomes the **primary store** (data you must not lose), use **Amazon MemoryDB (Valkey)**, which has a durable multi-AZ transaction log.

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

- Data lives in MongoDB Atlas, so a **region-local cache** per backend region is right for most data. Accept per-region misses.
- Rate limits are per region today. For **global** per-user limits, route users to their home region (the edge already does this by location for authenticated traffic). The unauthenticated login limits remain per region (EDGE-01).
- Global Datastore is node-based only, has one writer region and about 1 s replication lag. It's fine for **read-mostly cache data**, but **not for rate limiting**: secondary regions are read-only, so `INCR`/`EVAL` from those regions would fail and every limiter would fall back to in-memory.

### App changes this implies

1. If cluster mode is enabled:
   - use a cluster-aware client (`redis.asyncio.cluster.RedisCluster`) where the Valkey clients are made (`backend/common/valkey.py`). Today's URL is `rediss://` (`services.tf:73`): check how the pinned `limits` version enables TLS for cluster URIs (*uncertain*);
   - check that every Lua script touches a single key, so it is cluster-safe;
   - point the limiter's `limits` storage at a cluster URI;
   - connect to the **configuration endpoint** (`configuration_endpoint_address`) instead of `primary_endpoint_address` (`infra-live-backend/terraform/services.tf`, `REDIS_URL`).
2. **Hash tags** for multi-key ops, e.g. `rl:{user123}:hour` and `rl:{user123}:day`.
3. A cache-aside helper with TTL + jitter and **stampede protection** (single-flight lock or probabilistic early refresh).
4. Versioned keys (`v1:profile:{id}`) for invalidation on deploy.
5. Keep the async client and its reconnect logic (APP-04, APP-05).
6. Keep TTLs short for children's PII; encryption at rest is already enabled.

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
  # Auth: prefer RBAC user groups (user_group_ids) managed outside state — see SEC-01.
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

⚠️ **Migration pitfalls:**
- **Cluster mode:** ElastiCache supports **online** migration from cluster-mode disabled → `compatible` → `enabled` on Redis OSS 7.x / Valkey (the provider exposes this as `cluster_mode`). Verify it in stg; clients must be cluster-aware **before** switching to `enabled`. A side-by-side cutover (new cluster → switch `REDIS_URL` → delete old) is still the simplest option for ephemeral rate-limit keys.
- **Parameter-group family change** (`redis7` → `valkey8`) replaces the parameter group. Use a new name plus `create_before_destroy` so the apply doesn't fail while the old group is still attached.
