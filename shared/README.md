# `shared/routing.json` — country → location → region

The **single source of truth** for where every user is served from and (once each region has its
own Atlas cluster, `GLOBAL_ROUTING_MONGO.md` 9) where their data is stored. Edit only this file; everything else is derived from it.

```bash
node scripts/sync-routing.mjs          # regenerate the code copies after editing
node scripts/sync-routing.mjs --check  # what CI runs — fails if a copy is stale
```

## What it contains

| Key | Meaning |
|---|---|
| `regions` | AWS region → the `locations` it serves (and whose data its Atlas cluster holds). Each location belongs to exactly one region |
| `countries` | Every country/territory a user can register from: ISO-3166-1 alpha-2 `code`, display `label`, assigned `location` |
| `blocked_countries` | Never served — not offered, refused at registration, geo-blocked at the WAF |
| `served_from` | Environment → the one region that serves **every** location there, e.g. `{"prod": "ap-south-1"}` (DEC-01). The edge routes every location to it, its workers handle every location, and Terraform refuses that environment's backend in any other region. Accounts keep their own `location`, so their data can move to their own region's cluster later. Environments not listed route by `regions` |

The script validates the file before generating anything: well-formed and unique codes, every
country's location belongs to a region, every location has at least one country, no country is
both mapped and blocked, and labels are safe to embed in code.

## Who uses it

| Consumer | How | Uses |
|---|---|---|
| `backend/common/regions_data.py` | **Generated** (committed) | Region → locations and `served_from`, for the services' workers, relays and token checks (`common/regions.py`) |
| `backend/users/app/countries_data.py` | **Generated** (committed) | Country → location and the blocked list, for the first-run step in the users service (`users/app/countries.py`) |
| `frontend/src/lib/countries.ts`, `frontend-app/src/lib/countries.ts` | **Generated** (committed) | Country selector |
| `frontend/src/lib/locationHint.ts`, `frontend-app/src/lib/locationHint.ts` | **Generated** (committed) | The location hint before sign-in |
| `frontend/src/lib/timeZoneCountry.ts`, `frontend-app/src/lib/timeZoneCountry.ts` | **Generated** (committed), from `shared/time-zones.json` too | Time zone → country, for the served countries only: the sign-in screen's guess (`lib/countryGuess.ts`, `docs/cognito-auth-plan.md` 4.1) |
| `infra-live-edge/terraform/routing.tf` | **Read directly** (`jsondecode(file(...))`) | Lambda@Edge API routing, WAF geo-block list |

Generated files are committed (not built on the fly) because the web frontend's Docker build
and the mobile app's Metro bundler can only see their own folders. Don't edit them by hand — the
next sync overwrites them and CI rejects a mismatch.

## `shared/time-zones.json` — time zone → country

The IANA time zone database's `zone.tab` (every zone with its country, ISO-3166-1 alpha-2), under
`zones`, and under `aliases` the old names browsers still report (`Asia/Calcutta`, `Europe/Kiev`,
`America/Buenos_Aires`): the database's backward links, each kept only where it names one
country. `source` says which release. The sync script checks every name and code and writes the
served countries' zones into both apps; a zone of a blocked country guesses nothing. To update it
after a new tz release, rebuild both tables from that release's `zone.tab` and `backward` files,
then run the sync.

## Grouping rules

| Location | Region | Covers |
|---|---|---|
| `eu` | eu-west-1 | Europe (EU/EEA, UK, CH, Balkans, UA, TR, microstates); all of Africa except Egypt; Caucasus & Central Asia; EU outermost regions |
| `me` | ap-south-1 | Middle East, incl. Egypt |
| `in` | ap-south-1 | India |
| `apac` | ap-south-1 | Rest of South Asia, East & Southeast Asia, Oceania |
| `us` | us-east-1 | North & Central America, Caribbean, US territories |
| `br` | us-east-1 | South America |

- **Territories follow their sovereign's data-protection law, not geography.** EU outermost
  regions (Guadeloupe, Martinique, French Guiana, Réunion, Mayotte, Saint Martin) are EU territory
  where GDPR applies → `eu`. US territories (Puerto Rico, Guam, USVI, American Samoa, Northern
  Mariana Islands) → `us`. Non-EU overseas territories (e.g. French Polynesia, Aruba) follow
  geography.
- **Sub-Saharan Africa → `eu`** for cross-border-transfer-law reasons as much as latency:
  Nigeria's NDPA, South Africa's POPIA, Kenya's DPA and similar laws are GDPR-modelled and
  reference GDPR-style adequacy, making eu-west-1 the more defensible destination than ap-south-1
  or us-east-1. Not a substitute for a privacy-law review before launching in a market.
- **Caucasus & Central Asia → `eu`.** Georgia/Armenia/Azerbaijan are close to Europe with
  GDPR-style laws; Central Asian traffic largely routes via Europe anyway.
- **South Asia outside India (PK, BD, NP, LK, BT, MV, AF) → `apac`, not `in`** — same physical
  region (ap-south-1), but non-Indian accounts are never labelled with the `in` location value.
- **Blocked: `BY CN CU IR KP RU SY`.** China legitimately requires AWS's separate China
  partition (a different account/infrastructure). The rest are under comprehensive sanctions —
  export-control (OFAC/EAR) exposure this business has decided not to take on. Legacy accounts
  that already carry `location: "cn"`/`"ru"` get a 503 at the edge (no region serves them).
- **Coverage:** all 249 ISO-3166-1 codes are accounted for — mapped, blocked, or one of six with
  no permanent population and deliberately absent (AQ, BV, GS, HM, TF, UM) — plus `XK` (Kosovo,
  user-assigned but widely used). The backend rejects any other code (422) instead of defaulting.

These groupings are engineering defaults, not legal advice.

## Changing it

| Change | Steps |
|---|---|
| Add/move a country | Edit `countries`, run the sync, commit. Deploy backend + frontends together. **Existing accounts keep their location** — moving them is a data migration (their documents change region's cluster) |
| Add a region, or bring one to an environment | Its entry in `regions`, run the sync; then each environment applies its identity stack and the full stack, one region at a time: [docs/regions.md](../docs/regions.md) |
| New location on an existing region | Add it to that region's `locations` and assign countries to it; sync; apply the region's identity stack, then the full stack ([docs/regions.md](../docs/regions.md)); its data goes in that region's cluster with no Atlas change |
| New AWS region | Add it under `regions`; sync, commit; make its Atlas cluster and its `MONGODB_URIS` entry (`GLOBAL_ROUTING_MONGO_ATLAS.md`); deploy the backend there; add it to the edge's `backend_regions` (the bootstrap region for login is the edge workflow's `bootstrap_region` input; `auto` = first of `backend_regions`, a named region must be in `backend_regions`) |
| Block/unblock a country | Edit `blocked_countries` (and remove/add it in `countries`); sync; deploy backend + frontends; apply the edge Terraform (WAF) |

The mobile app's copy only updates when users install a new app release.

The Claude skills (`.claude/skills/`) rely on this file: `new-environment` gives an environment in
`served_from` one region, and the infra checklist matches the workflows' region checks against
it. `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails if `shared/routing.json` moves, but not if its keys change: when
`served_from`, `regions` or `countries` is renamed or reshaped, fix those skills in the same change.

# `shared/service-routes.json` — public API path → service

Which service owns each public API path, in ALB priority order (docs/backend-design.md, 13.1).
Patterns use the ALB's syntax (`*` matches any characters, including `/`); a rule with
`"built": false` is listed but not routed yet.

```bash
node scripts/sync-gateway.mjs          # regenerate the local gateway config after editing
node scripts/sync-gateway.mjs --check  # what CI runs — fails if it's stale, or if a path in
                                       # backend/openapi/*.json reaches the wrong service
```

| Consumer | How | Uses |
|---|---|---|
| `local/gateway/nginx.conf` | **Generated** (committed) | The local gateway (`docker compose up gateway`, port 8088). Any other path gets the ALB's 404, as in AWS |
| `infra-live-backend` ALB rules | **Read directly** (`jsondecode(file(...))`) | Listener rules, one per entry, at its priority |

The script checks priorities (1–49999, unique, ascending), service names, 1–3 paths per rule
(the ALB allows 5 condition values and 2 go to the origin header) and that no pattern repeats.

The `add-backend-service` Claude skill tells people to add a service's routes here, with the same
limits. `scripts/check-skill-paths.py` (`./check.sh scripts`, and in CI) fails if this file moves; if the format or the limits change, fix the skill by hand.

See [`GLOBAL_ROUTING_MONGO.md`](../GLOBAL_ROUTING_MONGO.md) for the end-to-end architecture.
