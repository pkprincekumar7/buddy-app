# Multi-Region Edge Routing — Design & Implementation

This document is the single source of truth for the multi-region deployment architecture.
It covers the rationale, the architecture diagram, and each infra and code change: the ones
built, and the MongoDB Atlas Global Cluster work that is still planned.

---

## Background & Decision Trail

### Decision: stg and prod run in ap-south-1 only until the Global Cluster (DEC-01)

prod's database is one Atlas cluster in ap-south-1 (M10, DB-01). A request served from eu-west-1
or us-east-1 would make several round trips to it, about 120–250 ms each, and the three regions
would share M10's connection budget. So **prod is served from ap-south-1 alone**. stg has the
same shape, an M10 in ap-south-1 reached through PrivateLink (DEC-02), so it is served the same
way (`shared/routing.json` `served_from: {"stg": "ap-south-1", "prod": "ap-south-1"}`).
For each, the edge routes every location there, ap-south-1's workers handle every location, and
Terraform refuses the backend in any other region (`aws_region`, edge `backend_regions`). Users
keep their own `location`, so the data stays shard-ready. dev and sbx keep the three-region
routing, which keeps the multi-region stacks and pipelines exercised. When the Global Cluster
arrives (DB-01 Stage 2), remove stg and prod from `served_from`, apply their other regions, and
the routing map takes over.

The Claude skills (`.claude/skills/`) repeat this decision: `new-environment` (an environment in
`served_from` gets `ap-south-1` only), `rotate-secret` (stg's and prod's secrets are in
`ap-south-1` only) and `add-backend-service` (collections for the Global Cluster, in
`backend/tools/atlas_zone_ranges.py`). `scripts/check-skill-paths.py` checks only that the files
they name exist, not what they say, so when `served_from` or this decision changes, fix those
skills in the same change.

### Why not API Gateway with a Lambda Authorizer?

#### Architecture difference

This design: `CloudFront → [L@E: JWT + geo-route] → regional ALB → ECS`

API GW alternative: `CloudFront → [L@E: geo-route only] → regional API GW → [Lambda Authorizer: JWT] → ECS`

API GW does not eliminate Lambda@Edge. Something at the CloudFront layer still needs to
select the right regional API GW endpoint. The result is two auth-adjacent functions
instead of one.

#### Pricing

| Item | Lambda@Edge | API Gateway + Lambda Authorizer |
|---|---|---|
| Request cost | $0.60/M | HTTP API: $1.00/M (first 300M), $0.90/M thereafter **per region**; REST API: $3.50/M (first tier), $2.80/M, $2.38/M at higher volumes **per region** |
| Authorizer invocations | n/a | +$0.20/M (standard Lambda invocation price — billed through Lambda, not API GW) |
| Duration cost | $0.00000625125/128MB-sec | Same Lambda pricing, but 3 separate functions across 3 regions |
| Geo-routing | Included (same function) | Still needs a separate L@E — additional cost |
| Regions | 1 function, AWS replicates to all edges | 3 separate deployments (ap-south-1, eu-west-1, us-east-1) |

API GW adds at minimum $1.00/M (HTTP API) or $3.50/M (REST API) per region on top of
CloudFront which is already paid for. Even at the highest-volume REST API tier ($2.38/M),
adding 3 regional deployments plus Lambda Authorizer invocations still exceeds L@E at
$0.60/M. API GW is additive — CloudFront is not replaced, API GW is stacked on top of it.

#### Performance

| Dimension | Lambda@Edge | API Gateway + Lambda Authorizer |
|---|---|---|
| Where validation runs | Nearest CloudFront PoP to the user (100+ globally) | Regional endpoint (3 fixed locations) |
| Added latency | ~2–10 ms at edge | ~5–15 ms at regional API GW + authorizer invocation |
| Cold start | ~1–5 ms (Node.js, small) | ~50–100 ms (500 ms+ if authorizer uses VPC) |
| Result caching | None — every request is validated | Configurable TTL — reduces Lambda invocations but delays token revocation |

Edge validation is always closer to the user than a regional API GW. The caching
argument cuts both ways: it reduces Lambda invocations but means a revoked token stays
valid until TTL expires.

#### Complexity

| Dimension | Lambda@Edge | API Gateway + Lambda Authorizer |
|---|---|---|
| Infrastructure added | 1 Lambda + CloudFront association | 3 API GWs + 3 Lambda Authorizers + IAM per region + separate L@E for geo-routing |
| Terraform | ~50 lines | ~200+ lines across 3 regions + new modules |
| Log aggregation | CloudWatch in whichever region processed the request (can be any of ~20 regions) | Predictable: 3 fixed regions |
| Code changes | One file to update | 3 authorizer functions to keep in sync |

#### Security

| Dimension | Lambda@Edge | API Gateway + Lambda Authorizer |
|---|---|---|
| Where bad requests are blocked | At the nearest edge PoP — never reaches the VPC | At regional API GW — after CloudFront but still reaches the AWS network boundary |
| Token revocation | Immediate (no cache) | Delayed if authorizer caching TTL > 0 |
| Attack traffic | Absorbed at CloudFront + WAF — ALB and ECS never see invalid-JWT traffic | Absorbed at API GW — still consumes API GW and Lambda capacity |

#### When API Gateway Lambda Authorizer would be the right choice

- Already using API GW for other features (request transformation, usage plans, developer
  portal, SDK generation) — authorizer becomes an add-on to an existing investment.
- Need to update authorizer config at runtime without a Terraform apply and CloudFront
  propagation wait.
- Tokens are short-lived (< 5 min) and result caching is acceptable — very high-traffic
  apps where the same token repeats across many requests.

None of these apply to this project. API GW + Lambda Authorizer would cost more, add
latency, double the infrastructure, and still require Lambda@Edge for geo-routing. The
implemented solution — one combined L@E function at `origin-request` (see "Why not two
separate Lambda@Edge functions?" below) — is the minimal correct solution.

---

### Why not CloudFront Functions for JWT auth?

CloudFront Functions run in a sandboxed ES5.1 runtime. RS256 JWT verification requires
`crypto.verify()`, `Buffer`, and RSA-PKCS#1 PEM key parsing — none of which exist in
that runtime. Switching to HS256 (HMAC) would require embedding the shared secret inside
the function code, which is exposed in Terraform state. CloudFront Functions were
evaluated and ruled out for this reason.

### Why not two separate Lambda@Edge functions?

Placing JWT auth at `viewer-request` and geo-routing at `origin-request` would add two
sequential Lambda invocations per request.

**Resolution — one function at `origin-request`:** `jwt-validator-lambda.js.tpl` combines
both concerns into one function, associated at `origin-request` (see
`infra-live-edge/terraform/cloudfront.tf`'s `lambda_function_association`), so each request
costs one Lambda invocation, not two. It has to be `origin-request`: at `viewer-request`
CloudFront silently ignores the function's `request.origin` change, so every `/api/*` call
would go to the bootstrap region whatever the token's `location` (see
`GLOBAL_ROUTING_MONGO.md` §4.1). `origin-request` fires only on a cache miss, which is safe
because the cache is disabled on `/api/*`.

**Architectural constraint:** Enabling a cache
policy on any authenticated endpoint in the future would bypass this Lambda entirely for
cached responses. This is a hard rule: all `/api/*` behaviours must keep
`cache_policy_id = local.cache_policy_disabled`.

### Why JWT `location` claim for routing instead of IP geo?

Pure IP geo routing (CloudFront-Viewer-Country) routes based on where the user
currently is, not where their data lives. A user registered in India (data in Atlas APAC
zone, `location=in`) travelling to the UK would be routed to eu-west-1, causing every
MongoDB read to cross regions (~150–200 ms penalty). The JWT access token already
carries a `location` claim (set at login from the user's stored `location` field in the
users collection). The combined L@E function decodes the token for auth anyway, so
reading `payload.location` for routing is free. There is no IP-geo fallback in the
implementation (see Change 1 and the "Fallback behaviour" note below) — `login`/
`google`/`health` always land on the static bootstrap origin unchanged, while `register`/
`refresh`/`logout` use a session-cookie or client-header location *hint* instead of IP geo.

---

## Updated Architecture

```
                              Users (global)
                                    │
                          ┌─────────▼──────────┐
                          │     Route 53        │
                          │      (DNS)          │
                          └─────────┬──────────┘
                                    │ HTTPS
                          ┌─────────▼──────────┐
                          │     CloudFront      │
                          │  + WAF WebACL       │
                          │  (us-east-1/global) │
                          └──────┬─────────┬───┘
                       /api/*    │         │   /*
                  ┌──────────────┘         └──────────────────────┐
                  │                                                 │
                  ▼                                                 ▼
        ┌───────────────────────────────┐    ┌─────────────────────────┐
        │       Lambda@Edge             │    │  S3 — frontend assets   │
        │  origin-request (single fn)   │    │  (us-east-1)            │
        │                               │    │  OAC — no public access │
        │  Bypass paths (login/google/  │    └─────────────────────────┘
        │  health): pass through        │
        │  unchanged — no auth, no      │
        │  routing                      │
        │                               │
        │  Refresh/logout/register:     │
        │    • best-effort location     │
        │      HINT from an existing    │
        │      cookie/Bearer token, or  │
        │      (register only)          │
        │      X-Client-Location header │
        │    • never blocks; no hint    │
        │      → falls through to the   │
        │      static bootstrap origin  │
        │                               │
        │  All other /api/*:            │
        │    • extract access_token     │
        │      cookie / Bearer header   │
        │    • verify RS256 sig + exp   │
        │    • 401 on failure           │
        │    • resolve payload.location │
        │      → regional ALB           │
        │    • 503 if location unmapped │
        │      or region undeployed     │
        │      (no default fallback)    │
        │    • attach X-Origin-Verify   │
        │      header to the ALB origin │
        └───────────────┬───────────────┘
                        │ HTTPS/443 to region-specific ALB
                        ▼

── Backend VPC layout (ECS in private subnets, NAT Gateway for egress) ──

╔═══════════════════════════╦═══════════════════════════╦═══════════════════════════╗
║   ap-south-1              ║   eu-west-1               ║   us-east-1               ║
║   (Mumbai)                ║   (Ireland)               ║   (N. Virginia)           ║
║   3 AZs · 5 VPC endpoints ║   3 AZs · 5 VPC endpoints ║   3 AZs · 5 VPC endpoints ║
║   + 1 Atlas PrivateLink   ║   + 1 Atlas PrivateLink   ║   + 1 Atlas PrivateLink   ║
╠═══════════════════════════╬═══════════════════════════╬═══════════════════════════╣
║ VPC                       ║ VPC                       ║ VPC                       ║
║  [public subnet]          ║  [public subnet]          ║  [public subnet]          ║
║  ALB (HTTPS/443)          ║  ALB (HTTPS/443)          ║  ALB (HTTPS/443)          ║
║  NAT Gateway × 3          ║  NAT Gateway × 3          ║  NAT Gateway × 3          ║
║  [private subnet]         ║  [private subnet]         ║  [private subnet]         ║
║  ECS Fargate (API+worker) ║  ECS Fargate (API+worker) ║  ECS Fargate (API+worker) ║
║  Redis (in-VPC)           ║  Redis (in-VPC)           ║  Redis (in-VPC)           ║
║  VPC Interface Endpoints  ║  VPC Interface Endpoints  ║  VPC Interface Endpoints  ║
║  (ECR, SM, CW, X-Ray)     ║  (ECR, SM, CW, X-Ray)     ║  (ECR, SM, CW, X-Ray)     ║
║  Atlas PrivateLink EP     ║  Atlas PrivateLink EP     ║  Atlas PrivateLink EP     ║
╚═══════════════════════════╩═══════════════════════════╩═══════════════════════════╝

  AWS service traffic (ECR image pull, Secrets Manager, CloudWatch, X-Ray):
    ECS ──VPC Interface Endpoint──▶ AWS backbone (never leaves VPC)

  External internet traffic (LLM API calls — OpenAI, Anthropic, Gemini):
    ECS ──NAT Gateway──▶ internet

  MongoDB traffic:
    ECS ──Atlas PrivateLink──▶ Atlas backbone (never traverses public internet or NAT)

         │PrivateLink       │PrivateLink       │PrivateLink
         ▼                  ▼                  ▼
┌────────────────────────────────────────────────────────┐
│             MongoDB Atlas — Global Cluster             │
│   sharded by `location` field · zone-aware routing     │
├──────────────────┬──────────────────┬──────────────────┤
│   Zone: APAC     │    Zone: EU      │  Zone: Americas  │
│  (ap-south-1)    │  (eu-west-1)     │  (us-east-1)     │
│  location: in    │  location: eu    │  location: us    │
│  location: apac  │  location: me    │  location: br    │
├──────────────────┴──────────────────┴──────────────────┤
│         cross-zone replication (Atlas managed)         │
└────────────────────────────────────────────────────────┘

  cn / ru: excluded, not assigned to any zone — see the Location → ALB region
  mapping table below (same exclusion enforced at the edge, for the same reason).
```

The backend side of this diagram is live: all three regions (ap-south-1, eu-west-1,
us-east-1) run behind the shared CloudFront distribution in dev and sbx; stg and prod are
served from ap-south-1 only (see the Decision above). The **database** side is the target
state, still planned. Each environment has its own single-region Atlas cluster in ap-south-1:
stg and prod an M10 each, served from ap-south-1 only and reached through PrivateLink
(`infra-live-backend/terraform/atlas.tf`, DEC-01, DEC-02); dev and sbx an M0 each, reached
from all three regions through their NAT gateways. The MongoDB Atlas Global Cluster box is planned: see
Change 10d for what it needs and the Deployment Order for the sequence.

**TLS chain:**
```
Browser ──HTTPS──▶ CloudFront ──[L@E origin-request: JWT auth + geo-route]──▶ ALB (443) ──HTTP/8000──▶ ECS task
         (us-east-1 ACM cert)                                                  (region ACM cert)
```

**Location → ALB region mapping (as implemented in `jwt-validator-lambda.js.tpl`'s
`LOCATION_TO_REGION`):**

| JWT `location` value | Routed to ALB region |
|---|---|
| `in` | ap-south-1 |
| `apac` | ap-south-1 |
| `me` | ap-south-1 |
| `eu` | eu-west-1 |
| `us` | us-east-1 |
| `br` | us-east-1 |
| `cn` | **not routed — 503** (China needs AWS's separate China partition, unreachable from this infrastructure) |
| `ru` | **not routed — 503** (serving Russia from a commercial region carries OFAC/EAR export-control exposure this business has decided not to take on) |
| any other unmapped location, or a region not deployed | **not routed — 503** (no default-region fallback; see below) |

Two choices in this table are worth calling out explicitly: `me` (Middle East) is grouped
with `ap-south-1`, not `eu-west-1`; and `cn`/`ru` are deliberately excluded rather than
mapped anywhere — both are compliance decisions made in the code, not omissions.

**Fallback behaviour — no IP-geo routing exists.** The implementation does **not** use
`CloudFront-Viewer-Country` or any country-to-region map. Instead:
- `PURE_BYPASS_PATHS` (login, google, health) and any authenticated `/api/*` request
  whose location is unmapped or undeployed never get `request.origin` rewritten by the
  Lambda at all — they fall through to the CloudFront distribution's own statically
  configured origin, `local.bootstrap_region`: the `bootstrap_region` workflow input
  (`TF_VAR_bootstrap_region`) when it names a region (it must be in `backend_regions`), or
  the first region in `backend_regions` when it's `auto`, the default; see
  `infra-live-edge/terraform/variables.tf` and `cloudfront.tf`.
  An authenticated request with an unmapped/undeployed location gets a 503 instead of
  silently landing on the bootstrap region — the bootstrap-region fallback only applies
  to unauthenticated bypass paths.
- `LOCATION_AWARE_PUBLIC_PATHS` (refresh, logout) and `register` use a **session hint**
  instead: if an existing `access_token`/`refresh_token` cookie or `Authorization: Bearer`
  header carries a valid signature (expiry ignored — staleness doesn't matter for a
  routing hint), its `location` claim is used to pick the ALB, even though an expired
  token authenticates nothing. `register` additionally falls back to a
  client-supplied `X-Client-Location` header. No hint found → same bootstrap-region
  fallback as above, never blocked.

---

## Deployment Order

The regions' backends and the edge are built. Each region's `infra-live-backend` apply
publishes its ALB FQDN to SSM, and `infra-live-edge` runs last, once every region in
`backend_regions` has published: its `data.aws_ssm_parameter` reads fail at plan time if any
parameter is missing.

The Global Cluster for stg and prod (Change 10d, planned) goes in this order:

```
Step 0 — Choose and approve the tier (M30 or larger)        ← not started
         Today each environment has its own single-region cluster in ap-south-1, made by
         hand (dev, sbx: M0; stg, prod: M10). A cost decision, not a config toggle.

Step 1 — Create the Global Cluster                          ← blocked on Step 0
         GEOSHARDED, one zone per backend region (ap-south-1, eu-west-1, us-east-1), in the
         environment's Atlas project. Whether by hand or in Terraform is open (Change 10d).

Step 2 — Remove the environment from served_from (shared/routing.json, DEC-01) and
         apply terraform-live-backend in each region, ap-south-1 first
         atlas.tf makes each region's PrivateLink endpoint end to end in the same run.

Step 3 — Give each region's services their private connection strings
         (region-level MONGODB_URIS, planned), then restart-live-backend (service = all)
         in each region.

Step 4 — terraform-live-edge with all three regions in backend_regions
```

---

## Changes

> **Status: items 1–9 are built; the sections below describe the implementation.** The
> design generalizes to any number of regions via `var.backend_regions` (not three hardcoded
> ALB variables), fails closed with a 503 on an unmapped/undeployed location instead of
> defaulting to a region, adds an `X-Origin-Verify` shared-secret header, and runs the
> Lambda at `origin-request` (see "Why not two separate Lambda@Edge functions?" above).
> Change 10's backend regions are built; its MongoDB Atlas Global Cluster (Change 10d) is
> planned and not started.

### 1. `infra-live-edge/functions/jwt-validator-lambda.js.tpl`

`jwt-validator-lambda.js.tpl` combines JWT auth + geo-routing in one `origin-request`
function:

- **Per-region map, not three hardcoded variables.** `REGIONAL_ALB_FQDNS` is built from a
  `regional_alb_fqdns` map template variable (one entry per region in
  `var.backend_regions`). This is what lets the edge module support 1, 2, or 3 deployed
  backend regions without a code change.
- **Three path classes, not "public vs. authenticated."** `PURE_BYPASS_PATHS` (login,
  google, health) always pass through unchanged — no auth, no routing.
  `LOCATION_AWARE_PUBLIC_PATHS` (refresh, logout) and `REGISTER_PATH` (register) use a
  best-effort **location hint** from an existing session cookie or `Authorization: Bearer`
  token (expiry ignored — a stale-but-validly-signed token is still a trustworthy routing
  hint even though, once expired, it can't authenticate anything); `register` additionally falls
  back to a client-supplied `X-Client-Location` header. None of these three ever block the
  request — no hint found just leaves `request.origin` untouched. Every other `/api/*`
  path requires a valid, unexpired token or gets a 401.
- **No IP-geo fallback exists.** There is no `CloudFront-Viewer-Country` read and no
  `COUNTRY_TO_REGION` map anywhere in the function. The "fallback" for bypass/no-hint
  cases is simply not rewriting `request.origin`, which leaves it at whatever the
  CloudFront distribution's own `alb-backend` origin is statically configured to (see
  Change 4 below) — `var.bootstrap_region`, or `var.backend_regions[0]` when it's `auto`.
- **Fails closed, no default region.** An authenticated request whose `location` claim
  isn't in `LOCATION_TO_REGION`, or whose mapped region isn't in `REGIONAL_ALB_FQDNS`
  (not deployed), gets a 503 with an explanatory message — never a silent
  default-region guess. See the location-mapping table above for exactly which
  locations map where (notably: `cn`/`ru` are deliberately excluded, not defaulted).
- **`X-Origin-Verify` header.** Every resolved origin keeps the `customHeaders` of the
  distribution's `alb-backend` origin, which carry a shared secret (`ORIGIN_VERIFY_SECRET`,
  from the GitHub Environment Secret of that name — same value on both `infra-live-edge`
  and `infra-live-backend`). The Lambda copies the header from `request.origin`; the
  secret is not a template variable and isn't in the function code (EDGE-02). The backend ALB has a listener rule that 403s any request
  missing or mismatching this header, so traffic reaching the ALB via CloudFront's shared
  IP range but *not* through this app's own distribution (and therefore never through this
  Lambda's JWT check) is rejected before it reaches ECS.
- **Mobile support.** Bearer-token extraction is checked identically to the cookie path
  throughout — the mobile app has no cookie jar, so it sends its access/refresh token as
  `Authorization: Bearer` instead. The `setOrigin()` helper also rewrites the `Host`
  header to the chosen ALB: in an `origin-request` event `Host` still holds the
  distribution's configured origin (the bootstrap region's ALB) and isn't updated when
  `request.origin` changes, so without the rewrite the selected ALB gets the wrong `Host`
  (and TLS SNI) and the request fails.

---

### 2. `infra-live-edge/terraform/lambda_edge.tf`

Resources are updated in place rather than renamed (Lambda@Edge can't be destroyed while
CloudFront replicas exist). The `archive_file` source points at `jwt-validator-lambda.js.tpl`
(see Change 1) and its template variables are `jwt_public_keys`, `regional_alb_fqdns` (a
map, not three scalars), `location_to_region`, `jwt_issuer` and `jwt_audience`. The
origin-verify secret is not a template variable (EDGE-02): the function copies the header
from the origin config instead. The stack holds `aws_iam_role`,
`aws_iam_role_policy_attachment`, `aws_lambda_function`, and `time_sleep`. The CloudFront
`lambda_function_association` (Change 4) points at
`aws_lambda_function.jwt_validator.qualified_arn`.

---

### 3. `infra-live-edge/terraform/ssm_read.tf` — generalized to N regions

The file is a single `for_each` block, not three named data sources:

```hcl
data "aws_ssm_parameter" "alb_internal_fqdn" {
  for_each = toset(var.backend_regions)
  name     = "/${var.app_name}/${var.environment}/backend/${each.key}/alb_internal_fqdn"
}

locals {
  regional_alb_fqdns = { for region, param in data.aws_ssm_parameter.alb_internal_fqdn : region => param.value }
}
```

This reads exactly one SSM parameter per region in `var.backend_regions` — whatever that
list contains, not a fixed three. The `regional_alb_fqdns` local feeds directly
into the Lambda template variable of the same name (Change 1/2).

---

### 4. `infra-live-edge/terraform/cloudfront.tf` — the Lambda at `origin-request`

`lambda_function_association.event_type` is `"origin-request"` (see "Why not two separate
Lambda@Edge functions?" above for the rationale). The `alb-backend` origin's `domain_name`
references `local.regional_alb_fqdns[local.bootstrap_region]` (`var.bootstrap_region`, or
`var.backend_regions[0]` when it's `auto`): the declared origin only matters as a static
fallback, with the Lambda dynamically overriding it per request. There is one `alb-backend`
origin, not one per region.

---

### 5. `infra-live-edge/terraform/variables.tf`

Backend regions are `backend_regions` (plural, a validated list — `length > 0` and every
entry one of `shared/routing.json`'s regions); there is no singular `backend_region`.

---

### 6. `.github/workflows/terraform-live-edge.yml` — generalized

`backend_regions` is a workflow input, a comma-separated list such as
`ap-south-1,eu-west-1` (turned into a JSON array, see Change 7), threaded through
`run-name`, the `env` block (`TF_VAR_backend_regions`), the SSM verification step (loops
over `jq -r '.[]'` on the JSON array, one `check_ssm` call per region), and the plan/destroy
summary and artifact-name strings. It verifies and reflects whichever regions are involved,
and scales to any subset of the three regions, not just "all three."

---

### 7. `.github/workflows/terraform-live-all.yml` — flexible region selection

Regions are the same `backend_regions` input, `fromJson()`'d where a matrix over regions is
needed (backend apply/destroy jobs). Every
region input is free text, a comma-separated list such as `ap-south-1,eu-west-1` (callers may
pass a JSON array), checked against `shared/routing.json`'s regions and turned into a JSON
array by the workflow's first job (production-readiness review, TF-01). There's no list of
region combinations to keep. The
sequencing constraint (can't bootstrap all regions in one `terraform-live-all` run before each
backend region's SSM parameter exists) holds.

---

### 8. `infra-live-edge/terraform/tfvars/` — no region configuration

No tfvars file carries region configuration —
`backend_regions` is supplied entirely via the workflow input (`TF_VAR_backend_regions`),
not any tfvars file.

---

### 9. Backend — the `location` claim

The JWT `location` claim is present in every access and refresh token. From
`TokenIssuer.issue()` in `backend/auth/app/tokens.py`:

```python
base = {"sub": user_id, "location": location, "iat": now, "iat_ms": now_ms}
access = self._encode(
    {**base, "type": "access", "role": role, "exp": now + self.access_minutes * 60}
)
```

The `location` value is the account's `location` field in auth's `auth` collection, which is
written at registration time from `resolve_region()` in `backend/auth/countries.py`.
The edge routing needs nothing else from the backend.

---

### 10. `infra-live-backend/` — the three regions

The backend module is region-agnostic (`var.aws_region`) and runs in all three regions in
dev and sbx (stg and prod: ap-south-1 only, see the Decision above). It publishes
`alb_internal_fqdn` to SSM at `/{app_name}/{environment}/backend/{aws_region}/alb_internal_fqdn`
(`infra-live-backend/terraform/ssm_write.tf`). The region parts below are built; the Global
Cluster is planned (d):

**a. `infra-live-backend/terraform/variables.tf`**: the `aws_region` validation allows every
region in `shared/routing.json`, and its description documents the per-region-stack design:
```hcl
validation {
  condition     = contains(keys(jsondecode(file("${path.module}/../../shared/routing.json")).regions), var.aws_region)
  error_message = "aws_region must be one of shared/routing.json's regions: ..."
}
```

Atlas needs no extra variable per region: `atlas_project_id` (from the `ATLAS_PROJECT_ID`
environment variable) turns on `atlas.tf` in whichever region the stack is applied.

**b. `.github/workflows/terraform-live-backend.yml`**:

**b1.** `aws_region` is a free-text input checked against `shared/routing.json`'s regions
(TF-01, see Change 7), so every region there is accepted.

**b2. Per-region certificates and buckets** (TF-01): three GitHub environment variables
hold JSON maps keyed by region: `ACM_CERTIFICATE_ARNS`, `UPLOADS_BUCKET_NAMES` and
`REGIONAL_LOGGING_BUCKET_NAMES` (see `docs/ci-cd.md`); the "Resolve region-specific values"
step reads the region's entry. A new region is one more key in each map; the workflows
don't change. Provision the region's ACM cert for the internal ALB manually before running
the workflow.

Applying with `aws_region = eu-west-1` or `aws_region = us-east-1` creates the VPC, ALB, ECS
and Redis there and publishes the SSM params.

**d. Atlas Global Cluster** (planned)

> **Starting point:** the clusters themselves aren't in Terraform (only stg's and prod's
> PrivateLink endpoint is, `atlas.tf`). Each environment's cluster is created by hand in its
> own Atlas project, single region, ap-south-1: an **M0 (free tier)** for dev and sbx, an M10
> for stg and prod. dev and sbx stay on M0 by design, so the Global Cluster is for stg and prod.
>
> **Decision (confirmed): Global Cluster, GEOSHARDED, exactly 3 zones.** One Atlas
> Global Cluster, zone-sharded on the `location` field, with zones mapped 1:1 to the
> three backend regions this doc already targets — ap-south-1, eu-west-1, us-east-1 —
> and no others. This is a deliberate cost boundary, not an oversight: both the backend
> ECS footprint and the Atlas zone footprint are capped at these same three regions. A
> broader 8-zone scheme exists elsewhere spanning up to 10 AWS regions (e.g. `apac` →
> ap-southeast-1/ap-northeast-1, `br` → sa-east-1, `me` → me-south-1/me-central-1) — that
> scheme is wider than this 3-region target and needs reconciling separately, outside
> this doc's scope. For this doc's purposes, the backend assigns 6 `location` values
> (`in`/`apac`/`eu`/`me`/`us`/`br` — see `shared/routing.json`; `cn`/`ru` survive only on
> legacy accounts, the countries being blocked at registration), which **collapse into the three zones** in the
> `LOCATION_TO_REGION` map above (APAC/EU/Americas), matching the `REGIONAL_ALB_FQDNS`/
> API-region targets this doc's Lambda@Edge function routes to. **`cn` and `ru` are
> deliberately excluded from both** — the Lambda already fails these closed (503, see the
> Location → ALB region mapping table above), and this Atlas zone design should exclude
> them the same way rather than assign them a zone that the edge layer will never route
> traffic to: sharding `cn`/`ru` user data into a zone no ALB ever serves would mean
> writing data with no corresponding compute path to read it from. If either is added to
> a zone here, add a matching entry to the edge layer's `LOCATION_TO_REGION` at the same
> time — the two must stay in sync. `location` is captured on every token and user record
> (see Change 9), so the remaining reconciliation is infra-only.
>
> **Alternative under consideration: one cluster per region.** Once the Cognito plan
> ([`docs/cognito-auth-plan.md`](cognito-auth-plan.md)) is built, auth's unsharded collections
> (`email_index` and the rest) go, so nothing needs a cross-region query and each region can have
> its own M10 replica set instead (ap-south-1: today's M10 for `in`/`apac`/`me`; eu-west-1 for `eu`;
> us-east-1 for `us`/`br`), from about $200 a month instead of $1,200+. The decision above stands
> until the owner chooses; the comparison and what B changes are in
> [`production-readiness-review.md`](production-readiness-review.md), DB-01, "Option B", and
> [`cognito-auth-plan.md`](cognito-auth-plan.md), 2.3. Under B, the Deployment Order's Steps 0–1
> become "create each region's cluster when its first location opens", and with Step 2 the `eu`,
> `us` and `br` users' documents and uploads written in ap-south-1 while `served_from` was in force
> move to their region: copy first, then pause those locations' writes (or run a final catch-up
> copy) while the edge switches them. Steps 2–4 are otherwise the same.
>
> **Tier: M30 or larger.** Global Clusters need a dedicated tier of M30 or above (DB-01
> Stage 2); M0 has no Global Clusters, sharding or PrivateLink. The size above M30 isn't
> chosen yet: size it from the connection budget (DB-02, TF-03) and get the cost approved:
> that is Step 0 of the Deployment Order.
>
> **Where the cluster is defined is open.** Today's clusters are made by hand, and the Global
> Cluster can be too ([`GLOBAL_ROUTING_MONGO_ATLAS.md`](../GLOBAL_ROUTING_MONGO_ATLAS.md) is that
> runbook). Or Terraform can own it, with a `mongodbatlas_advanced_cluster` (`cluster_type =
> "GEOSHARDED"` from the start, not a `REPLICASET` converted later) and a
> `mongodbatlas_global_cluster_config`. Decide before Step 1.

**PrivateLink per region needs no new code.** MongoDB traffic flows over PrivateLink, not the
NAT gateway, as stg's and prod's already does. `atlas.tf` is region-agnostic: applied in a
region with `atlas_project_id` set, it makes that region's endpoint in one run:

1. `mongodbatlas_privatelink_endpoint.atlas`: Atlas's endpoint service in `var.aws_region`;
2. `aws_vpc_endpoint.atlas`: the interface endpoint in the region's private subnets. Its
   security group, `aws_security_group.atlas_endpoint`, allows TCP **1024–65535** from the
   internal-callers group, because Atlas's endpoint service uses one port per cluster node,
   not 27017;
3. `mongodbatlas_privatelink_endpoint_service.atlas`: Atlas accepts that endpoint.

So adding eu-west-1 and us-east-1 is applying `infra-live-backend` there. There is no separate
Atlas stack or workflow, and no SSM handoff between them.

**Connection strings (planned).** `MONGODB_URIS` (service → its `MONGODB_URI`) is one GitHub
environment secret, so every region gets the same strings. With an endpoint per region, each
region's services use their own endpoint's private connection string, so `MONGODB_URIS` needs
a region level, like the region-keyed maps in b2. That is a change to
`terraform-live-backend.yml` and `scripts/fill-service-secrets.sh`, not written yet.

**Serving from every region.** stg and prod are in `served_from` (DEC-01), and both stacks
enforce it: `infra-live-backend` refuses an apply outside ap-south-1, and `infra-live-edge`
requires `backend_regions` to be ap-south-1 alone (both `variables.tf`). Removing the
environment from `served_from` is what opens the other regions; make that change once the
Global Cluster exists and the region-level connection strings are in place.

---

## Hard Rules (Do Not Break)

1. **All `/api/*` cache behaviours must keep `cache_policy_id = local.cache_policy_disabled`.**
   The JWT/geo-routing Lambda runs at `origin-request`, which fires only on a cache miss — a
   cacheable response would be served to a different, unauthenticated viewer on a later
   cache hit without the Lambda running its check at all. Adding a non-zero
   TTL cache policy to any authenticated endpoint risks exactly that.

2. **Every location's region must actually be deployed.** The Lambda has **no
   default-region fallback**: a location whose mapped region is not in
   `var.backend_regions` produces a 503 (`resolveRegionalOrigin()` throws rather than
   guessing an origin) for every authenticated request from that location — a hard outage
   for those users, not a latency inefficiency.

3. **Location → region is not maintained in the Lambda template.** Its `LOCATION_TO_REGION`
   is rendered from `shared/routing.json` (via `infra-live-edge/terraform/routing.tf`) — the
   same file the backend generates `COUNTRY_TO_REGION`/`resolve_region()` from — so every
   location the backend can assign is in the Lambda's map by construction. See
   `shared/README.md`.

4. **Lambda@Edge must remain in us-east-1.** AWS requires all Lambda@Edge functions to
   be deployed in us-east-1. The `infra-live-edge` Terraform module is pinned
   to us-east-1.

5. **Key rotation works the same in every region.** The function uses a `PUBLIC_KEYS`
   map keyed by `kid`, so a rotation can add a new key alongside the old one, wait out the
   overlap window, then remove the old key.

---

## Checklist for Activating a New Region

When adding a fourth region in future:

- [ ] Provision ACM cert in the new region for the internal ALB subdomain; add its ARN to the
      `ACM_CERTIFICATE_ARNS` GitHub environment variable, and the region's buckets to
      `UPLOADS_BUCKET_NAMES` and `REGIONAL_LOGGING_BUCKET_NAMES` (Change 10 b2)
- [ ] Apply `infra-live-backend` for the new region (VPC, ALB, ECS, Redis, VPC interface
      endpoints and, where `ATLAS_PROJECT_ID` is set, the Atlas PrivateLink endpoint and its
      security group, `atlas.tf`)
- [ ] Where the environment uses the Global Cluster (planned, Change 10d): add a zone for the
      region to the cluster, give the region's services their private connection strings, then
      run `restart-live-backend` (service = all) in the region
- [ ] Add the new region to `var.backend_regions` (a workflow input, not a code change) —
      `infra-live-edge/terraform/ssm_read.tf`'s `for_each` and the Lambda's
      `regional_alb_fqdns` map both pick up the new region automatically; no per-region
      edit to `ssm_read.tf`, `lambda_edge.tf`, or the Lambda template's ALB map is needed
- [ ] Add the region (with its `atlas_zone`) and the locations it should serve to
      `shared/routing.json`, then run `node scripts/sync-routing.mjs` — this one *is* a
      manual edit, since it's a business decision (see Hard Rules 2–3 above), not something
      `var.backend_regions` can infer; the Lambda, CloudFront, WAF, backend and frontends all
      pick it up from that file
- [ ] The new region's SSM check happens automatically — `terraform-live-edge.yml`'s
      "Verify SSM parameters exist and are readable" step loops over whatever
      `backend_regions` JSON array is passed in; no hardcoded per-region check to add
- [ ] Nothing to add to the workflows: their region inputs are free text checked against
      `shared/routing.json`, and Terraform's region validations read the same file (TF-01)
- [ ] Apply `infra-live-edge`
