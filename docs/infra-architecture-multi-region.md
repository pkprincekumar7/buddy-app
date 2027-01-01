# Multi-Region Edge Routing — Design & Implementation

This document is the single source of truth for the multi-region deployment architecture.
It covers the rationale, the architecture diagram, and each infra and code change: the ones
built, and the per-region MongoDB Atlas clusters (one per region, Change 10d), whose code is built
and whose clusters are still to be made.

> **Sign-in moved to Amazon Cognito** ([cognito-auth-plan.md](cognito-auth-plan.md)): phase 2a
> deleted the `auth` service and its JWTs, and phase 2b (built) rebuilt the edge for Cognito. The
> JWT check verifies the access tokens of the environment's pools and routes by the pool (`iss` →
> location → region), and a second Lambda@Edge function, the token handler on `/auth/*`, serves
> the web sign-in (plan 5.1, 5.2, 6.4). The web app moves to the token handler in phase 2c and the
> mobile app to Amplify in 2d, neither built yet. Phases 2a–2d ship together.

---

## Background & Decision Trail

### Decision: stg and prod run in ap-south-1 only until the regional clusters (DEC-01)

prod's database is one Atlas cluster in ap-south-1 (M10, DB-01). A request served from eu-west-1
or us-east-1 would make several round trips to it, about 120–250 ms each, and the three regions
would share M10's connection budget. So **prod is served from ap-south-1 alone**. stg has the
same shape, an M10 in ap-south-1 reached through PrivateLink (DEC-02), so it is served the same
way (`shared/routing.json` `served_from: {"stg": "ap-south-1", "prod": "ap-south-1"}`).
For each, the edge routes every location there, ap-south-1's workers handle every location, and
Terraform refuses the backend in any other region (`aws_region`, edge `backend_regions`). Users
keep their own `location`, so the data stays shard-ready. dev and sbx keep the three-region
routing, which keeps the multi-region stacks and pipelines exercised. When the regional clusters
arrive (DB-01 Stage 2, option B, Change 10d), remove stg and prod from `served_from`, apply their other regions, and
the routing map takes over.

The Claude skills (`.claude/skills/`) repeat this decision: `new-environment` (an environment in
`served_from` gets `ap-south-1` only), `rotate-secret` (stg's and prod's secrets are in
`ap-south-1` only) and `scale-service` (each region's connection budget, `region_capacity`).
`scripts/check-skill-paths.py` checks only that the files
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

**Resolution — one function per path at `origin-request`:** on `/api/*`,
`jwt-validator-lambda.js.tpl` combines both concerns into one function, associated at
`origin-request` (see `infra-live-edge/terraform/cloudfront.tf`'s
`lambda_function_association`), so each API request costs one Lambda invocation, not two. It
has to be `origin-request`: at `viewer-request` CloudFront silently ignores the function's
`request.origin` change, so every `/api/*` call would go to the `alb-backend` origin's region
whatever the token's location (see `GLOBAL_ROUTING_MONGO.md` §4.1). `origin-request` fires
only on a cache miss, which is safe because the cache is disabled on `/api/*`.

Since phase 2b the distribution has a second function, but on another path: the token handler
(`token-handler-lambda.js.tpl`) is the `origin-request` function of the `/auth/*` behaviour,
which serves the web sign-in. No request runs both, so each still costs one invocation.

**Architectural constraint:** Enabling a cache
policy on any authenticated endpoint in the future would bypass this Lambda entirely for
cached responses. This is a hard rule: all `/api/*` behaviours must keep
`cache_policy_id = local.cache_policy_disabled`.

### Why JWT `location` claim for routing instead of IP geo?

Pure IP geo routing (CloudFront-Viewer-Country) routes based on where the user
currently is, not where their data lives. A user registered in India (data in Atlas APAC
zone, `location=in`) travelling to the UK would be routed to eu-west-1, causing every
MongoDB read to cross regions (~150–200 ms penalty).

Before phase 2b the `auth` service's tokens carried a `location` claim, and the function routed
by it. A Cognito access token has no such claim, but it doesn't need one: each location has its
own user pool, so the token's issuer (`iss`) names the location. The function verifies the
token against its issuer's keys anyway, so routing by the issuer is free, and a user can't pick
another location's region without a token from that location's pool. There is no IP-geo
fallback (see Change 1 and the "Fallback behaviour" note below): a request without a valid
token is a 401, never routed, and only `GET /api/health` passes without one.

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
                          └──┬──────┬───────┬──┘
                     /api/*  │      │       │ /*
                  ┌──────────┘      │       └──────────────────────────────────┐
                  │                 └────────────────┐ /auth/*                 │
                  ▼                                  ▼                         ▼
        ┌───────────────────────────────┐ ┌──────────────────────┐ ┌─────────────────────────┐
        │  Lambda@Edge: JWT check       │ │ Lambda@Edge: token   │ │  S3 — frontend assets   │
        │  origin-request               │ │ handler              │ │  (us-east-1)            │
        │                               │ │ origin-request       │ │  OAC — no public access │
        │  GET /api/health: passes      │ │                      │ └─────────────────────────┘
        │  untouched, to the            │ │ GET  /auth/signin    │
        │  alb-backend origin           │ │ GET  /auth/callback  │
        │                               │ │ POST /auth/refresh   │
        │  Every other /api/*:          │ │ POST /auth/signout   │
        │    • cross-site write (Origin │ │ GET  /auth/passkey   │
        │      / Sec-Fetch-Site) → 403  │ │ answers every        │
        │    • token from __Host-access │ │ request itself:      │
        │      cookie / Bearer header   │ │ managed login (code  │
        │    • verify RS256, kid, iss   │ │ + PKCE), the token   │
        │      (one of the pools),      │ │ endpoint, cookies    │
        │      token_use, client_id,    │ │ (plan 5.1)           │
        │      exp → 401 on failure     │ └──────────────────────┘
        │    • iss → location → region  │
        │      → regional ALB           │
        │    • 503 if the region has no │
        │      backend (no default)     │
        │    • keep X-Origin-Verify     │
        │      from the ALB origin      │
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

  External internet traffic (LLM API calls — OpenAI, Anthropic):
    ECS ──NAT Gateway──▶ internet

  MongoDB traffic:
    ECS ──Atlas PrivateLink──▶ Atlas backbone (never traverses public internet or NAT)

         │PrivateLink       │PrivateLink       │PrivateLink
         ▼                  ▼                  ▼
┌──────────────────┐ ┌──────────────────┐ ┌──────────────────┐
│ Atlas M10        │ │ Atlas M10        │ │ Atlas M10        │
│ ap-south-1       │ │ eu-west-1        │ │ us-east-1        │
│ location: in     │ │ location: eu     │ │ location: us     │
│ location: apac   │ │                  │ │ location: br     │
│ location: me     │ │                  │ │                  │
└──────────────────┘ └──────────────────┘ └──────────────────┘
  one replica set per region (option B, decided 2026-12-30, Change 10d);
  a region's services reach only their own region's cluster

  cn / ru: excluded, not assigned to any cluster — see the Location → ALB region
  mapping table below (same exclusion enforced at the edge, for the same reason).
```

The backend side of this diagram is live: all three regions (ap-south-1, eu-west-1,
us-east-1) run behind the shared CloudFront distribution in dev and sbx; stg and prod are
served from ap-south-1 only (see the Decision above). The **database** side is the target
state, still planned. Each environment has its own single-region Atlas cluster in ap-south-1:
stg and prod an M10 each, served from ap-south-1 only and reached through PrivateLink
(`infra-live-backend/terraform/atlas.tf`, DEC-01, DEC-02); dev and sbx an M0 each, reached
from all three regions through their NAT gateways. The three regional clusters' code is built (phase 5
of the Cognito plan) and the clusters are still to be made: see Change 10d for what they need and
the Deployment Order for the sequence.

**TLS chain:**
```
Browser ──HTTPS──▶ CloudFront ──[L@E origin-request: JWT auth + geo-route]──▶ ALB (443) ──HTTP/8000──▶ ECS task
         (us-east-1 ACM cert)                                                  (region ACM cert)
```

**Location → ALB region mapping (as implemented in `jwt-validator-lambda.js.tpl`'s
`LOCATION_TO_REGION`, rendered from `shared/routing.json`; in an environment in `served_from`,
stg and prod today, every location goes to that one region instead):**

| Token's location (its pool) | Routed to ALB region |
|---|---|
| `in` | ap-south-1 |
| `apac` | ap-south-1 |
| `me` | ap-south-1 |
| `eu` | eu-west-1 |
| `us` | us-east-1 |
| `br` | us-east-1 |
| `cn` | **no pool, so no token — 401** (China needs AWS's separate China partition, unreachable from this infrastructure) |
| `ru` | **no pool, so no token — 401** (serving Russia from a commercial region carries OFAC/EAR export-control exposure this business has decided not to take on) |
| a location whose region has no backend in `backend_regions` | **not routed — 503** (no default-region fallback; see below) |

Two choices in this table are worth calling out explicitly: `me` (Middle East) is grouped
with `ap-south-1`, not `eu-west-1`; and `cn`/`ru` are deliberately excluded rather than
mapped anywhere — both are compliance decisions made in the code, not omissions.

**Fallback behaviour — no IP-geo routing exists.** The implementation does **not** use
`CloudFront-Viewer-Country` or any country-to-region map, and since phase 2b it has no
unauthenticated routing either:
- `GET /api/health` is the one path that passes without a token. The function leaves
  `request.origin` alone, so it reaches the distribution's own `alb-backend` origin, the
  region `local.bootstrap_region` names: the `bootstrap_region` workflow input
  (`TF_VAR_bootstrap_region`) when it names a region (it must be in `backend_regions`), or the
  first region in `backend_regions` when it's `auto`, the default (see
  `infra-live-edge/terraform/variables.tf` and `cloudfront.tf`). That is all
  `bootstrap_region` decides now.
- Every other `/api/*` request needs a valid access token or gets a 401; a token whose
  location's region has no backend gets a 503. Nothing falls back to the bootstrap region.
- Before phase 2b, login, Google sign-in, registration, refresh and logout were `/api/*`
  routes that passed without a token, routed by a location hint (an old token or an
  `X-Client-Location` header) or to the bootstrap region. Sign-in, sign-up and refresh now
  happen at Cognito (managed login, through the token handler on `/auth/*` for the web app,
  Amplify for the mobile app), each location's pool in its own region, so the edge has no such
  paths and no hint.

---

## Deployment Order

The regions' backends and the edge are built. Each region's `infra-live-backend` apply
publishes its ALB FQDN to SSM, and `infra-live-edge` runs last, once every region in
`backend_regions` has published: its `data.aws_ssm_parameter` reads fail at plan time if any
parameter is missing.

The regional clusters for stg and prod (Change 10d) go in this order, for stg first, then prod.
Each step is the owner's; the full procedure, with the commands, is the runbook,
[`GLOBAL_ROUTING_MONGO_ATLAS.md`](../GLOBAL_ROUTING_MONGO_ATLAS.md).

```
Step 0 — Check first: regionalized private endpoints, the MongoDB version, the cost
         (two more M10s per environment)

Step 1 — Make the eu-west-1 and us-east-1 M10s in the environment's Atlas project, by hand,
         with one database user per service per region, restricted to its own cluster

Step 2 — Set MONGODB_URIS keyed by region (docs/ci-cd.md): ap-south-1's entry is today's object

Step 3 — Stop the environment (terraform-live-all destroy) with no job or outbox row pending;
         copy the eu, us and br documents and uploads to their regions; check the counts

Step 4 — Remove the environment from served_from (shared/routing.json, DEC-01), sync, commit,
         and apply the whole environment in all three regions (terraform-live-all apply,
         backend_regions ap-south-1,eu-west-1,us-east-1; prod: then promote from stg).
         atlas.tf makes each region's PrivateLink endpoint, the fill step each region's
         secrets, and the edge routes each location to its own region.

Step 5 — Check, then delete the moved documents and uploads from ap-south-1
```

---

## Changes

> **Status: items 1–9 are built; the sections below describe the implementation** (the edge
> as rebuilt for Cognito in phase 2b). The
> design generalizes to any number of regions via `var.backend_regions` (not three hardcoded
> ALB variables), fails closed with a 503 on an undeployed location's region instead of
> defaulting to a region, adds an `X-Origin-Verify` shared-secret header, and runs the
> Lambda at `origin-request` (see "Why not two separate Lambda@Edge functions?" above).
> Change 10's backend regions are built; its per-region Atlas clusters (Change 10d, option B)
> have their code built and are still to be made.

### 1. `infra-live-edge/functions/jwt-validator-lambda.js.tpl`

`jwt-validator-lambda.js.tpl` combines the Cognito token check and geo-routing in one
`origin-request` function (plan 5.2). Its top comment lists the steps; in short:

- **Health passes.** `GET /api/health` goes through untouched, to the `alb-backend` origin
  (the canary's and the load balancers' check). It's the only path without a token: there are
  no bypass paths for sign-in, registration, refresh or logout, since those happen at Cognito.
- **Cross-site writes are refused at the edge.** A `POST`, `PUT`, `PATCH` or `DELETE` whose
  `Origin` isn't the app's (`app_origin`), or that has no `Origin` and a `Sec-Fetch-Site` other
  than `same-origin` or `none`, gets a 403 `{"detail":{"code":"cross_site_request",...}}`, the
  same body as the services' `OriginCheckMiddleware` (`backend/common/origin.py`). A request
  with neither header isn't from a browser page and passes (the mobile app).
- **The token.** From the `__Host-access` cookie (the web app, set by the token handler) or an
  `Authorization: Bearer` header (the mobile app, which has no cookie jar).
- **The rules.** RS256; a `kid`; an `iss` that is one of the environment's pools (one per
  location of `shared/routing.json`, each in its own region); a signature by a key that pool
  publishes; `token_use = access` (an ID token is refused); a `client_id` that is one of that
  pool's app clients (Cognito access tokens have no `aud`); and `exp` not passed, with 30 s of
  leeway for clock skew (the services' `COGNITO_LEEWAY_SECONDS`). Anything else is a 401. These
  are the rules AWS's `aws-jwt-verify` applies, written out with Node's built-in `crypto`, so
  the package has no dependencies: a deliberate change from the plan, which named the library.
- **Keys.** Each pool's JWKS is read by Terraform at plan time and built into the function
  (Change 2). A token with a `kid` the function doesn't have (Cognito rotated its keys) makes it
  fetch that pool's JWKS, at most once a minute per pool with a 1.5 s timeout, and replace that
  pool's keys. A failed fetch is a 503, not a 401, so an outage doesn't sign users out.
- **Routing.** The issuer gives the location, `LOCATION_TO_REGION` (served_from-aware) the
  region, and `REGIONAL_ALB_FQDNS` (one entry per region in `var.backend_regions`) that
  region's ALB. A region with no backend is a 503, never a default region.
- **`X-Origin-Verify` header.** Every resolved origin keeps the `customHeaders` of the
  distribution's `alb-backend` origin, which carry a shared secret (`ORIGIN_VERIFY_SECRET`,
  from the GitHub Environment Secret of that name — same value on both `infra-live-edge`
  and `infra-live-backend`). The Lambda copies the header from `request.origin`; the
  secret is not a template variable and isn't in the function code (EDGE-02). The backend ALB has a listener rule that 403s any request
  missing or mismatching this header, so traffic reaching the ALB via CloudFront's shared
  IP range but *not* through this app's own distribution (and therefore never through this
  Lambda's JWT check) is rejected before it reaches ECS.
- **`Host` rewrite.** The `setOrigin()` helper also rewrites the `Host` header to the chosen
  ALB: in an `origin-request` event `Host` still holds the distribution's configured origin
  (the bootstrap region's ALB) and isn't updated when `request.origin` changes, so without the
  rewrite the selected ALB gets the wrong `Host` (and TLS SNI) and the request fails.

The token handler, `infra-live-edge/functions/token-handler-lambda.js.tpl` (plan 5.1), is the
other function. It answers `GET /auth/signin?location=` (sets a PKCE cookie holding the location,
redirects to that location's managed login), `GET /auth/callback` (checks the state, exchanges
the code with the web client's secret and the PKCE verifier, sets `__Host-access`,
`__Secure-refresh` and `__Host-loc`), `POST /auth/refresh` (`GetTokensFromRefreshToken` on the pool's regional
endpoint) and `POST /auth/signout` (revokes the refresh token at `/oauth2/revoke`, clears the
cookies, 303 to managed login's `/logout`) and `GET /auth/passkey` (redirects to the session's
location's managed login page for adding a passkey, which returns to `/AccountSettings`). It
applies the same cross-site rule. A failed
sign-in redirects to `/?auth_error=` with `cancelled`, `signin_failed` or `unknown_location`.
It reads each web client's secret from Secrets Manager in us-east-1 the first time that
location is used.

---

### 2. `infra-live-edge/terraform/lambda_edge.tf`

Resources are updated in place rather than renamed (Lambda@Edge can't be destroyed while
CloudFront replicas exist). The `jwt_validator` `archive_file` renders
`jwt-validator-lambda.js.tpl` (see Change 1) with four template variables: `pools` (location
→ its issuer, its app clients' IDs and its keys), `regional_alb_fqdns` (a map, not three
scalars), `location_to_region` and `app_origin` (`https://` + the app's domain, the one
`Origin` allowed to write). The `token_handler` `archive_file` renders
`token-handler-lambda.js.tpl` with `pools` (location → its managed login domain, its pool's
region, its web client and the Secrets Manager name of that client's secret) and `app_origin`.
Each function has its own role, `aws_lambda_function` and log groups (`log_retention.tf`); the
token handler's role may read only the `{app}/{env}/identity/*/web-client-secret` secrets in
us-east-1. One `time_sleep` waits for both functions' replicas on destroy.

Neither secret is a template variable (anything rendered is readable with
`lambda:GetFunction`): the JWT check copies X-Origin-Verify from the origin config (EDGE-02),
and the token handler reads the client secrets at run time.

The pools come from `infra-live-edge/terraform/identity.tf`. For every location it reads, from
SSM in us-east-1, the `/{app}/{env}/identity/{location}/issuer`, `client_ids` and `domain`
parameters that `infra-live-identity` writes, and each pool's JWKS with the `hashicorp/http`
provider's `http` data source, at plan time. So `infra-live-identity` must be applied before
the edge, or the edge's plan fails. The edge no longer takes a `jwt_public_keys` variable, and
the `terraform-live-edge` workflow no longer passes `JWT_PUBLIC_KEYS`.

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
`var.backend_regions[0]` when it's `auto`). Only `GET /api/health` reaches it as declared;
the Lambda points every other `/api/*` request at its token's region. There is one
`alb-backend` origin, not one per region.

The `/auth/*` behaviour (phase 2b) runs the token handler at `origin-request`, with caching
off and every viewer header, cookie and query string forwarded (refresh and sign-out read the
cookies, the callback its query string, the cross-site check `Origin` and `Sec-Fetch-Site`).
The function answers every request itself; the behaviour names `s3-frontend` only because a
behaviour must name an origin.

`response_headers.tf` changed with it: the API's CORS allow-headers no longer list
`X-Client-Location`, and the CSP's `form-action` adds every pool's managed login domain
(sign-out's form POST to `/auth/signout` redirects there).

---

### 5. `infra-live-edge/terraform/variables.tf`

Backend regions are `backend_regions` (plural, a validated list — `length > 0` and every
entry one of `shared/routing.json`'s regions); there is no singular `backend_region`.
`bootstrap_region` (`auto` or one of `backend_regions`) only picks which region's ALB is the
`alb-backend` origin, which only `/api/health` reaches. There is no `jwt_public_keys`
variable: the keys come from the pools (Change 2).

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

### 9. Backend — the location of a token

The location comes from the token's issuer: each location has its own Cognito user pool, and
`backend/common/cognito.py` maps the pool's `iss` to its location (`COGNITO_POOLS`, written by
the identity stack). The account's `location` is set when it's invited (`users.invite`), in that
location's pool. The edge routes the same way (Change 1: `iss` → location → region), so the
edge routing needs nothing else from the backend.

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

**d. Per-location storage: one Atlas cluster per region** (decided 2026-12-30; code built in
phase 5 of the Cognito plan, clusters still to be made)

> **Decision (2026-12-30): one cluster per region (option B), in all three regions.**
> ap-south-1 keeps today's M10 for `in`, `apac` and `me`; eu-west-1 gets an M10 for `eu`, and
> us-east-1 one for `us` and `br`, each sized on its own. With the `auth` service and its
> unsharded collections gone (phase 2a), nothing needs a cross-region query, so three replica
> sets do what a Global Cluster would, from about $200 a month instead of $1,200+, with no
> sharding. The reasons are in [`cognito-auth-plan.md`](cognito-auth-plan.md), 2.3, and the
> comparison in [`production-readiness-review.md`](production-readiness-review.md), DB-01,
> "Option B". An Atlas Global Cluster (GEOSHARDED, three zones, M30 or larger) was the earlier
> plan, superseded that day.
>
> **The clusters are made by hand**, as today's are, each in the environment's own Atlas
> project; Terraform makes only each region's PrivateLink endpoint (`atlas.tf`). dev and sbx stay
> on their one M0 in ap-south-1 by design: they hold no real users. `cn` and `ru` get no cluster:
> the edge already fails them closed (no pool, so a 401).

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

**Connection strings (built).** `MONGODB_URIS` is one GitHub environment secret: either service →
its `MONGODB_URI`, used in every region (one cluster), or region → that object, like the
region-keyed maps in b2, so each region's services get their own cluster's private connection
string. `terraform-live-backend.yml` checks the job's region has an entry, and
`scripts/fill-service-secrets.sh` fills each region's secrets from it ([ci-cd.md](ci-cd.md)).

**Each region's own capacity (built).** A region's cluster has its own connection limit, so
`region_capacity` (`infra-live-backend/terraform/capacity.tf`) can set a region's
`mongodb_connection_budget`, `mongodb_max_pool_size` and tiers' `max_capacity` apart from the
environment's; the peak-connections check in `ecs.tf` uses them. One M10 per region fits the
environments' budgets as they are, so no tfvars sets it yet.

**Wrong-region requests (built).** The edge routes by the token's pool, so a request reaches its
location's region. As a backstop, each service outside local dev and `served_from` refuses a
token from a location its region doesn't serve with `403 location_not_served`
(`backend/common/cognito.py`), so nothing is written in the wrong region's cluster.

**Serving from every region.** stg and prod are in `served_from` (DEC-01), and both stacks
enforce it: `infra-live-backend` refuses an apply outside ap-south-1, and `infra-live-edge`
requires `backend_regions` to be ap-south-1 alone (both `variables.tf`). Removing the
environment from `served_from` is what opens the other regions; make that change once the
regional clusters exist, the `eu`, `us` and `br` data has moved, and the region-level
connection strings are in place.

---

## Hard Rules (Do Not Break)

1. **All `/api/*` cache behaviours must keep `cache_policy_id = local.cache_policy_disabled`.**
   The JWT/geo-routing Lambda runs at `origin-request`, which fires only on a cache miss — a
   cacheable response would be served to a different, unauthenticated viewer on a later
   cache hit without the Lambda running its check at all. Adding a non-zero
   TTL cache policy to any authenticated endpoint risks exactly that.

2. **Every location's region must actually be deployed.** The Lambda has **no
   default-region fallback**: a location whose mapped region is not in
   `var.backend_regions` produces a 503 (the function answers it rather than guessing an
   origin) for every authenticated request from that location — a hard outage for those
   users, not a latency inefficiency.

3. **Location → region is not maintained in the Lambda template.** Its `LOCATION_TO_REGION`
   is rendered from `shared/routing.json` (via `infra-live-edge/terraform/routing.tf`) — the
   same file the backend generates `COUNTRY_TO_REGION`/`resolve_region()` from — so every
   location the backend can assign is in the Lambda's map by construction. See
   `shared/README.md`.

4. **Lambda@Edge must remain in us-east-1.** AWS requires all Lambda@Edge functions to
   be deployed in us-east-1. The `infra-live-edge` Terraform module is pinned
   to us-east-1.

5. **Signing keys come from the pools, never by hand.** Each pool's JWKS is read at plan
   time (`identity.tf`), and a token with an unknown `kid` makes the function fetch that
   pool's JWKS again (at most once a minute), so a Cognito key rotation needs no edge apply.
   A new pool (a new location) does: apply `infra-live-identity` first, then the edge, which
   reads its issuer, client IDs and keys.

---

## Checklist for Activating a New Region

When adding a fourth region in future (the per-environment steps, and removing one, are in
[regions.md](regions.md)):

- [ ] Provision ACM cert in the new region for the internal ALB subdomain; add its ARN to the
      `ACM_CERTIFICATE_ARNS` GitHub environment variable, and the region's buckets to
      `UPLOADS_BUCKET_NAMES` and `REGIONAL_LOGGING_BUCKET_NAMES` (Change 10 b2)
- [ ] Apply `infra-live-backend` for the new region (VPC, ALB, ECS, Redis, VPC interface
      endpoints and, where `ATLAS_PROJECT_ID` is set, the Atlas PrivateLink endpoint and its
      security group, `atlas.tf`)
- [ ] Where the environment has regional clusters (Change 10d): create the region's cluster and
      its database users in the environment's Atlas project and add the region's entry to
      `MONGODB_URIS`, before the region's first apply (which fills its secrets from it)
- [ ] Add the new region to `var.backend_regions` (a workflow input, not a code change) —
      `infra-live-edge/terraform/ssm_read.tf`'s `for_each` and the Lambda's
      `regional_alb_fqdns` map both pick up the new region automatically; no per-region
      edit to `ssm_read.tf`, `lambda_edge.tf`, or the Lambda template's ALB map is needed
- [ ] Add the region and the locations it should serve to
      `shared/routing.json`, then run `node scripts/sync-routing.mjs` — this one *is* a
      manual edit, since it's a business decision (see Hard Rules 2–3 above), not something
      `var.backend_regions` can infer; the Lambda, CloudFront, WAF, backend and frontends all
      pick it up from that file
- [ ] Apply `infra-live-identity` for any new location's pool (in its region) before the edge:
      the edge's plan reads every live location's issuer, client IDs, domain and JWKS. The
      steps per environment, adding and removing, are in [regions.md](regions.md)
- [ ] The new region's SSM check happens automatically — `terraform-live-edge.yml`'s
      "Verify SSM parameters exist and are readable" step loops over whatever
      `backend_regions` JSON array is passed in; no hardcoded per-region check to add
- [ ] Nothing to add to the workflows: their region inputs are free text checked against
      `shared/routing.json`, and Terraform's region validations read the same file (TF-01)
- [ ] Apply `infra-live-edge`
