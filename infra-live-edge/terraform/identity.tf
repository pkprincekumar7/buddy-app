# ---------------------------------------------------------------------------
# The environment's Amazon Cognito user pools, read from infra-live-identity's SSM
# hand-off (docs/cognito-auth-plan.md 6.1, 6.5). A location of shared/routing.json is
# live in an environment once its region's identity stack is applied there (its pools'
# parameters exist), whatever backend_regions or served_from say: regions are added one at a
# time (docs/regions.md). Only the live locations' pools are read; a
# location that isn't live gets `unknown_location` at sign-in, and nobody can have an
# account there yet, since accounts are by invitation into an existing pool.
#
# Used by both Lambda@Edge functions (lambda_edge.tf):
#   - the JWT check (5.2) accepts a token from any of these pools, from one of the
#     pool's app clients, and routes it by its issuer;
#   - the token handler (5.1) signs the web app in to the location's pool with its
#     web client, whose secret it reads from Secrets Manager (us-east-1) at run time.
#
# The pools' signing keys (JWKS) are read here, at plan time, and built into the JWT
# check: Lambda@Edge has no environment variables and a cold start shouldn't wait on a
# fetch. A token signed with a key the function doesn't have (Cognito rotated) makes it
# fetch that pool's JWKS once, so a rotation needs no redeploy.
#
# At least one region's identity stack must be applied before the edge (terraform-live-all
# checks it, and the listing below refuses none).
# ---------------------------------------------------------------------------

locals {
  # location => the region its pool lives in (not served_from: pools stay in their
  # own regions, 2.2).
  identity_pool_regions = merge([
    for region, cfg in local.routing.regions : { for loc in cfg.locations : loc => region }
  ]...)

  identity_prefix = "/${var.app_name}/${var.environment}/identity"

  # The live locations: those whose pool's issuer is in SSM.
  identity_locations = toset([
    for l in keys(local.identity_pool_regions) : l
    if contains(data.aws_ssm_parameters_by_path.identity.names, "${local.identity_prefix}/${l}/issuer")
  ])
}

# Every parameter the identity stacks wrote for this environment (names only; all are
# plain strings): which locations are live.
data "aws_ssm_parameters_by_path" "identity" {
  path            = local.identity_prefix
  recursive       = true
  with_decryption = false

  lifecycle {
    postcondition {
      condition     = anytrue([for l in keys(local.identity_pool_regions) : contains(self.names, "${local.identity_prefix}/${l}/issuer")])
      error_message = "No location is live in ${var.environment}: no identity stack is applied (no ${local.identity_prefix}/<location>/issuer parameter). Apply infra-live-identity in at least one region first (docs/regions.md)."
    }
  }
}

data "aws_ssm_parameter" "identity_issuer" {
  for_each = local.identity_locations
  name     = "/${var.app_name}/${var.environment}/identity/${each.key}/issuer"
}

data "aws_ssm_parameter" "identity_client_ids" {
  for_each = local.identity_locations
  name     = "/${var.app_name}/${var.environment}/identity/${each.key}/client_ids"
}

data "aws_ssm_parameter" "identity_domain" {
  for_each = local.identity_locations
  name     = "/${var.app_name}/${var.environment}/identity/${each.key}/domain"
}

# Each pool's public signing keys (https://cognito-idp.<region>.amazonaws.com/<pool>/.well-known/jwks.json).
data "http" "identity_jwks" {
  for_each = local.identity_locations
  url      = "${data.aws_ssm_parameter.identity_issuer[each.key].insecure_value}/.well-known/jwks.json"

  request_headers = { Accept = "application/json" }

  lifecycle {
    postcondition {
      condition     = self.status_code == 200 && length(try(jsondecode(self.response_body).keys, [])) > 0
      error_message = "The ${each.key} pool's JWKS (${self.url}) didn't answer 200 with at least one key: is infra-live-identity applied in ${local.identity_pool_regions[each.key]}?"
    }
  }
}

locals {
  identity_client_ids = { for l in local.identity_locations : l => jsondecode(data.aws_ssm_parameter.identity_client_ids[l].insecure_value) }

  # For the JWT check: location => its issuer, its app clients and its keys (only the
  # fields the function reads).
  identity_jwt_pools = {
    for l in local.identity_locations : l => {
      issuer     = data.aws_ssm_parameter.identity_issuer[l].insecure_value
      client_ids = sort(values(local.identity_client_ids[l]))
      keys = [
        for k in jsondecode(data.http.identity_jwks[l].response_body).keys :
        { kid = k.kid, kty = k.kty, n = k.n, e = k.e, alg = try(k.alg, "RS256"), use = try(k.use, "sig") }
      ]
    }
  }

  # For the token handler: location => its managed login domain, its pool's region, its
  # web client and where that client's secret is. A location without a web client has
  # no entry (the web app can't sign in there).
  identity_web_pools = {
    for l in local.identity_locations : l => {
      domain      = data.aws_ssm_parameter.identity_domain[l].insecure_value
      region      = local.identity_pool_regions[l]
      client_id   = local.identity_client_ids[l]["web"]
      secret_name = "${var.app_name}/${var.environment}/identity/${l}/web-client-secret"
    } if contains(keys(local.identity_client_ids[l]), "web")
  }
}
