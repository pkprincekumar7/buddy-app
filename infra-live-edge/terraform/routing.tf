# ---------------------------------------------------------------------------
# Routing data — read from the repo-wide single source of truth,
# shared/routing.json (country → location → AWS region; see
# shared/README.md). The backend and both frontends get generated copies of the
# same file (scripts/sync-routing.mjs); Terraform reads it directly, so the
# Lambda@Edge routing and the WAF geo-block can
# never drift from what the backend assigns at registration.
# ---------------------------------------------------------------------------

locals {
  routing = jsondecode(file("${path.module}/../../shared/routing.json"))

  # location => AWS region, e.g. { eu = "eu-west-1", in = "ap-south-1", ... }.
  # Used by the Lambda@Edge to route API calls by the token's location claim.
  # Locations not in the file (legacy cn/ru accounts) have no entry: the
  # Lambda answers 503.
  # An environment in served_from (stg and prod until their other regions' Atlas
  # clusters are made, DEC-01) routes every location to its one region instead.
  served_from = lookup(lookup(local.routing, "served_from", {}), var.environment, null)
  location_to_region = merge([
    for region, cfg in local.routing.regions : { for loc in cfg.locations : loc => coalesce(local.served_from, region) }
  ]...)

  # Countries never served — the IP-geolocation half of the block. The backend
  # refuses registration for the same list (self-declared country); this
  # catches a user in a blocked country who picks another one. CN: AWS China
  # partition required; the rest: comprehensive sanctions (OFAC/EAR). Not
  # VPN-proof — IP geolocation never is.
  blocked_country_codes = local.routing.blocked_countries
}
