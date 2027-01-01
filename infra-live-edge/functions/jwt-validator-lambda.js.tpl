'use strict'

// Lambda@Edge origin-request: checks the Amazon Cognito access token on every /api/*
// request and routes it to the region that serves the token's location
// (docs/cognito-auth-plan.md 5, 5.2).
//
// It runs on origin-request, not viewer-request: CloudFront ignores a change to
// request.origin made in a viewer-request event, so routing would always land on the
// distribution's own alb-backend origin. /api/* has caching off, so every request
// reaches this event.
//
// For each request:
//   1. GET /api/health passes untouched, to the alb-backend origin (the canary's and
//      the load balancers' check; no session).
//   2. A POST, PUT, PATCH or DELETE that a browser sent from another site is refused
//      (403 cross_site_request): its Origin isn't the app's, or, without Origin, its
//      Sec-Fetch-Site names another site. A request with neither header isn't from a
//      browser page and passes (the mobile app). The same rule as each service's
//      OriginCheckMiddleware (backend/common/origin.py), plan 5.1.
//   3. The token comes from the __Host-access cookie (the web app, set by the token
//      handler) or an Authorization: Bearer header (the mobile app).
//   4. It must be RS256, signed by one of the environment's pools (iss), with a key that
//      pool publishes (kid), an access token (token_use), from one of that pool's app
//      clients (client_id; Cognito access tokens have no aud), and not expired (exp,
//      with 30 s for clock skew). Anything else is a 401.
//   5. The pool is the location; the location's region must have a backend in
//      REGIONAL_ALB_FQDNS, or the request is a 503 (no default region).
//
// The rules are the ones AWS's aws-jwt-verify applies; they're written out with Node's
// own crypto here so the package has no dependencies (decided in phase 2b).
//
// Template inputs (Terraform templatefile(), ../terraform/lambda_edge.tf):
//   pools              location => { issuer, client_ids, keys (JWKs) }, read at plan
//                      time (../terraform/identity.tf)
//   location_to_region location => AWS region (shared/routing.json, served_from-aware,
//                      ../terraform/routing.tf)
//   regional_alb_fqdns AWS region => its ALB's origin name (../terraform/ssm_read.tf)
//   app_origin         https://<the app's domain>, the one Origin allowed to write
//
// Deliberately not an input: the X-Origin-Verify secret. Anything rendered here is in
// the function code, readable by anyone with lambda:GetFunction and copied to every
// edge region. setOrigin() copies the header from the distribution's own alb-backend
// origin instead, so rotating it is a CloudFront change only.

const crypto = require('crypto')

const POOLS = ${jsonencode(pools)}
const LOCATION_TO_REGION = ${jsonencode(location_to_region)}
const REGIONAL_ALB_FQDNS = ${jsonencode(regional_alb_fqdns)}
const APP_ORIGIN = ${jsonencode(app_origin)}

const EXPECTED_ALG = 'RS256'
// The same as the services' COGNITO_LEEWAY_SECONDS (backend/common/cognito.py).
const CLOCK_SKEW_LEEWAY_SECONDS = 30
// A key the function doesn't have is fetched from its pool at most this often, so a
// stream of tokens with made-up kids can't turn into a stream of fetches.
const JWKS_REFETCH_INTERVAL_MS = 60 * 1000
const JWKS_FETCH_TIMEOUT_MS = 1500

// The web app's access cookie (backend/common/cookies.py; plan 5.1). The __Host- prefix
// makes browsers refuse it from any other subdomain.
const ACCESS_COOKIE = '__Host-access'
const HEALTH_PATH = '/api/health'
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
// Sec-Fetch-Site values a page on the app's own origin (or the user, typing the URL)
// produces.
const OWN_SITE = new Set(['same-origin', 'none'])

let fetchImpl = (...args) => fetch(...args)

function importJwk(jwk) {
  if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') return null
  if (jwk.use && jwk.use !== 'sig') return null
  if (jwk.alg && jwk.alg !== EXPECTED_ALG) return null
  try {
    return crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })
  } catch (e) {
    console.error('jwt validator: ignoring a malformed key ' + jwk.kid + ': ' + e.message)
    return null
  }
}

function importKeys(jwks) {
  const keys = new Map()
  for (const jwk of jwks || []) {
    const key = importJwk(jwk)
    if (key) keys.set(jwk.kid, key)
  }
  return keys
}

// issuer => { location, clientIds, keys (kid => KeyObject), lastFetch }. Parsed once per
// execution environment, not per request. A malformed key is skipped rather than thrown
// on: a throw at load would fail every /api/* request.
const ISSUERS = new Map()
for (const [location, pool] of Object.entries(POOLS)) {
  ISSUERS.set(pool.issuer, {
    location,
    issuer: pool.issuer,
    clientIds: new Set(pool.client_ids),
    keys: importKeys(pool.keys),
    lastFetch: 0,
    lastFetchOk: true,
  })
}

// Fetches the pool's JWKS and replaces its keys (a key Cognito stopped publishing goes
// too). Returns false when the fetch failed, so the caller can answer 503 instead of
// signing the user out with a 401; inside the minute after a fetch, the last fetch's
// result stands (a failure stays a 503 until the next try).
async function refreshKeys(pool) {
  const now = Date.now()
  if (now - pool.lastFetch < JWKS_REFETCH_INTERVAL_MS) return pool.lastFetchOk
  pool.lastFetch = now
  pool.lastFetchOk = false
  try {
    const res = await fetchImpl(pool.issuer + '/.well-known/jwks.json', {
      signal: AbortSignal.timeout(JWKS_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) throw new Error('status ' + res.status)
    const body = await res.json()
    const keys = importKeys(body.keys)
    if (keys.size === 0) throw new Error('no usable keys')
    pool.keys = keys
    pool.lastFetchOk = true
    return true
  } catch (e) {
    console.error('jwt validator: could not read the ' + pool.location + " pool's JWKS: " + e.message)
    return false
  }
}

class TokenError extends Error {}
class KeysUnavailable extends Error {}

function base64urlDecode(str) {
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function decodeJson(part) {
  try {
    const value = JSON.parse(base64urlDecode(part).toString('utf8'))
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch (_) {
    // falls through
  }
  throw new TokenError('malformed token')
}

// Returns { claims, pool } for a valid access token; throws TokenError (401) or
// KeysUnavailable (503).
async function verifyAccessToken(token) {
  const parts = token.split('.')
  if (parts.length !== 3) throw new TokenError('malformed token')
  const header = decodeJson(parts[0])
  const claims = decodeJson(parts[1])

  if (header.alg !== EXPECTED_ALG) throw new TokenError('unexpected alg')
  if (typeof header.kid !== 'string' || !header.kid) throw new TokenError('missing kid')
  // The issuer picks the pool, and so the keys, before anything is verified: a token
  // can't choose a key from another pool.
  const pool = ISSUERS.get(claims.iss)
  if (!pool) throw new TokenError('unknown issuer')

  let key = pool.keys.get(header.kid)
  if (!key) {
    if (!(await refreshKeys(pool))) throw new KeysUnavailable(pool.location)
    key = pool.keys.get(header.kid)
    if (!key) throw new TokenError('unknown kid')
  }

  let valid = false
  try {
    valid = crypto.verify(
      'RSA-SHA256',
      Buffer.from(parts[0] + '.' + parts[1]),
      key,
      base64urlDecode(parts[2])
    )
  } catch (_) {
    valid = false
  }
  if (!valid) throw new TokenError('invalid signature')

  // Only access tokens authenticate API calls; an ID token is refused.
  if (claims.token_use !== 'access') throw new TokenError('not an access token')
  if (!pool.clientIds.has(claims.client_id)) throw new TokenError('unknown client')
  const now = Math.floor(Date.now() / 1000)
  if (typeof claims.exp !== 'number') throw new TokenError('missing exp')
  if (now > claims.exp + CLOCK_SKEW_LEEWAY_SECONDS) throw new TokenError('expired')
  if (typeof claims.iat === 'number' && claims.iat > now + CLOCK_SKEW_LEEWAY_SECONDS) {
    throw new TokenError('issued in the future')
  }
  if (typeof claims.nbf === 'number' && now < claims.nbf - CLOCK_SKEW_LEEWAY_SECONDS) {
    throw new TokenError('not yet valid')
  }
  return { claims, pool }
}

function headerValue(headers, name) {
  return ((headers[name] || [])[0] || {}).value
}

function parseCookies(headers) {
  const cookies = {}
  const cookieHeader = (headers['cookie'] || []).map(h => h.value).join('; ')
  cookieHeader.split(';').forEach(pair => {
    const idx = pair.indexOf('=')
    if (idx < 0) return
    // The last cookie of a name wins, as in the services' parser (Starlette), so the edge
    // and the services read the same token.
    cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
  })
  return cookies
}

function originOf(value) {
  try {
    const url = new URL(value.trim())
    return (url.protocol + '//' + url.host).toLowerCase()
  } catch (_) {
    return ''
  }
}

// Why this write is refused as cross-site, or null when it may go ahead.
function crossSiteReason(request) {
  if (!UNSAFE_METHODS.has(request.method)) return null
  const origin = headerValue(request.headers, 'origin')
  if (origin !== undefined) {
    return originOf(origin) === APP_ORIGIN.toLowerCase() ? null : 'another Origin'
  }
  const site = headerValue(request.headers, 'sec-fetch-site')
  if (site !== undefined && !OWN_SITE.has(site.toLowerCase())) {
    return 'a ' + site + ' request without an Origin'
  }
  return null
}

function jsonResponse(status, statusDescription, body) {
  return {
    status: String(status),
    statusDescription,
    headers: {
      'content-type': [{ key: 'Content-Type', value: 'application/json' }],
      // An error must never be cached and served to someone else.
      'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
    },
    body: JSON.stringify(body),
  }
}

function unauthorized() {
  return jsonResponse(401, 'Unauthorized', { message: 'Unauthorized' })
}

// The reason goes to the log only; the caller gets a generic body (production-readiness
// review, L7).
function serviceUnavailable(reason) {
  console.error('jwt validator: ' + reason)
  return jsonResponse(503, 'Service Unavailable', { message: 'Service Unavailable' })
}

// The same body as the services' 403 (backend/common/origin.py), so the apps read one
// shape.
function crossSite(reason) {
  return jsonResponse(403, 'Forbidden', {
    detail: { code: 'cross_site_request', msg: 'Refused: ' + reason + '.' },
  })
}

// In an origin-request event, request.origin.custom.customHeaders holds the custom
// headers of the distribution's alb-backend origin (cloudfront.tf), X-Origin-Verify
// among them, which every regional ALB's listener rule requires. Replacing
// request.origin drops them, so they're carried over.
function originCustomHeaders(request) {
  const custom = (request.origin && request.origin.custom) || {}
  return custom.customHeaders || {}
}

function setOrigin(request, albFqdn) {
  const customHeaders = originCustomHeaders(request)
  // A custom header can't share a name with a request header, or CloudFront rejects the
  // function's output (502). /api/* forwards every viewer header, so a viewer-sent
  // X-Origin-Verify would collide: the viewer's copy goes.
  for (const name of Object.keys(customHeaders)) {
    delete request.headers[name]
  }
  request.origin = {
    custom: {
      domainName: albFqdn,
      port: 443,
      protocol: 'https',
      path: '',
      sslProtocols: ['TLSv1.2'],
      readTimeout: 60,
      keepaliveTimeout: 5,
      customHeaders,
    },
  }
  // Host still names the distribution's configured origin and isn't updated with
  // request.origin: rewritten, or the chosen ALB gets the wrong Host (and TLS SNI).
  request.headers['host'] = [{ key: 'Host', value: albFqdn }]
}

exports.handler = async (event) => {
  const request = event.Records[0].cf.request

  if (request.uri === HEALTH_PATH) return request

  const reason = crossSiteReason(request)
  if (reason) return crossSite(reason)

  let token = parseCookies(request.headers)[ACCESS_COOKIE]
  if (!token) {
    // The scheme is case-insensitive (RFC 9110), as in the services (common.authz).
    const match = /^bearer\s+(.+)$/i.exec(headerValue(request.headers, 'authorization') || '')
    if (match) token = match[1].trim()
  }
  if (!token) return unauthorized()

  let pool
  try {
    ;({ pool } = await verifyAccessToken(token))
  } catch (e) {
    if (e instanceof KeysUnavailable) return serviceUnavailable("no keys for the " + e.message + ' pool')
    return unauthorized()
  }

  const region = LOCATION_TO_REGION[pool.location]
  const albFqdn = region && REGIONAL_ALB_FQDNS[region]
  if (!albFqdn) {
    return serviceUnavailable('no backend for location ' + pool.location + ' (region ' + region + ')')
  }
  setOrigin(request, albFqdn)
  return request
}

// For the tests (jwt-validator-lambda.test.js) only.
exports._setFetch = (impl) => {
  fetchImpl = impl
}
