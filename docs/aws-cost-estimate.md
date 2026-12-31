# AWS Monthly Cost Estimate

> **What this models:** the infrastructure **as the code defines it**: the tfvars of each environment, `services.tf` and the Terraform stacks. dev, sbx and stg are costed at their tfvars. **prod is costed at its tfvars in every column**: prod's task counts and Valkey size are fixed by `prod.tfvars` whatever the traffic, so only usage-based lines (data, requests, logs) change with MAU.
> **What it's costed from:** 16 runtimes per region (8 HTTP services, 7 workers, the OpenTelemetry collector; `local.services` in `infra-live-backend/terraform/services.tf`), sized per tier by `runtime_sizes`; 8 secrets and 8 ECR repositories (one per service); the Atlas PrivateLink endpoint (stg, prod); the WAF's 3 custom rules and its logging filter; and the alarm, custom-metric and Container Insights counts in section 10 and the GuardDuty vCPU figures in section 11, from the same 16 runtimes. Sign-in is Amazon Cognito, in the long-lived `infra-live-identity` stack, which isn't costed here (see "Key caveats").
> **Accounts:** each environment has its own AWS account, so each gets its own free tiers. Every free-tier deduction below (5 GB of logs, 10 alarms, 10 custom metrics, CloudFront's 1 TB and 10 M requests, and so on) is applied per environment.
> **Scale unit:** Monthly Active Users (MAU): 1K = 1,000 MAU, 10K = 10,000 MAU, and so on.
> **Region:** one backend region, ap-south-1, plus us-east-1 for the edge (CloudFront, WAF, ACM, Lambda@Edge) and the scheduler. stg and prod are served from ap-south-1 only (`served_from` in `shared/routing.json`; the edge stack refuses any other region set for them). dev and sbx can add eu-west-1 or us-east-1, each with its own copy of the per-region lines; see "Key caveats".
> **Hours:** 720 h/month, with every environment **always on**. Non-prod environments can instead run on the nightly schedule; see "Scheduled non-prod environments".
> **Traffic model:** 500 requests/MAU/month; 70% are API calls reaching ECS, 30% are static assets served from CloudFront. 2 MB CloudFront egress/MAU/month; 1 MB/MAU/month through the NAT Gateway (outbound LLM API traffic). Decimal units: 1 GB = 1,000 MB.
> **Log volume:** ~175 KB/MAU/month (350 API requests × ~500 bytes per log entry: about one access line per request, OBS-04, with other lines on top for errors and jobs).
> **Used by the Claude skills:** `scale-service` (`.claude/skills/`) and `modules/CLAUDE.md` send a change that adds over $50 a month here. If this file moves, `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails for the skill but not for `modules/CLAUDE.md`, which it doesn't read: fix both in the same change.
> **Pricing confidence:** ✓ = matches AWS's Price List API (`pricing.us-east-1.amazonaws.com`). "Remaining estimates" lists the figures that aren't checked against it.

---

## Configuration (from the code)

| Resource (per backend region) | dev | sbx | stg | prod (all MAU columns) | Source |
|---|---|---|---|---|---|
| **HTTP services** (8: users, children, onboarding, discover, grow, transform, release, shared) task × min tasks | 0.25 vCPU / 0.5 GB × 1 | 0.25 / 0.5 × 1 | 0.5 / 1 × 1 | 1 / 2 × 2 | `runtime_sizes.http` |
| **Workers** (3: users, children, onboarding) task × min tasks | 0.25 / 0.5 × 1 | 0.25 / 0.5 × 1 | 0.5 / 1 × 1 | 0.5 / 1 × 1 | `runtime_sizes.worker` |
| **Generating workers** (4: discover, grow, transform, release) task × min tasks | 0.25 / 0.5 × 1 | 0.25 / 0.5 × 1 | 0.5 / 1 × 1 | 1 / 2 × 1 | `runtime_sizes.generating-worker` |
| **OpenTelemetry collector** task × tasks | 0.25 / 0.5 × 1 | 0.25 / 0.5 × 1 | 0.25 / 0.5 × 2 | 0.5 / 1 × 2 | `runtime_sizes.collector` |
| Autoscaling max per runtime (HTTP / worker / generating / collector) | 2 / 2 / 2 / 1 | 2 / 2 / 2 / 1 | 5 / 3 / 5 / 2 | 7 / 3 / 4 / 4 | `max_capacity`, set to fit `mongodb_connection_budget` (TF-03) |
| Fargate Spot | workers beyond their first task: 3 Spot per on-demand | same | same | same | `worker_spot` |
| ADOT sidecar | off | off | off | off | `enable_adot_sidecar` (`modules/ecs-service`, default false; the stack doesn't set it) |
| **ElastiCache** (Valkey 8.0) | `cache.t4g.micro` × 1 | `cache.t4g.micro` × 1 | `cache.t4g.small` × 1 | `cache.t4g.medium` × 2 (primary + 1 replica, multi-AZ) | `elasticache_*`, `modules/redis` |
| **NAT Gateways** | 1 | 1 | 2 | 3 | `nat_gateway_count` |
| **VPC interface endpoints** (ECR API, ECR DKR, Secrets Manager, Logs, CloudWatch metrics, X-Ray) | none | none | 6 × 2 AZ | 6 × 3 AZ | `modules/network` (created when `nat_gateway_count > 1`) |
| **Atlas PrivateLink endpoint** (interface endpoint in every private subnet) | none | none | 1 × 3 AZ | 1 × 3 AZ | `atlas.tf` (created when `ATLAS_PROJECT_ID` is set: stg, prod) |
| **Public IPv4 addresses** (NAT EIPs + public ALB, one per AZ) | 1 + 3 | 1 + 3 | 2 + 3 | 3 + 3 | NAT count; ALB in 3 public subnets |
| ALBs (internet-facing; ingress only from CloudFront's managed prefix list; one target group per HTTP service, 8) | 1 | 1 | 1 | 1 | `modules/alb`, `alb.tf` |
| ECR repositories (one per service; a worker uses its service's) | 8 | 8 | 8 | 8 | `ecr.tf` |
| Secrets Manager secrets (one per service + the scheduler's PAT) | 8 + 1 | 8 + 1 | 8 + 1 | 8 | `secrets.tf`; `infra-live-scheduler/terraform/secrets.tf` |
| CloudWatch: basic / all alarms, dashboard, ops email | off / off, off, off | off / off, off, off | on / on, off, on | on / on, on, on | `enable_basic_alarms`, `enable_all_alarms`, `enable_dashboard`, `enable_ops_email` |
| Container Insights | off | off | off | on | `enable_container_insights` |
| API health canary (Synthetics, every 5 min, per region) / CloudFront access logs | off / off | off / off | on / off | on / on | `enable_api_canary` (backend), `enable_cloudfront_logging` (edge) |
| Log retention | 7 d | 7 d | 30 d | 365 d (CERT-In and the DPDP Rules, `docs/compliance.md` C-30) | `log_retention_days` |
| GuardDuty (backend region / edge us-east-1) | off / off | off / off | on / on | on / on | `enable_guardduty` (backend, edge tfvars) |
| CloudTrail (backend regional trail / edge us-east-1 trail) | off / off | off / off | on / off | on / on | `enable_cloudtrail` (backend, edge tfvars) |
| VPC flow logs (S3, Parquet) | off | off | off | on | `enable_vpc_flow_logs` (backend tfvars, L10) |
| ECR enhanced scanning (Amazon Inspector, continuous) | off (basic scan on push) | off | off | on | `enable_ecr_enhanced_scanning` (backend tfvars, L19) |
| KMS keys for the alert topics (backend / edge / scheduler; identity's three, stg and prod, are in its own cost) | 1 / 0 / 0 | 1 / 0 / 0 | 1 / 1 / 1 | 1 / 1 / none | `modules/alerts-topic` (L11); edge and scheduler topics only with `enable_alarms` |
| ALB access logs | off | off | on | on | `enable_alb_access_logs` |
| WAF / WAF logging (Firehose) | off / off | off / off | on / off | on / on | `enable_waf`, `enable_waf_logging` (edge) |
| CloudFront price class | `PriceClass_100` | `PriceClass_100` | `PriceClass_100` | `PriceClass_All` | `cloudfront_price_class` (edge) |
| Nightly scheduler stack (schedules off until `schedule_enabled`) | yes | yes | yes | none | `infra-live-scheduler` tfvars (no prod file); `terraform-live-scheduler` offers dev, sbx, stg |

> **Why prod is the same in every column:** `prod.tfvars` keeps 2 tasks of each HTTP service, 1 of each worker and 2 collectors (25 tasks) and a 2-node `cache.t4g.medium` Valkey running at all times. That's what the code bills, at 1K MAU as at 100M. Sizing prod down for low traffic would need tfvars changes, which aren't modeled here. Above the minimums, autoscaling adds tasks under load (see section 2).
> **Task sizing (TF-03):** each task runs one Python process (an HTTP service's `python -m common.serve <service>`, or a worker's asyncio loop), which can use about 1 vCPU, so services and workers scale by **task count** rather than task size. dev/sbx run every service at Fargate's smallest size, 0.25 vCPU / 0.5 GB.

---

## 1. Networking (NAT, VPC endpoints, public IPv4)

Prices (✓): NAT Gateway $0.056/hr per gateway + $0.056/GB processed. VPC interface endpoint $0.013/hr per AZ. Public IPv4 address $0.005/hr (in use or idle).

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| NAT Gateway hourly | $40 | $40 | $81 | $121 | $121 | $121 | $121 | $121 | $121 |
| NAT data processing (1 MB/MAU) | $0 | $0 | $0 | $0 | $1 | $6 | $56 | $560 | $5,600 |
| VPC interface endpoints (6 services) | $0 | $0 | $112 | $168 | $168 | $168 | $168 | $168 | $168 |
| Atlas PrivateLink endpoint | $0 | $0 | $28 | $28 | $28 | $28 | $28 | $28 | $28 |
| Public IPv4 addresses | $14 | $14 | $18 | $22 | $22 | $22 | $22 | $22 | $22 |
| **Subtotal** | **$54** | **$54** | **$239** | **$339** | **$340** | **$345** | **$395** | **$899** | **$5,939** |

> **NAT hourly:** 1 gateway × $0.056 × 720 h = $40; 2 = $81; 3 = $121. NAT data is outbound LLM API traffic. In dev/sbx (no interface endpoints) AWS API traffic (ECR pulls, logs, Secrets Manager) and MongoDB Atlas traffic (M0, public connection string) also go through the NAT, but at dev traffic that's a few GB.
> **Interface endpoints:** stg 6 × 2 AZ × $0.013 × 720 = $112; prod 6 × 3 × $0.013 × 720 = $168. The X-Ray endpoint carries the OpenTelemetry collector's traces, and the CloudWatch metrics (`monitoring`) endpoint the `PutMetricData` calls, so they stay off the NAT (L17).
> **Atlas PrivateLink:** stg and prod reach their Atlas M10 cluster through one interface endpoint in all 3 private subnets: 3 AZ × $0.013 × 720 = $28. Its per-GB data charge isn't modeled.
> **Public IPv4:** dev/sbx 4 addresses × $0.005 × 720 = $14; stg 5 = $18; prod 6 = $22. The public ALB holds at least one address per AZ (3), and more if AWS adds ALB nodes under load. ECS tasks have no public IP.

---

## 2. ECS Fargate

Prices (✓): vCPU $0.04256/hr, memory $0.004655/GB-hr (Linux/x86, ap-south-1). The task definitions don't set an architecture, so they run on x86.

Per-task monthly cost (720 h):

| Task size | vCPU cost | Memory cost | Total/task/month |
|---|---|---|---|
| 0.25 vCPU / 0.5 GB | $7.66 | $1.68 | **$9.34** |
| 0.5 vCPU / 1 GB | $15.32 | $3.35 | **$18.67** |
| 1 vCPU / 2 GB | $30.65 | $6.70 | **$37.35** |
| 2 vCPU / 4 GB | $61.29 | $13.41 | **$74.70** |

| Resource (min tasks × cost/task) | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| HTTP services (8) | $75 | $75 | $149 | $598 | $598 | $598 | $598 | $598 | $598 |
| Workers (3) | $28 | $28 | $56 | $56 | $56 | $56 | $56 | $56 | $56 |
| Generating workers (4) | $37 | $37 | $75 | $149 | $149 | $149 | $149 | $149 | $149 |
| OpenTelemetry collector | $9 | $9 | $19 | $37 | $37 | $37 | $37 | $37 | $37 |
| **Subtotal** | **$149** | **$149** | **$299** | **$840** | **$840** | **$840** | **$840** | **$840** | **$840** |

> **Breakdown:** prod is 16 × $37.35 (HTTP) + 3 × $18.67 (workers) + 4 × $37.35 (generating workers) + 2 × $18.67 (collector) = $840. stg is 8 × $18.67 + 3 × $18.67 + 4 × $18.67 + 2 × $9.34 = $299. dev and sbx run all 16 runtimes at the smallest size: 16 × $9.34 = $149.
> **These are minimum-task costs (a floor).** Every worker's minimum is its one on-demand task, so Fargate Spot (`worker_spot`) doesn't change them. At every prod runtime's maximum (56 HTTP, 9 worker, 16 generating-worker and 4 collector tasks: 85) Fargate would cost about **$2,930/month** on demand, or roughly **$2,640** with the workers' extra tasks on Spot (75% of them, at an assumed ~70% Spot discount; Spot prices vary and aren't verified here). A deploy briefly adds up to 50% more tasks (100% where a runtime has one task), for minutes. `desired_count` equals the minimum in every environment.
---

## 3. Application Load Balancer

Prices (✓): $0.0239/hr base + $0.008/LCU-hr (ap-south-1). One internet-facing ALB per backend region. Its security group admits only CloudFront's managed prefix list, and its listener rules also require the `X-Origin-Verify` header. It has one target group per HTTP service (8) and 10 path rules from `shared/service-routes.json`, plus a fixed 404. Target groups cost nothing; the rough LCU line covers the rule evaluations.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| ALB hourly base | $17 | $17 | $17 | $17 | $17 | $17 | $17 | $17 | $17 |
| LCU usage (scales with request rate) | $0 | $0 | $1 | $1 | $1 | $2 | $5 | $30 | $280 |
| **Subtotal** | **$17** | **$17** | **$18** | **$18** | **$18** | **$19** | **$22** | **$47** | **$297** |

---

## 4. ElastiCache (Valkey)

Prices (✓, Valkey on-demand, ap-south-1): `cache.t4g.micro` $0.016/hr, `cache.t4g.small` $0.0328/hr, `cache.t4g.medium` $0.0648/hr. Valkey nodes cost about 20% less than the same Redis OSS nodes.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Node type × nodes | t4g.micro × 1 | t4g.micro × 1 | t4g.small × 1 | t4g.medium × 2 | t4g.medium × 2 | t4g.medium × 2 | t4g.medium × 2 | t4g.medium × 2 | t4g.medium × 2 |
| **Subtotal** (nodes × rate × 720 h) | **$12** | **$12** | **$24** | **$93** | **$93** | **$93** | **$93** | **$93** | **$93** |

> **What Valkey holds:** only ephemeral data: rate-limit counters, the hourly LLM limit and leader locks. Each of the 8 services signs in as its own RBAC user; workers use their service's user. That's a few MB, up to a few GB at very high traffic. It runs with `maxmemory-policy noeviction` (`modules/redis`), so a full node refuses writes rather than dropping keys. If it's unavailable, runtimes fall back to per-task limits.
> **Sizing:** prod runs a primary and one replica across AZs for automatic failover. `t4g` nodes are burstable; move prod to `cache.r7g.large` (2 × $129/month on Valkey) when sustained load needs dedicated CPU.

---

## 5. CloudFront + Lambda@Edge

**CloudFront India pricing (✓)** (prod, `PriceClass_All`, assuming viewers mainly in India): 1 TB/month free, then $0.109/GB (next 9 TB), $0.085/GB (next 40 TB), $0.082/GB (next 100 TB), $0.080/GB (next 350 TB). HTTPS requests: 10 M/month free, then $0.0120 per 10,000. dev, sbx and stg use `PriceClass_100` (North America, Europe, Israel edges only), and their traffic is within the free tier.

**Lambda@Edge (✓):** $0.60/million requests + $0.00005001/GB-second. The edge token check runs at origin-request with 128 MB (~5 ms average), on `/api/*` requests only (70% of total).

**CloudFront Functions (not checked against the Price List API, see Pricing Reference):** ~$0.10/million invocations, first 2M/month free. `spa-rewrite` runs at viewer-request on the default `/*` behaviour, on cache hits too. That's the 30% of requests that aren't `/api/*`, less the `/app-assets/*` ones, which have their own behaviour; the table counts all 30% (an upper bound).

### CloudFront data transfer

| Scale | Total GB | Free 1,024 GB | $0.109 (≤9,216 GB) | $0.085 (≤40,960 GB) | $0.082 (≤102,400 GB) | $0.080 (≤358,400 GB) | **Data cost** |
|---|---|---|---|---|---|---|---|
| ≤100K MAU | ≤200 GB | All free | — | — | — | — | **$0** |
| 1M MAU | 2,000 GB | 1,024 GB | 976 GB → $106 | — | — | — | **$106** |
| 10M MAU | 20,000 GB | 1,024 GB | 9,216 GB → $1,005 | 9,760 GB → $830 | — | — | **$1,835** |
| 100M MAU | 200,000 GB | 1,024 GB | 9,216 GB → $1,005 | 40,960 GB → $3,482 | 100,000 GB → $8,200 | 48,800 GB → $3,904 | **$16,591** |

### HTTPS request cost

500 req/MAU; 10 M free/month; $0.0120 per 10,000 thereafter:

| Scale | Total requests | After free tier | **Request cost** |
|---|---|---|---|
| 1K MAU | 500 K | 0 | **$0** |
| 10K MAU | 5 M | 0 | **$0** |
| 100K MAU | 50 M | 40 M | **$48** |
| 1M MAU | 500 M | 490 M | **$588** |
| 10M MAU | 5 B | 4,990 M | **$5,988** |
| 100M MAU | 50 B | 49,990 M | **$59,988** |

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| CF data transfer | $0 | $0 | $0 | $0 | $0 | $0 | $106 | $1,835 | $16,591 |
| CF HTTPS requests | $0 | $0 | $0 | $0 | $0 | $48 | $588 | $5,988 | $59,988 |
| Lambda@Edge requests ($0.60/M, 70% of req) | $0 | $0 | $0 | $0 | $2 | $21 | $210 | $2,100 | $21,000 |
| Lambda@Edge compute (128 MB / 5 ms) | $0 | $0 | $0 | $0 | $0 | $1 | $11 | $110 | $1,095 |
| CloudFront Functions (`spa-rewrite`, $0.10/M, 30% of req, 2M free) | $0 | $0 | $0 | $0 | $0 | $1 | $15 | $150 | $1,500 |
| **Subtotal** | **$0** | **$0** | **$0** | **$0** | **$2** | **$71** | **$930** | **$10,183** | **$100,174** |

> At 100M MAU, CloudFront HTTPS request charges ($59,988) are the largest single line, driven by 50 billion requests a month. `/api/*` responses aren't cached (`CachingDisabled`), and static assets use `CachingOptimized`.

---

## 6. WAF (us-east-1; stg + prod)

Prices (✓): $5.00/WebACL/month + $1.00/rule/month + $1.00/managed rule group/month + **$0.60 per million requests inspected**, prorated hourly. Configuration (`infra-live-edge/terraform/waf.tf`, `enable_waf`: stg and prod get a WebACL, dev and sbx none): 1 WebACL, 4 custom rules and 3 AWS managed rule groups, i.e. **$12/month fixed**:
- custom: `GeoBlockUnservedCountries` (priority 5, 403 `country_not_supported`), `BodySizeLimit` (15, bodies over 8 KB outside a few capped routes, 413 `body_too_large`) `RateLimitPerIP` (40, 3,000 `/api/` requests per 5 minutes per IP) and `AuthRateLimitPerIP` (41, 300 `/auth/` requests per 5 minutes per IP, the edge token handler's, added in phase 2b of [cognito-auth-plan.md](cognito-auth-plan.md));
- managed: Common (its 8 KB body rule set to count), KnownBadInputs, AmazonIpReputationList.

The WebACL is attached to CloudFront, so **every request is inspected** (500 req/MAU).

WAF logging (prod only, `enable_waf_logging`): delivered through **Kinesis Data Firehose in us-east-1** (CloudFront WAFs log there), Direct PUT, **$0.029/GB with each record billed as at least 5 KB** (✓). A WAF log record is about 1–2 KB, so billing is effectively 5 KB per record. The logging filter (`waf_logging.tf`) **keeps only requests a rule blocked or counted** and drops the rest. The table assumes 1% of requests are kept; the real share isn't known. Logs are written GZIP-compressed to the global logging bucket, which expires them after 365 days in prod (`waf_log_retention_days`). That S3 storage isn't included here.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Fixed (WebACL + rules) | $0 | $0 | $11 | $11 | $11 | $11 | $11 | $11 | $11 |
| Requests ($0.60/M, all requests) | $0 | $0 | $0 | $0 | $3 | $30 | $300 | $3,000 | $30,000 |
| WAF logging (Firehose, 5 KB per record, 1% of requests) | $0 | $0 | $0 | $0 | $0 | $0 | $1 | $7 | $73 |
| **Subtotal** | **$0** | **$0** | **$11** | **$11** | **$14** | **$41** | **$312** | **$3,018** | **$30,084** |

> **Fixed:** $5 WebACL + 4 × $1 custom rules + 3 × $1 managed groups = $12. The table and the grand totals still count 3 custom rules ($11): `AuthRateLimitPerIP` adds $1 a month to stg and to every prod column, below the estimate's rounding elsewhere, and isn't carried through.
> At 100M MAU: 50 B requests × $0.60/M = $30,000; WAF logging 1% × 50 B = 500 M records × 5 KB = 2,500 GB × $0.029 = $73. If every request were logged it would be $7,250.

---

## 7. Route 53

Prices (✓): $0.50/hosted zone/month. Two zones per environment:
- the public zone, which Terraform doesn't create (it's the pre-existing `HOSTED_ZONE_ID` in each environment's account), but which is still billed;
- the private zone behind the Cloud Map namespace `<app>-<env>.internal` (`service_discovery.tf`), which Terraform creates in each backend region.

The records Terraform creates in the public zone (the CloudFront record and the internal ALB record per region) are **alias** records to AWS resources, and **queries to alias records are free**.

| Resource | dev | sbx | stg | prod (1K–100M) |
|---|---|---|---|---|
| Hosted zones (2 × $0.50) | $1 | $1 | $1 | $1 |
| DNS queries (alias records) | $0 | $0 | $0 | $0 |
| **Subtotal** | **$1** | **$1** | **$1** | **$1** |

> Queries to the Cloud Map records (service-to-service calls and the collector) aren't alias queries; they aren't modeled.

---

## 8. ECR

Prices (✓): $0.10/GB/month. One repository per service per environment per region: 8 (`ecr.tf`; a worker runs its service's image, and the collector a public image). Each repository's lifecycle policy expires untagged images after 7 days, keeps the newest 60 cosign signatures and attestations, and keeps the newest 30 tagged images. A service's images share most layers, so each repository holds around 1–3 GB: about 16 GB in all.

| Resource | dev | sbx | stg | prod (1K–100M) |
|---|---|---|---|---|
| Storage (8 repositories, ~16 GB) | $2 | $2 | $2 | $2 |
| Enhanced scanning (prod: ~32 images pushed, ~100 rescans) | $0 | $0 | $0 | $4 |
| **Subtotal** | **$2** | **$2** | **$2** | **$6** |

> **Enhanced scanning (L19):** Amazon Inspector, prod only (`enable_ecr_enhanced_scanning`): $0.09 per image scanned on push (a promote's copy is a push) and $0.01 per automatic rescan when a new CVE is published. 8 services × about 4 releases a month = ~32 pushes ($2.88), plus ~100 rescans ($1). It follows how often you release, not traffic. A new account gets a 15-day free trial.

---

## 9. Secrets Manager

Prices (✓): $0.40/secret/month. AWS bills per secret resource, not per value inside it. In this one-region model:
- one secret per service, 8 (`<app>/<env>/<service>-secrets`, `secrets.tf`): a JSON with that service's `MONGODB_URI` (every service but shared, which has no database) and the LLM keys of the generating services and shared. A service and its worker share it;
- the scheduler's `github_pat` secret, in dev, sbx and stg only (prod has no scheduler).

The service-token signing keys are SSM parameters, not secrets. Each additional backend region adds 8 more secrets.

| Resource | dev | sbx | stg | prod (1K–100M) |
|---|---|---|---|---|
| Secrets (9 / 9 / 9 / 8) | $4 | $4 | $4 | $3 |
| **Subtotal** | **$4** | **$4** | **$4** | **$3** |

---

## 10. CloudWatch (logs, alarms, dashboard, Container Insights)

Prices (✓, ap-south-1): log ingestion $0.67/GB (Standard class; 5 GB/month free per account); log storage $0.03/GB-month; alarm $0.10/month (10 free per account); dashboard $3/month; custom metric $0.30/month (first 10,000).

**Alarms (per environment, from the code):**
- **Always on, every environment (75):**
  - 18 step-scaling alarms (`modules/ecs-service/autoscaling.tf`): queue-depth and queue-low for each of the 7 workers, and pending-jobs for the 4 generating workers;
  - 57 alarms AWS creates for the 32 target-tracking policies: 2 each for the 24 HTTP policies (CPU, memory and ALB requests on 8 runtimes) and the collector's CPU policy, and 1 each for the 7 workers' CPU policies, which disable scale-in so get no low alarm.
- **`enable_basic_alarms`, stg and prod (+10):** one healthy-hosts alarm per HTTP service (8), ALB 5xx and ALB slow (p95).
- **`enable_all_alarms`, stg and prod (+139 in stg, +140 in prod):**
  - 64 from `modules/ecs-service`: sustained and immediate CPU and memory alarms for each of the 16 runtimes;
  - 61 in `cloudwatch.tf` (62 in prod): 16 no-running-task (one per runtime); per generating service (4 each) pending-jobs-high, processing-stuck, pending-jobs-missing, jobs-waiting and failed-jobs; per service with a worker (7 each) outbox-stale and outbox-set-aside; 3 Valkey (CPU, memory, evictions), Valkey replication lag (prod only: it exists when `elasticache_replica_count > 0`), Redis connections, LLM tokens, Valkey degraded, index problems, deletion stuck and deletion not started (1 each), and MongoDB and Valkey unreachable (`DependencyUnreachable`, 1 each);
  - 14 in `modules/events`: a DLQ-depth and an oldest-message alarm for each of the 7 consumer queues.
- **`enable_api_canary`, stg and prod (+1):** the API health canary's failure alarm (`canary.tf`).
- **Other stacks:** edge `cloudfront_5xx` and `log-retention-failed` in us-east-1 (stg, prod; edge `enable_alarms`), and the scheduler's dispatch-failed alarm (stg only; scheduler `enable_alarms`).
- **Totals:** dev 75, sbx 75, stg 228, prod 228. Metric-math alarms are billed per metric they read (ALB 5xx reads 3, LLM tokens 8, and Redis connections and the Valkey alarms one per node), so stg bills 237 alarm metrics and prod 242. Each environment's own 10 free alarms come off that.

**Custom metrics (per environment):** 29 in every environment:
- 19 the services publish (`common/metrics.py`): `PendingJobCount`, `OldestPendingJobAgeSeconds` and `OldestRunningJobAgeSeconds` for each generating service, and `OldestUnpublishedOutboxAgeSeconds` for each of the 7 services with a worker (its relay);
- 10 from log metric filters: 8 LLM token metrics, and one each for `ValkeyDegraded` and `IndexProblems`.

`enable_all_alarms` adds 12 more filter metrics in stg and prod: 4 `FailedJobs`, 7 `SetAsideOutboxRows` and `StuckDeletions`. So stg and prod have 41. It also adds `DependencyUnreachable` (one per `Dependency`, mongo and valkey), which has data only in hours a probe fails, and a metric is billed only for the hours it has data, so it's costed at $0. The canary's `CloudWatchSynthetics` metrics are AWS's own and aren't billed as custom metrics. Each environment's own 10 free metrics come off that.

**Container Insights** is on in prod only (`enable_container_insights`). Nothing in the stack reads its metrics: autoscaling, alarms and the dashboard use the free `AWS/ECS` and `AWS/ApplicationELB` metrics, which ECS publishes either way. With 16 services and 16 task-definition families (one per runtime), it publishes about **412 custom metrics per cluster** (the same per-service and per-family counts as before; not checked against a running cluster):
- 10 metrics × (cluster + 16 services + 16 families);
- 5 service-only metrics × 16 services;
- 2 cluster-only metrics.

That's $123.60/month per region in prod, plus a little log ingestion for its performance events. dev, sbx and stg save the same amount each.

**Synthetics canary (stg, prod; `enable_api_canary`):** one canary per backend region, run every 5 minutes: 8,640 runs a month, less 100 free, at $0.0012 a run = $10. Its Lambda runs fall in the Lambda free tier, and its artifacts in the regional logging bucket are a few MB. The edge stack's log-retention sweeper (a daily Lambda) is free.

**X-Ray: small, not costed.** Every runtime sends spans to the OpenTelemetry collector, which keeps errors, traces slower than 2 s and `xray_default_sampling_rate` of the rest; at $5 per million traces (100K free) that's a few dollars a month until prod traffic is large.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Log ingestion (175 KB/MAU; 5 GB free) | $0 | $0 | $0 | $0 | $0 | $8 | $114 | $1,169 | $11,722 |
| Log storage (prod: 365-day retention, upper bound) | $0 | $0 | $0 | $0 | $0 | $6 | $63 | $630 | $6,300 |
| Alarms (75 / 75 / 237 / 242 alarm metrics, less 10 free) | $7 | $7 | $23 | $23 | $23 | $23 | $23 | $23 | $23 |
| Custom metrics (29 / 29 / 41 / 41, less 10 free) | $6 | $6 | $9 | $9 | $9 | $9 | $9 | $9 | $9 |
| Dashboard (prod only, one per region) | $0 | $0 | $0 | $3 | $3 | $3 | $3 | $3 | $3 |
| Container Insights (~412 metrics; prod only) | $0 | $0 | $0 | $124 | $124 | $124 | $124 | $124 | $124 |
| Synthetics canary (stg, prod) | $0 | $0 | $10 | $10 | $10 | $10 | $10 | $10 | $10 |
| X-Ray traces | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 |
| **Subtotal** | **$13** | **$13** | **$42** | **$169** | **$169** | **$183** | **$346** | **$1,968** | **$18,191** |

> **Alarms:** dev/sbx (75 − 10) × $0.10 = $6.50, so $7; stg (237 − 10) × $0.10 = $23; prod (242 − 10) × $0.10 = $23.
> **Custom metrics:** dev/sbx (29 − 10) × $0.30 = $6; stg and prod (41 − 10) × $0.30 = $9. Container Insights: 412 × $0.30 = $124.

> **Log ingestion** at 100M MAU: 100M × 175 KB = 17,500 GB → (17,500 − 5) × $0.67 = $11,722. That assumes a log line per API request; error-and-summary logging would cut it sharply.
> **Log storage** is an upper bound: 12 months of ingested volume at $0.03/GB-month (prod keeps logs 365 days for CERT-In and India's DPDP Rules, `docs/compliance.md` C-30). CloudWatch stores logs compressed, so the real figure is lower. dev/sbx keep logs 7 days and stg 30 days.

---

## 11. GuardDuty

Prices (✓): Runtime Monitoring $1.81/vCPU/month (first 500 vCPU); VPC Flow Log analysis $1.10/GB (first 500 GB). The edge (us-east-1) detector figure is an estimate (see "Remaining estimates").

**Runtime Monitoring costs $0, and protects nothing:**
- **What the code does:** `security.tf` enables the `RUNTIME_MONITORING` feature, but doesn't enable automated agent management for Fargate (`ECS_FARGATE_AGENT_MANAGEMENT`).
- **Why that matters:** GuardDuty only monitors, and bills, tasks that run its security agent.
- **The result:** no task is monitored and nothing is billed per vCPU.
- **If agent management is turned on:** about $14/month in stg (8 vCPU at minimum) and $41/month in prod (22.5 vCPU at minimum). It grows with autoscaled tasks.

> **vCPU at minimum:** stg 8 × 0.5 (HTTP) + 3 × 0.5 (workers) + 4 × 0.5 (generating workers) + 2 × 0.25 (collector) = 8; prod 16 × 1 + 3 × 0.5 + 4 × 1 + 2 × 0.5 = 22.5.

What GuardDuty does bill is its foundational analysis of flow logs, DNS and CloudTrail events. A detector covers its whole account and region. Each environment has its own account, so dev and sbx, with no detector, aren't covered.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Backend detector (ap-south-1) | No | No | Yes | Yes | Yes | Yes | Yes | Yes | Yes |
| Runtime Monitoring (no agent, so nothing billed) | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 |
| VPC Flow Log analysis | $0 | $0 | $1 | $1 | $2 | $2 | $6 | $22 | $110 |
| Edge detector (us-east-1; stg + prod) | $0 | $0 | $2 | $2 | $2 | $2 | $2 | $2 | $2 |
| **Subtotal** | **$0** | **$0** | **$3** | **$3** | **$4** | **$4** | **$8** | **$24** | **$112** |

---

## 12. CloudTrail

Prices (✓): the first copy of management events in each region is free.
- **Backend regional trail** (management events, ap-south-1, no global service events): stg and prod (backend `enable_cloudtrail`).
- **Edge trail** (us-east-1, single-region, includes global service events): prod only. The edge stack skips it in stg (edge `enable_cloudtrail = false`: no global logging bucket there), so stg doesn't record global (IAM, STS) events.

No two trails record the same region's events, so both are free copies. Their logs go to the pre-existing logging buckets (S3 storage, small).

| Resource | dev | sbx | stg | prod (1K–100M) |
|---|---|---|---|---|
| Management events (first copy per region free) | $0 | $0 | $0 | $0 |
| **Subtotal** | **$0** | **$0** | **$0** | **$0** |

---

## 13. S3

Prices (✓): S3 Standard $0.025/GB/month (ap-south-1, first 50 TB). Terraform creates no buckets; it configures pre-existing ones:
- uploads (one per region): CORS, bucket policy, and a lifecycle that moves objects to Intelligent-Tiering after 90 days and aborts stale multipart uploads;
- assets (the backend bucket CloudFront serves `/app-assets/*` from): bucket policy;
- SPA: bucket policy (`infra-live-frontend`);
- regional logging: bucket policy, for ALB access logs and CloudTrail (stg, prod);
- global logging (us-east-1): bucket policy, and a lifecycle that expires WAF logs after `waf_log_retention_days` and CloudFront logs after `cloudfront_log_retention_days` (365 days each in prod). CloudTrail logs there don't expire.

The first row is uploads and assets storage. CloudFront access logs (prod, `enable_cloudfront_logging`) are the second: delivery to S3 is free, and at about 0.5 GB per million requests (500 requests/MAU) kept 90 days, that's about 3 months of logs at the us-east-1 S3 Standard price ($0.023/GB). Other log storage isn't modeled:
- **ALB access logs:** stg and prod (regional bucket; no lifecycle in Terraform).
- **CloudTrail:** stg and prod.
- **WAF logs:** prod, blocked and counted requests only, kept 90 days.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Storage + requests | $0 | $0 | $0 | $0 | $0 | $0 | $1 | $6 | $54 |
| CloudFront access logs (prod, 90 days) | $0 | $0 | $0 | $0 | $0 | $2 | $17 | $172 | $1,725 |
| **Subtotal** | **$0** | **$0** | **$0** | **$0** | **$0** | **$2** | **$18** | **$178** | **$1,779** |

---

## 14. VPC flow logs (prod)

Prices (list prices, not yet checked against the Price List API): flow logs delivered to S3 are vended logs, $0.25/GB delivered (first 10 TB), plus $0.03/GB to convert them to Parquet. They go to the regional logging bucket under `vpc-flow-logs/` (`enable_vpc_flow_logs`, prod only, L10).

The volume is a rough guess: about 5 GB a month of the stack's own flows (tasks to Valkey, Atlas PrivateLink, the endpoints, health checks), plus 0.1 MB per MAU. CloudFront reuses its connections to the ALB, so flows grow much more slowly than requests.

| Resource | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| Delivery + Parquet ($0.28/GB) | $0 | $0 | $0 | $1 | $2 | $4 | $29 | $281 | $2,801 |
| **Subtotal** | **$0** | **$0** | **$0** | **$1** | **$2** | **$4** | **$29** | **$281** | **$2,801** |

> The S3 storage of the logs isn't modeled (as for ALB and CloudTrail logs): the bucket has no lifecycle in Terraform. Give it one for `vpc-flow-logs/` if prod's traffic grows.

---

## 15. KMS (alert topics)

Prices (list prices, not yet checked against the Price List API): $1 per customer-managed key a month, prorated by the hour; requests ($0.03 per 10,000) are a few per alarm, so free in practice. Each alert topic has its own key (`modules/alerts-topic`, L11): the backend's in every environment, the edge's (us-east-1) in stg and prod, and the scheduler's in stg.

| Resource | dev | sbx | stg | prod (1K–100M) |
|---|---|---|---|---|
| Keys | 1 | 1 | 3 | 2 |
| **Subtotal** | **$1** | **$1** | **$3** | **$2** |

---

## Grand Total (always on, one backend region)

| Section | dev | sbx | stg | prod (1K) | prod (10K) | prod (100K) | prod (1M) | prod (10M) | prod (100M) |
|---|---|---|---|---|---|---|---|---|---|
| 1. Networking | $54 | $54 | $239 | $339 | $340 | $345 | $395 | $899 | $5,939 |
| 2. ECS Fargate | $149 | $149 | $299 | $840 | $840 | $840 | $840 | $840 | $840 |
| 3. ALB | $17 | $17 | $18 | $18 | $18 | $19 | $22 | $47 | $297 |
| 4. ElastiCache | $12 | $12 | $24 | $93 | $93 | $93 | $93 | $93 | $93 |
| 5. CloudFront + Lambda@Edge | $0 | $0 | $0 | $0 | $2 | $71 | $930 | $10,183 | $100,174 |
| 6. WAF | $0 | $0 | $11 | $11 | $14 | $41 | $312 | $3,018 | $30,084 |
| 7. Route 53 | $1 | $1 | $1 | $1 | $1 | $1 | $1 | $1 | $1 |
| 8. ECR | $2 | $2 | $2 | $6 | $6 | $6 | $6 | $6 | $6 |
| 9. Secrets Manager | $4 | $4 | $4 | $3 | $3 | $3 | $3 | $3 | $3 |
| 10. CloudWatch | $13 | $13 | $42 | $169 | $169 | $183 | $346 | $1,968 | $18,191 |
| 11. GuardDuty | $0 | $0 | $3 | $3 | $4 | $4 | $8 | $24 | $112 |
| 12. CloudTrail | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 | $0 |
| 13. S3 | $0 | $0 | $0 | $0 | $0 | $2 | $18 | $178 | $1,779 |
| 14. VPC flow logs | $0 | $0 | $0 | $1 | $2 | $4 | $29 | $281 | $2,801 |
| 15. KMS (alert topics) | $1 | $1 | $3 | $2 | $2 | $2 | $2 | $2 | $2 |
| **Grand Total** | **$253** | **$253** | **$646** | **$1,486** | **$1,494** | **$1,614** | **$3,005** | **$17,543** | **$160,322** |

> **Not in these totals: Amazon Cognito.** Sign-in runs in the long-lived `infra-live-identity` stack, whose fixed cost is about $3–5 a month in dev and sbx and $35 in stg and prod (including its trigger alarms' three alert topics and their KMS keys), and prod's Cognito Plus charges ($0.02 per MAU, from the first user: $20 at 1K MAU, $20,000 at 1M) come on top. See `docs/cognito-auth-plan.md` section 11 (11.2 for prod, 11.3 for the fixed costs).

---

## Scheduled non-prod environments

`infra-live-scheduler` can run dev, sbx and stg on a daily schedule. It has tfvars for those three only and `terraform-live-scheduler` offers no prod, so prod is never scheduled:
- **22:00 IST:** a full **destroy** (`terraform-live-all`, `action = destroy`).
- **15:00 IST:** a full **apply and deploy**.

The schedules are off by default (`schedule_enabled` input). When they're on, the environment exists about **7 hours a day**, so every line the destroy removes drops to about 7/24:
- NAT, endpoints (including Atlas PrivateLink) and public IPv4;
- Fargate, ALB and ElastiCache (Valkey);
- the WAF fixed fee;
- alarms, custom metrics and the canary (prorated hourly; the canary is billed per run);
- the 8 service secrets (deleted with no recovery window) and the ECR repositories (`force_delete`);
- the alert topics' KMS keys (scheduled for deletion with a 7-day window; a new key is made on the next apply).

The public hosted zone, the scheduler's PAT secret and GuardDuty (usage-based, kept whole here as an upper bound) don't change.

| Environment | Always on | Scheduled (≈ 7 h/day) |
|---|---|---|
| dev | $253 | **≈ $75** |
| sbx | $253 | **≈ $75** |
| stg | $646 | **≈ $191** |

> **dev/sbx:** ($54 + $149 + $17 + $12 + $7 alarms + $6 metrics + $3.20 secrets + $2 ECR + $1 KMS) × 7/24 = $73, plus $1.40 (hosted zone, PAT) = $75. **stg:** ($239 + $299 + $18 + $24 + $11 WAF + $23 + $9 + $10 canary + $3.20 + $2 + $3 KMS) × 7/24 = $187, plus $4.40 (hosted zone, PAT, GuardDuty) = $191.

---

## Dominant Cost Drivers by Scale

| Scale | Top cost driver | Second | Third |
|---|---|---|---|
| dev / sbx | ECS Fargate ($149: 16 runtimes at the smallest size) | Networking ($54: NAT $40, public IPv4 $14) | ALB ($17) |
| stg | ECS Fargate ($299) | Networking ($239: NAT $81, endpoints $112, Atlas PrivateLink $28) | CloudWatch ($42: alarms $23, metrics $9, canary $10) |
| prod 1K–100K | ECS Fargate ($840) | Networking ($339–345) | CloudWatch ($169–183, mostly Container Insights $124) |
| prod 1M | CloudFront + Lambda@Edge ($930) | ECS Fargate ($840) | Networking ($395) |
| prod 10M | CloudFront + Lambda@Edge ($10,183) | WAF ($3,018, mostly requests) | CloudWatch ($1,968) |
| prod 100M | CloudFront + Lambda@Edge ($100,174) | WAF ($30,084) | CloudWatch ($18,191) |

---

## Pricing Reference

**Confirmed from the AWS Price List API (✓):**

| Service | Price | Unit |
|---|---|---|
| NAT Gateway | $0.056 | per GW/hr + per GB processed |
| VPC Interface Endpoint | $0.013 | per AZ/hr |
| Public IPv4 address (ap-south-1) | $0.005 | per address/hr |
| Fargate vCPU (ap-south-1, x86) | $0.04256 | per vCPU/hr |
| Fargate memory (ap-south-1, x86) | $0.004655 | per GB/hr |
| ElastiCache `cache.t4g.micro` (Valkey) | $0.016 | per node/hr |
| ElastiCache `cache.t4g.small` (Valkey) | $0.0328 | per node/hr |
| ElastiCache `cache.t4g.medium` (Valkey) | $0.0648 | per node/hr |
| ElastiCache `cache.r7g.large` (Valkey; growth option) | $0.1792 | per node/hr |
| CloudFront India data (first 1 TB) | $0.000 | free |
| CloudFront India data (next 9 TB) | $0.109 | per GB |
| CloudFront India data (next 40 TB) | $0.085 | per GB |
| CloudFront India data (next 100 TB) | $0.082 | per GB |
| CloudFront India data (next 350 TB) | $0.080 | per GB |
| CloudFront HTTPS requests (first 10M) | $0.000 | free |
| CloudFront HTTPS requests | $0.0120 | per 10,000 |
| Lambda@Edge requests | $0.60 | per million |
| Lambda@Edge compute | $0.00005001 | per GB-second |
| WAF WebACL | $5.00 | per month |
| WAF rule | $1.00 | per rule/month |
| WAF AWS managed rule group | $1.00 | per group/month |
| WAF requests | $0.60 | per million |
| Kinesis Data Firehose Direct PUT (us-east-1) | $0.029 | per GB, each record rounded up to 5 KB |
| GuardDuty Runtime Monitoring (first 500 vCPU) | $1.81 | per monitored vCPU/month |
| GuardDuty VPC Flow Logs (first 500 GB) | $1.10 | per GB |
| CloudWatch log ingestion (Standard class) | $0.67 | per GB (5 GB free) |
| CloudWatch log storage | $0.03 | per GB-month |
| CloudWatch custom metric (first 10,000) | $0.30 | per metric/month |
| CloudWatch alarm (standard resolution) | $0.10 | per alarm/month (10 free) |
| CloudWatch dashboard | $3.00 | per dashboard/month |
| X-Ray traces | $5.00 | per million (100K free); the collector's sampled traces |
| Secrets Manager | $0.40 | per secret/month |
| ECR storage | $0.10 | per GB/month |
| Route 53 hosted zone | $0.50 | per zone/month |
| Route 53 queries to alias records | $0.00 | free |
| CloudTrail (first copy of management events per region) | $0.00 | free |
| ALB base (ap-south-1) | $0.0239 | per hr |
| ALB LCU | $0.008 | per LCU/hr |
| S3 Standard (ap-south-1, first 50 TB) | $0.025 | per GB/month |

**Remaining estimates (not independently verified):**

| Item | Estimate | Note |
|---|---|---|
| Edge GuardDuty detector (us-east-1) | ~$2/month | Flat estimate, not worked out from usage |
| VPC flow logs to S3, Inspector ECR scans, KMS keys | $0.25 + $0.03/GB; $0.09 per push, $0.01 per rescan; $1 per key | List prices, not checked against the Price List API (sections 8, 14, 15) |
| CloudFront Functions invocations | ~$0.10 per million, first 2M/month free | `spa-rewrite`; not checked against the Price List API |
| Target-tracking alarm count | 2 per policy, 1 where scale-in is disabled (the 7 workers) | AWS creates these automatically |
| Metric-math alarm billing | one alarm metric per metric read | Applied to ALB 5xx, LLM tokens, Redis connections and the Valkey alarms (replication lag included) |
| Container Insights metric count | ~412 per cluster | The per-service and per-family counts from AWS's ECS Container Insights metric list, scaled to 16 services and 16 task-definition families; not checked against a running cluster |
| CloudWatch Synthetics canary run | $0.0012 per run, 100 free a month | List price, not checked against the Price List API (section 10) |
| CloudFront access log volume | ~0.5 GB per million requests; delivery to S3 free | Standard logging v2, JSON; check the bucket's `cloudfront-logs/` size after prod's first month (section 13) |
| S3 Standard (us-east-1) | $0.023/GB-month | The global logging bucket; list price |
| WAF requests logged | 1% of requests | Only blocked or counted requests are logged; the real share depends on traffic |
| ECR storage | ~2 GB per repository | 8 repositories; depends on image size and how many of the 30 kept images differ |
| ALB LCU volumes | as shown | Rough traffic-based figures, not measured |
| VPC flow log volume | ~5 GB + 0.1 MB per MAU a month | A guess, not measured: check the bucket's `vpc-flow-logs/` size after prod's first month |
| ECR enhanced scanning | ~32 pushes and ~100 rescans a month | 8 services × about 4 releases; rescans depend on how many CVEs are published for the images' packages |

**Key caveats:**
- **prod's fixed cost (about $1,490/month at 1K MAU) is set by `prod.tfvars`,** not by traffic, and it's mostly the minimum task counts ($840), networking ($339) and CloudWatch ($169, of which Container Insights is $124).
- **All ECS costs are minimum task counts.** prod's autoscaling maximums would bring Fargate to about $2,930/month at peak.
- **Free tiers are per AWS account, and each environment has its own account.** So each environment gets its own CloudFront 1 TB and 10M requests, CloudWatch 5 GB of logs, 10 alarms and 10 metrics, and X-Ray 100K traces. The tables apply them per environment.
- **One backend region.** stg and prod are served from ap-south-1 only (`served_from`), so they don't add regions until the regional Atlas clusters (DB-01 option B). dev and sbx can add `eu-west-1` or `us-east-1`; each adds its own Networking, ECS, ALB, ElastiCache, ECR, Secrets, CloudWatch and GuardDuty lines (sections 1–4 and 8–11), about $250/month per extra region. Usage-based edge costs (CloudFront, Lambda@Edge, WAF) don't multiply; they follow total traffic.
- **Enabled but protecting nothing:** GuardDuty Runtime Monitoring, enabled without its Fargate agent, so it bills nothing but also protects nothing.
- **WAF request fees scale with every request,** $0.60 per million. They become the second-largest line at high traffic. WAF logging keeps only blocked and counted requests, so it stays small unless much of the traffic is blocked.
- **Not modeled:**
  - S3 storage of ALB, CloudTrail, WAF and VPC flow logs (CloudFront logs are in section 13);
  - data transfer between AZs, and the interface endpoints' per-GB charge;
  - the events stack (`modules/events`): its KMS key, and SNS and SQS requests;
  - Cloud Map service registrations and queries to its private zone;
  - the `ecs_services` SSM parameter (Advanced tier);
  - the scheduler's Lambda and EventBridge Scheduler (two invocations a day, within the free tier);
  - SNS alert emails (free tier);
  - MongoDB Atlas (not an AWS cost);
  - Amazon Cognito and the `infra-live-identity` stack (the note under "Grand Total"; `docs/cognito-auth-plan.md` section 11).
  - Security Hub and AWS Config (stg and prod; in the `infra-live-identity` stack, `compliance.tf`): about $45–135 a month in stg, driven by Config recording each nightly rebuild of this doc's resources, and $20–55 in prod; `docs/cognito-auth-plan.md` 11.3, "Compliance evidence".
