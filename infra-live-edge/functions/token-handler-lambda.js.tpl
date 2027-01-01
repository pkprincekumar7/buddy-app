'use strict'

// Lambda@Edge origin-request on /auth/*: the web app's token handler
// (docs/cognito-auth-plan.md 5.1, AWS's cloudfront-authorization-at-edge pattern with
// one pool per location). The web app's tokens live in HttpOnly cookies set here, so no
// script on the page can read them. The mobile app doesn't come here: it signs in with
// Amplify and keeps its tokens in the Keychain or Keystore (4.3).
//
//   GET  /auth/signin?location=<l>  sets __Host-pkce-<state>, then redirects to the location's
//                                   managed login (code flow with PKCE)
//   GET  /auth/callback             checks state, exchanges the code with the web
//                                   client's secret and the PKCE verifier, sets
//                                   __Host-access, __Secure-refresh and __Host-loc,
//                                   clears that __Host-pkce-<state>, redirects to the app
//   POST /auth/refresh              GetTokensFromRefreshToken on the location's pool
//                                   (refresh token rotation on), sets the new cookies;
//                                   204; 401 with the token cookies cleared when
//                                   Cognito ends the session; 503 otherwise
//   POST /auth/signout              revokes the refresh token, clears the token cookies,
//                                   303 to managed login's logout endpoint
//   GET  /auth/passkey              redirects to the session's location's managed login
//                                   page for adding a passkey, which returns to the
//                                   app's settings (phase 3); the app's settings link here
//
// Every response is made here: the request never reaches the behaviour's origin. It's
// an origin-request function (with caching off) rather than viewer-request for the
// longer timeout a cold start needs (the SDK, the secret, then Cognito).
//
// A failed sign-in redirects to the app with ?auth_error=<code> (cancelled,
// signin_failed, unknown_location), which the app shows on its sign-in screen.
//
// Template inputs (Terraform templatefile(), ../terraform/lambda_edge.tf):
//   pools       location => { domain, region, client_id, secret_name }: the managed
//               login domain, the pool's region, its web client and the Secrets Manager
//               (us-east-1) name of that client's secret (../terraform/identity.tf)
//   app_origin  https://<the app's domain>
//
// The client secrets are never in the code: each is read from Secrets Manager the first
// time its location is used, and kept for the life of the execution environment.
//
// A pool without secret_name has a public client (PKCE, no secret): the `local` pools'
// `local` client, which the local stack's stand-in runs this code with
// (local/token-handler/server.js, docs/cognito-auth-plan.md 6.3 mode 2). Deployed, every
// pool has one (../terraform/identity.tf), so this is never the edge's case.

const crypto = require('crypto')

const POOLS = ${jsonencode(pools)}
const APP_ORIGIN = ${jsonencode(app_origin)}

const CALLBACK_PATH = '/auth/callback'
// Where managed login's add-a-passkey page returns to: the second callback URL of the web
// client (infra-live-identity/terraform/main.tf).
const PASSKEY_RETURN_PATH = '/AccountSettings'
const SCOPES = 'openid email aws.cognito.signin.user.admin'
const SECRETS_REGION = 'us-east-1'
const FETCH_TIMEOUT_MS = 3000

// Plan 5.1. The token cookies are Strict; the two sign-in cookies are Lax because the
// browser arrives at /auth/callback from managed login, another site.
const ACCESS_COOKIE = '__Host-access'
const REFRESH_COOKIE = '__Secure-refresh'
const LOCATION_COOKIE = '__Host-loc'
// One per sign-in, named by its state, so a sign-in started in a second tab doesn't
// replace the first's verifier: each callback finds its own from the state it carries.
const PKCE_COOKIE_PREFIX = '__Host-pkce-'
// A state is 16 random bytes, base64url: 22 characters, all of them valid in a cookie name.
const STATE_RE = /^[A-Za-z0-9_-]{22}$/
const ACCESS_ATTRS = 'Path=/; Secure; HttpOnly; SameSite=Strict'
const REFRESH_ATTRS = 'Path=/auth/; Secure; HttpOnly; SameSite=Strict'
const LOCATION_ATTRS = 'Path=/; Secure; SameSite=Lax'
const PKCE_ATTRS = 'Path=/; Secure; HttpOnly; SameSite=Lax'
const REFRESH_MAX_AGE = 30 * 24 * 60 * 60 // the app clients' refresh token lifetime
const LOCATION_MAX_AGE = 365 * 24 * 60 * 60
const PKCE_MAX_AGE = 10 * 60
const ACCESS_MAX_AGE = 5 * 60 // the app clients' access token lifetime, when Cognito doesn't say

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
// The refresh errors that end the session (GetTokensFromRefreshToken).
const SESSION_ENDED = new Set(['NotAuthorizedException', 'UserNotFoundException', 'RefreshTokenReuseException'])
const OWN_SITE = new Set(['same-origin', 'none'])

// The outside world, replaceable by the tests (token-handler-lambda.test.js).
const deps = {
  fetch: (...args) => fetch(...args),
  getSecret: async (name) => {
    // In the nodejs22.x runtime; not bundled.
    const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager')
    // Bounded, so a slow Secrets Manager answers the caller (signin_failed, a 503) inside
    // the function's own timeout (10 s, lambda_edge.tf) instead of CloudFront's error page:
    // one try of at most 2 s to connect and 3 s to answer, then at most FETCH_TIMEOUT_MS
    // for Cognito, is 8 s. A retry would take it past the timeout.
    const client = new SecretsManagerClient({
      region: SECRETS_REGION,
      maxAttempts: 1,
      requestHandler: { connectionTimeout: 2000, requestTimeout: 3000 },
    })
    const out = await client.send(new GetSecretValueCommand({ SecretId: name }))
    return out.SecretString
  },
  randomBytes: (n) => crypto.randomBytes(n),
}

// location => Promise<secret>. A failed read is dropped so the next request tries again.
// A public client's is null: it has none to read.
const secrets = new Map()
function clientSecret(location) {
  if (!POOLS[location].secret_name) return Promise.resolve(null)
  if (!secrets.has(location)) {
    const p = deps.getSecret(POOLS[location].secret_name)
    p.catch(() => secrets.delete(location))
    secrets.set(location, p)
  }
  return secrets.get(location)
}

class UpstreamError extends Error {}

function base64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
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
    // The last cookie of a name wins, as in the services' parser.
    cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
  })
  return cookies
}

function knownLocation(location) {
  return typeof location === 'string' && Object.prototype.hasOwnProperty.call(POOLS, location)
}

function originOf(value) {
  try {
    const url = new URL(value.trim())
    return (url.protocol + '//' + url.host).toLowerCase()
  } catch (_) {
    return ''
  }
}

// The edge's CSRF rule (jwt-validator-lambda.js.tpl, backend/common/origin.py).
function crossSite(request) {
  if (!UNSAFE_METHODS.has(request.method)) return false
  const origin = headerValue(request.headers, 'origin')
  if (origin !== undefined) return originOf(origin) !== APP_ORIGIN.toLowerCase()
  const site = headerValue(request.headers, 'sec-fetch-site')
  return site !== undefined && !OWN_SITE.has(site.toLowerCase())
}

function cookie(name, value, attrs, maxAge) {
  return name + '=' + value + '; ' + attrs + '; Max-Age=' + maxAge
}

function clearCookie(name, attrs) {
  return cookie(name, '', attrs, 0)
}

function tokenCookies(result) {
  const out = [cookie(ACCESS_COOKIE, result.access, ACCESS_ATTRS, Number(result.expiresIn) > 0 ? Number(result.expiresIn) : ACCESS_MAX_AGE)]
  // Rotation is on, so a refresh returns a new refresh token; keep the old one only if
  // Cognito didn't send one.
  if (result.refresh) out.push(cookie(REFRESH_COOKIE, result.refresh, REFRESH_ATTRS, REFRESH_MAX_AGE))
  return out
}

function respond(status, description, { location, cookies = [], body, contentType } = {}) {
  const headers = {
    'cache-control': [{ key: 'Cache-Control', value: 'no-store' }],
  }
  if (location) headers['location'] = [{ key: 'Location', value: location }]
  if (cookies.length) headers['set-cookie'] = cookies.map(value => ({ key: 'Set-Cookie', value }))
  if (body !== undefined) {
    headers['content-type'] = [{ key: 'Content-Type', value: contentType || 'application/json' }]
  }
  const response = { status: String(status), statusDescription: description, headers }
  if (body !== undefined) response.body = body
  return response
}

function json(status, description, code, cookies) {
  return respond(status, description, {
    cookies,
    body: JSON.stringify({ detail: { code, msg: description + '.' } }),
  })
}

function backToApp(error, cookies = []) {
  const target = error ? APP_ORIGIN + '/?auth_error=' + encodeURIComponent(error) : APP_ORIGIN + '/'
  return respond(302, 'Found', { location: target, cookies })
}

async function postForm(url, params, basicAuth) {
  const headers = { 'Content-Type': 'application/x-www-form-urlencoded' }
  if (basicAuth) headers['Authorization'] = 'Basic ' + Buffer.from(basicAuth).toString('base64')
  let res
  try {
    res = await deps.fetch(url, {
      method: 'POST',
      headers,
      body: new URLSearchParams(params).toString(),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    throw new UpstreamError(e.message)
  }
  return res
}

// RFC 6749 2.3.1: each part form-urlencoded before the Basic encoding.
function formEncode(value) {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+')
}

// A confidential client authenticates with Basic; a public one (no secret) doesn't, and
// names itself with the client_id every request already carries.
function basicAuth(pool, secret) {
  return secret === null ? undefined : formEncode(pool.client_id) + ':' + formEncode(secret)
}

// Cognito's error: its type (the JSON API's __type, sometimes with a namespace before '#', or
// OAuth's `error`) and message (Cognito's `message`, or OAuth's `error_description`).
async function cognitoFailure(res) {
  try {
    const body = await res.json()
    return {
      type: String(body.__type || body.error || '').split('#').pop(),
      message: String(body.message || body.Message || body.error_description || ''),
    }
  } catch (_) {
    return { type: '', message: '' }
  }
}

// The refresh (Cognito's JSON API) answers a wrong client secret with NotAuthorizedException,
// as it does an ended session; only the message tells them apart. (The OAuth endpoints, the
// code exchange and the revoke, say invalid_client.) That's this function's fault, not the user's:
// it mustn't sign everyone out.
function badClientSecret(failure) {
  return failure.type === 'NotAuthorizedException' && /secret/i.test(failure.message)
}

// --- GET /auth/signin -------------------------------------------------------------

function signin(request) {
  const params = new URLSearchParams(request.querystring || '')
  const location = params.get('location')
  if (!knownLocation(location)) return backToApp('unknown_location')
  const pool = POOLS[location]

  const state = base64url(deps.randomBytes(16))
  const verifier = base64url(deps.randomBytes(32))
  const challenge = base64url(crypto.createHash('sha256').update(verifier).digest())

  const authorize = new URL('https://' + pool.domain + '/oauth2/authorize')
  authorize.search = new URLSearchParams({
    response_type: 'code',
    client_id: pool.client_id,
    redirect_uri: APP_ORIGIN + CALLBACK_PATH,
    scope: SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  }).toString()

  // __Host-loc isn't set here but by the callback, once the sign-in worked: a sign-in to
  // another location that's started and cancelled leaves the session's location (which
  // refresh uses) as it was. The location goes in the PKCE cookie, so the callback sends
  // the code to the pool that issued it.
  return respond(302, 'Found', {
    location: authorize.toString(),
    cookies: [cookie(PKCE_COOKIE_PREFIX + state, location + '.' + verifier, PKCE_ATTRS, PKCE_MAX_AGE)],
  })
}

// --- GET /auth/callback -----------------------------------------------------------

async function callback(request) {
  const params = new URLSearchParams(request.querystring || '')
  const cookies = parseCookies(request.headers)
  // The state names this sign-in's cookie; one that isn't a state's shape names none, so
  // nothing is cleared for it and nothing is read.
  const state = params.get('state') || ''
  const pkceName = STATE_RE.test(state) ? PKCE_COOKIE_PREFIX + state : null
  const clearPkce = pkceName ? [clearCookie(pkceName, PKCE_ATTRS)] : []

  if (params.get('error')) {
    return backToApp(params.get('error') === 'access_denied' ? 'cancelled' : 'signin_failed', clearPkce)
  }
  const [location, verifier, extra] = ((pkceName && cookies[pkceName]) || '').split('.')
  const code = params.get('code')
  if (extra !== undefined || !verifier || !code || !knownLocation(location)) {
    return backToApp('signin_failed', clearPkce)
  }
  const pool = POOLS[location]

  let tokens
  try {
    const secret = await clientSecret(location)
    const res = await postForm(
      'https://' + pool.domain + '/oauth2/token',
      {
        grant_type: 'authorization_code',
        client_id: pool.client_id,
        code,
        redirect_uri: APP_ORIGIN + CALLBACK_PATH,
        code_verifier: verifier,
      },
      basicAuth(pool, secret)
    )
    if (!res.ok) {
      const failure = await cognitoFailure(res)
      // The token endpoint (OAuth) refuses a wrong client secret as invalid_client: read the
      // secret again on the next sign-in instead of keeping it for the life of this instance.
      if (failure.type === 'invalid_client') secrets.delete(location)
      throw new UpstreamError('token endpoint answered ' + res.status + ' ' + failure.type)
    }
    tokens = await res.json()
    if (!tokens.access_token || !tokens.refresh_token) throw new UpstreamError('no tokens')
  } catch (e) {
    console.error('token handler: the ' + location + ' code exchange failed: ' + e.message)
    return backToApp('signin_failed', clearPkce)
  }

  return backToApp(null, [
    ...tokenCookies({ access: tokens.access_token, refresh: tokens.refresh_token, expiresIn: tokens.expires_in }),
    cookie(LOCATION_COOKIE, location, LOCATION_ATTRS, LOCATION_MAX_AGE),
    ...clearPkce,
  ])
}

// --- POST /auth/refresh -----------------------------------------------------------

async function refresh(request) {
  const cookies = parseCookies(request.headers)
  const location = cookies[LOCATION_COOKIE]
  const refreshToken = cookies[REFRESH_COOKIE]
  const signedOut = [clearCookie(ACCESS_COOKIE, ACCESS_ATTRS), clearCookie(REFRESH_COOKIE, REFRESH_ATTRS)]
  if (!refreshToken || !knownLocation(location)) {
    return json(401, 'Unauthorized', 'not_signed_in', signedOut)
  }
  const pool = POOLS[location]

  let res
  try {
    const secret = await clientSecret(location)
    // An unauthenticated Cognito API (no SigV4): the client secret is in the body.
    res = await deps.fetch('https://cognito-idp.' + pool.region + '.amazonaws.com/', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'AWSCognitoIdentityProviderService.GetTokensFromRefreshToken',
      },
      body: JSON.stringify(
        secret === null
          ? { RefreshToken: refreshToken, ClientId: pool.client_id }
          : { RefreshToken: refreshToken, ClientId: pool.client_id, ClientSecret: secret }
      ),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch (e) {
    console.error('token handler: the ' + location + ' refresh failed: ' + e.message)
    return json(503, 'Service Unavailable', 'refresh_unavailable')
  }

  if (!res.ok) {
    // Only these end the session: the token expired, was revoked or rotated away and
    // reused, or the user was disabled or deleted. Cognito answers 400 for throttling
    // (TooManyRequestsException) and for a misconfiguration too, and those keep the
    // session: a 503 the app retries.
    const failure = await cognitoFailure(res)
    if (badClientSecret(failure)) {
      // Rotated, or wrong: read it again on the next request instead of keeping it for the
      // life of this instance.
      secrets.delete(location)
      console.error('token handler: the ' + location + ' client secret was refused')
      return json(503, 'Service Unavailable', 'refresh_unavailable')
    }
    if (SESSION_ENDED.has(failure.type)) return json(401, 'Unauthorized', 'session_ended', signedOut)
    console.error('token handler: the ' + location + ' refresh answered ' + res.status + ' ' + failure.type)
    return json(503, 'Service Unavailable', 'refresh_unavailable')
  }
  let result
  try {
    result = (await res.json()).AuthenticationResult
  } catch (_) {
    result = null
  }
  if (!result || !result.AccessToken) {
    console.error('token handler: the ' + location + ' refresh returned no tokens')
    return json(503, 'Service Unavailable', 'refresh_unavailable')
  }

  return respond(204, 'No Content', {
    cookies: tokenCookies({ access: result.AccessToken, refresh: result.RefreshToken, expiresIn: result.ExpiresIn }),
  })
}

// --- POST /auth/signout -----------------------------------------------------------

async function signout(request) {
  const cookies = parseCookies(request.headers)
  const location = cookies[LOCATION_COOKIE]
  const refreshToken = cookies[REFRESH_COOKIE]
  const cleared = [clearCookie(ACCESS_COOKIE, ACCESS_ATTRS), clearCookie(REFRESH_COOKIE, REFRESH_ATTRS)]
  const known = knownLocation(location)

  if (refreshToken) {
    // Best effort: the cookies go either way, and the access token expires in 5 minutes.
    // Without the location cookie (cleared by hand, say) the token's pool isn't known, so
    // every pool is asked: the others refuse a token that isn't theirs.
    await Promise.all((known ? [location] : Object.keys(POOLS)).map((at) => revoke(at, refreshToken)))
  }
  if (!known) {
    return respond(303, 'See Other', { location: APP_ORIGIN + '/', cookies: cleared })
  }
  const pool = POOLS[location]

  const logout = new URL('https://' + pool.domain + '/logout')
  logout.search = new URLSearchParams({ client_id: pool.client_id, logout_uri: APP_ORIGIN + '/' }).toString()
  return respond(303, 'See Other', { location: logout.toString(), cookies: cleared })
}

async function revoke(location, refreshToken) {
  const pool = POOLS[location]
  try {
    const secret = await clientSecret(location)
    const res = await postForm(
      'https://' + pool.domain + '/oauth2/revoke',
      { token: refreshToken, client_id: pool.client_id },
      basicAuth(pool, secret)
    )
    if (!res.ok) {
      const failure = await cognitoFailure(res)
      if (failure.type === 'invalid_client') secrets.delete(location)
      console.error('token handler: the ' + location + ' revoke answered ' + res.status + ' ' + failure.type)
    }
  } catch (e) {
    console.error('token handler: the ' + location + ' revoke failed: ' + e.message)
  }
}

// --- GET /auth/passkey ------------------------------------------------------------

// Managed login's own page adds the passkey (it asks the user to sign in there first when
// its session has ended); this only knows which location's page, from __Host-loc.
function passkey(request) {
  const location = parseCookies(request.headers)[LOCATION_COOKIE]
  if (!knownLocation(location)) return backToApp('unknown_location')
  const pool = POOLS[location]
  const add = new URL('https://' + pool.domain + '/passkeys/add')
  add.search = new URLSearchParams({
    client_id: pool.client_id,
    redirect_uri: APP_ORIGIN + PASSKEY_RETURN_PATH,
  }).toString()
  return respond(302, 'Found', { location: add.toString() })
}

// --- routing ----------------------------------------------------------------------

const ROUTES = {
  '/auth/signin': { method: 'GET', handle: signin },
  '/auth/callback': { method: 'GET', handle: callback },
  '/auth/refresh': { method: 'POST', handle: refresh },
  '/auth/signout': { method: 'POST', handle: signout },
  '/auth/passkey': { method: 'GET', handle: passkey },
}

exports.handler = async (event) => {
  const request = event.Records[0].cf.request
  const route = Object.prototype.hasOwnProperty.call(ROUTES, request.uri) ? ROUTES[request.uri] : null
  if (!route) return json(404, 'Not Found', 'not_found')
  // No HEAD on the GET routes: a HEAD or a prefetch of the callback would spend the code,
  // and of signin replace a sign-in's PKCE cookie.
  if (request.method !== route.method) {
    const res = json(405, 'Method Not Allowed', 'method_not_allowed')
    res.headers['allow'] = [{ key: 'Allow', value: route.method }]
    return res
  }
  if (crossSite(request)) return json(403, 'Forbidden', 'cross_site_request')
  try {
    return await route.handle(request)
  } catch (e) {
    console.error('token handler: ' + request.uri + ' failed: ' + e.message)
    return json(503, 'Service Unavailable', 'auth_unavailable')
  }
}

// For the tests only.
exports._deps = deps
exports._resetSecrets = () => secrets.clear()
