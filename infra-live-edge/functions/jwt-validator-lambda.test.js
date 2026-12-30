'use strict'

// Tests for jwt-validator-lambda.js.tpl, the Lambda@Edge that checks the Cognito access
// token on /api/* and routes by its pool (see the .tpl's own top comment). The template
// is rendered through real Terraform (render-template.js); without the terraform CLI the
// test skips locally and fails on CI (skipWithoutTerraform).
//
// Run with: node --test infra-live-edge/functions/jwt-validator-lambda.test.js

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const { skipWithoutTerraform, renderTemplate, loadLambda } = require('./render-template')

const TEMPLATE_PATH = path.join(__dirname, 'jwt-validator-lambda.js.tpl')
const APP_ORIGIN = 'https://superpower-dev.example.com'

// The real location => region map, as ../terraform/routing.tf derives it for an
// environment without served_from.
const ROUTING = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'shared', 'routing.json'), 'utf8'))
const LOCATION_TO_REGION = Object.fromEntries(
  Object.entries(ROUTING.regions).flatMap(([region, { locations }]) => locations.map((loc) => [loc, region])),
)

// Two regions have a backend; us-east-1 (the us and br pools) doesn't.
const REGIONAL_ALB_FQDNS = {
  'ap-south-1': 'alb.ap-south-1.example.com',
  'eu-west-1': 'alb.eu-west-1.example.com',
}

const ORIGIN_VERIFY_VALUE = 'origin-verify-from-cloudfront-config'

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function makePool(location, region, id) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  const kid = `${location}-key-1`
  return {
    location,
    issuer: `https://cognito-idp.${region}.amazonaws.com/${region}_${id}`,
    clientIds: { web: `${location}webclient`, mobile: `${location}mobileclient` },
    kid,
    privateKey,
    jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' },
  }
}

const POOLS = {
  in: makePool('in', 'ap-south-1', 'IN'),
  eu: makePool('eu', 'eu-west-1', 'EU'),
  us: makePool('us', 'us-east-1', 'US'),
}

// What ../terraform/identity.tf builds (local.identity_jwt_pools).
const TEMPLATE_POOLS = Object.fromEntries(
  Object.values(POOLS).map((p) => [
    p.location,
    { issuer: p.issuer, client_ids: Object.values(p.clientIds).sort(), keys: [p.jwk] },
  ]),
)

function sign(claims, { header = {}, key } = {}) {
  const h = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...header }))
  const p = b64url(JSON.stringify(claims))
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key)
  return `${h}.${p}.${b64url(sig)}`
}

// A Cognito access token from the pool, as managed login issues it.
function accessToken(pool, overrides = {}, { kid = pool.kid, key = pool.privateKey, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000)
  return sign(
    {
      sub: '11111111-2222-3333-4444-555555555555',
      iss: pool.issuer,
      client_id: pool.clientIds.web,
      token_use: 'access',
      scope: 'openid email aws.cognito.signin.user.admin',
      auth_time: now,
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      username: 'user',
      uid: 'u-1',
      ...overrides,
    },
    { header: { kid, ...header }, key },
  )
}

function mockRequest(uri, { method = 'GET', cookies = {}, headers = {}, originCustomHeaders } = {}) {
  const h = {}
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
  if (cookieHeader) h['cookie'] = [{ key: 'Cookie', value: cookieHeader }]
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = [{ key: k, value: v }]
  return {
    uri,
    method,
    querystring: '',
    headers: h,
    origin: {
      custom: {
        domainName: 'alb.bootstrap.example.com',
        customHeaders: originCustomHeaders || {
          'x-origin-verify': [{ key: 'X-Origin-Verify', value: ORIGIN_VERIFY_VALUE }],
        },
      },
    },
  }
}

async function invoke(lambda, request) {
  return lambda.handler({ Records: [{ cf: { request } }] })
}

function routedTo(result, fqdn) {
  assert.equal(result.status, undefined, `expected the request, got ${result.status} ${result.body}`)
  assert.equal(result.origin.custom.domainName, fqdn)
  assert.deepEqual(result.headers.host, [{ key: 'Host', value: fqdn }])
}

function fakeFetch(answers) {
  const calls = []
  const impl = async (url) => {
    calls.push(url)
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    return { ok: answer.status === 200, status: answer.status, json: async () => answer.body }
  }
  return { impl, calls }
}

test('without terraform the template tests skip locally and fail on CI', () => {
  const none = () => false
  assert.equal(skipWithoutTerraform({}, () => true), false)
  assert.equal(skipWithoutTerraform({ CI: 'true' }, () => true), false)
  assert.equal(skipWithoutTerraform({}, none), 'terraform CLI not found on PATH')
  assert.equal(skipWithoutTerraform({ CI: 'false', REQUIRE_TERRAFORM: '0' }, none), 'terraform CLI not found on PATH')
  assert.throws(() => skipWithoutTerraform({ CI: 'true' }, none), /must run here/)
  assert.throws(() => skipWithoutTerraform({ REQUIRE_TERRAFORM: '1' }, none), /must run here/)
})

test('jwt-validator-lambda', { skip: skipWithoutTerraform() }, async (t) => {
  const rendered = renderTemplate(TEMPLATE_PATH, {
    pools: TEMPLATE_POOLS,
    location_to_region: LOCATION_TO_REGION,
    regional_alb_fqdns: REGIONAL_ALB_FQDNS,
    app_origin: APP_ORIGIN,
  })
  const lambda = loadLambda(rendered)
  // No test reaches the network unless it sets its own fetch.
  lambda._setFetch(async () => {
    throw new Error('unexpected fetch')
  })

  await t.test('the X-Origin-Verify secret is not in the code (EDGE-02)', () => {
    assert.ok(!rendered.includes(ORIGIN_VERIFY_VALUE))
    assert.ok(!/origin_verify_secret/.test(rendered))
  })

  await t.test('health passes untouched, with no token', async () => {
    const request = mockRequest('/api/health')
    const result = await invoke(lambda, request)
    assert.equal(result, request)
    assert.equal(result.origin.custom.domainName, 'alb.bootstrap.example.com')
  })

  await t.test('a web token in __Host-access routes by its pool: in → ap-south-1', async () => {
    const result = await invoke(lambda, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) } }))
    routedTo(result, 'alb.ap-south-1.example.com')
  })

  await t.test('a mobile Bearer token routes by its pool: eu → eu-west-1', async () => {
    const token = accessToken(POOLS.eu, { client_id: POOLS.eu.clientIds.mobile })
    const result = await invoke(lambda, mockRequest('/api/v1/children', { headers: { Authorization: `Bearer ${token}` } }))
    routedTo(result, 'alb.eu-west-1.example.com')
  })

  await t.test('the Bearer scheme is case-insensitive, as in the services', async () => {
    const result = await invoke(lambda, mockRequest('/api/v1/children', { headers: { Authorization: `bearer  ${accessToken(POOLS.eu)}` } }))
    routedTo(result, 'alb.eu-west-1.example.com')
  })

  await t.test('of two cookies with the name, the last wins, as in the services', async () => {
    const request = mockRequest('/api/v1/users/me')
    request.headers.cookie = [{ key: 'Cookie', value: `__Host-access=garbage; __Host-access=${accessToken(POOLS.in)}` }]
    routedTo(await invoke(lambda, request), 'alb.ap-south-1.example.com')
  })

  await t.test('the cookie wins over a Bearer header', async () => {
    const result = await invoke(
      lambda,
      mockRequest('/api/v1/users/me', {
        cookies: { '__Host-access': accessToken(POOLS.in) },
        headers: { Authorization: `Bearer ${accessToken(POOLS.eu)}` },
      }),
    )
    routedTo(result, 'alb.ap-south-1.example.com')
  })

  await t.test('a pool whose region has no backend is a 503, never another region', async () => {
    const result = await invoke(lambda, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.us) } }))
    assert.equal(result.status, '503')
    assert.equal(JSON.parse(result.body).message, 'Service Unavailable')
    assert.equal(result.headers['cache-control'][0].value, 'no-store')
  })

  await t.test('no token, or the old or bare cookie names, is a 401', async () => {
    const token = accessToken(POOLS.in)
    for (const cookies of [{}, { '__Host-access_token': token }, { access: token }, { access_token: token }]) {
      const result = await invoke(lambda, mockRequest('/api/v1/users/me', { cookies }))
      assert.equal(result.status, '401', JSON.stringify(Object.keys(cookies)))
      assert.equal(result.headers['cache-control'][0].value, 'no-store')
    }
  })

  await t.test('the paths that had no session are no longer open', async () => {
    for (const uri of ['/api/v1/auth/login', '/api/v1/auth/register', '/api/v1/auth/refresh', '/api/health/deep']) {
      const result = await invoke(lambda, mockRequest(uri, { headers: { 'X-Client-Location': 'eu' } }))
      assert.equal(result.status, '401', uri)
    }
  })

  const unauthorizedCases = {
    'a malformed token': 'not-a-jwt',
    'a token whose parts are not JSON': 'aaa.bbb.ccc',
    'an ID token': accessToken(POOLS.in, { token_use: 'id' }),
    'no token_use': accessToken(POOLS.in, { token_use: undefined }),
    "another pool's client": accessToken(POOLS.in, { client_id: POOLS.eu.clientIds.web }),
    'an unknown client': accessToken(POOLS.in, { client_id: 'someoneelse' }),
    'an unknown issuer': accessToken(POOLS.in, { iss: 'https://cognito-idp.ap-south-1.amazonaws.com/ap-south-1_OTHER' }),
    'no exp': accessToken(POOLS.in, { exp: undefined }),
    'expired 60 s ago (past the 30 s leeway)': accessToken(POOLS.in, { exp: Math.floor(Date.now() / 1000) - 60 }),
    'issued 60 s in the future': accessToken(POOLS.in, { iat: Math.floor(Date.now() / 1000) + 60 }),
    'nbf 60 s in the future': accessToken(POOLS.in, { nbf: Math.floor(Date.now() / 1000) + 60 }),
    'no kid': accessToken(POOLS.in, {}, { header: { kid: undefined } }),
    'an alg other than RS256 (with a valid RS256 signature)': accessToken(POOLS.in, {}, { header: { alg: 'RS512' } }),
    'alg none': (() => {
      const p = accessToken(POOLS.in).split('.')[1]
      const none = b64url(JSON.stringify({ alg: 'none', kid: POOLS.in.kid }))
      return `${none}.${p}.`
    })(),
    'a tampered payload': (() => {
      const [h, , s] = accessToken(POOLS.in).split('.')
      const other = b64url(JSON.stringify({ iss: POOLS.in.issuer, client_id: POOLS.in.clientIds.web, token_use: 'access', exp: 9999999999 }))
      return `${h}.${other}.${s}`
    })(),
    // The issuer picks the keys: the eu pool's key can't sign for in.
    "in's issuer, signed with eu's key and kid": accessToken(POOLS.in, {}, { kid: POOLS.eu.kid, key: POOLS.eu.privateKey }),
    "in's kid, signed with eu's key": accessToken(POOLS.in, {}, { key: POOLS.eu.privateKey }),
  }
  for (const [name, token] of Object.entries(unauthorizedCases)) {
    await t.test(`401: ${name}`, async () => {
      // A fresh instance each time, whose one allowed JWKS fetch (for an unknown kid)
      // returns the pool's real keys.
      const fresh = loadLambda(rendered)
      fresh._setFetch(fakeFetch([{ status: 200, body: { keys: [POOLS.in.jwk] } }]).impl)
      const result = await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': token } }))
      assert.equal(result.status, '401')
      assert.deepEqual(JSON.parse(result.body), { message: 'Unauthorized' })
    })
  }

  await t.test('expired 10 s ago is inside the leeway', async () => {
    const token = accessToken(POOLS.in, { exp: Math.floor(Date.now() / 1000) - 10 })
    routedTo(await invoke(lambda, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': token } })), 'alb.ap-south-1.example.com')
  })

  await t.test('a key Cognito rotated in is fetched from its pool once, then used', async () => {
    const fresh = loadLambda(rendered)
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const newJwk = { ...publicKey.export({ format: 'jwk' }), kid: 'in-key-2', alg: 'RS256', use: 'sig' }
    const fetch = fakeFetch([{ status: 200, body: { keys: [POOLS.in.jwk, newJwk] } }])
    fresh._setFetch(fetch.impl)
    const token = accessToken(POOLS.in, {}, { kid: 'in-key-2', key: privateKey })

    routedTo(await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': token } })), 'alb.ap-south-1.example.com')
    routedTo(await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': token } })), 'alb.ap-south-1.example.com')
    assert.deepEqual(fetch.calls, [`${POOLS.in.issuer}/.well-known/jwks.json`])
  })

  await t.test('unknown kids fetch at most once a minute per pool', async () => {
    const fresh = loadLambda(rendered)
    const fetch = fakeFetch([{ status: 200, body: { keys: [POOLS.in.jwk] } }])
    fresh._setFetch(fetch.impl)
    for (const kid of ['made-up-1', 'made-up-2', 'made-up-3']) {
      const result = await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in, {}, { kid }) } }))
      assert.equal(result.status, '401')
    }
    assert.equal(fetch.calls.length, 1)
  })

  await t.test("a pool's JWKS that can't be read is a 503, not a sign-out", async () => {
    for (const answer of [new Error('timeout'), { status: 500, body: {} }, { status: 200, body: { keys: [] } }]) {
      const fresh = loadLambda(rendered)
      fresh._setFetch(fakeFetch([answer]).impl)
      const result = await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in, {}, { kid: 'new-key' }) } }))
      assert.equal(result.status, '503')
    }
  })

  await t.test('after a failed fetch, the same kid stays a 503 for the minute, not a 401', async () => {
    const fresh = loadLambda(rendered)
    const fetch = fakeFetch([new Error('timeout')])
    fresh._setFetch(fetch.impl)
    const token = accessToken(POOLS.in, {}, { kid: 'new-key' })
    for (let i = 0; i < 3; i++) {
      const result = await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': token } }))
      assert.equal(result.status, '503')
    }
    assert.equal(fetch.calls.length, 1)
    // A kid already held is unaffected.
    routedTo(await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) } })), 'alb.ap-south-1.example.com')
  })

  await t.test('a fetched JWKS replaces the keys: one Cognito stopped publishing goes', async () => {
    const fresh = loadLambda(rendered)
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
    const onlyNew = { ...publicKey.export({ format: 'jwk' }), kid: 'in-key-2', alg: 'RS256', use: 'sig' }
    fresh._setFetch(fakeFetch([{ status: 200, body: { keys: [onlyNew] } }]).impl)
    routedTo(
      await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in, {}, { kid: 'in-key-2', key: privateKey }) } })),
      'alb.ap-south-1.example.com',
    )
    const old = await invoke(fresh, mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) } }))
    assert.equal(old.status, '401')
  })

  await t.test('CSRF: a write with another Origin is a 403, before the token is looked at', async () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const result = await invoke(
        lambda,
        mockRequest('/api/v1/children', { method, cookies: { '__Host-access': accessToken(POOLS.in) }, headers: { Origin: 'https://evil.example.com' } }),
      )
      assert.equal(result.status, '403', method)
      assert.equal(JSON.parse(result.body).detail.code, 'cross_site_request')
    }
    const nullOrigin = await invoke(lambda, mockRequest('/api/v1/children', { method: 'POST', headers: { Origin: 'null' } }))
    assert.equal(nullOrigin.status, '403')
  })

  await t.test("CSRF: without Origin, another site's Sec-Fetch-Site is a 403", async () => {
    for (const site of ['cross-site', 'same-site']) {
      const result = await invoke(lambda, mockRequest('/api/v1/children', { method: 'POST', headers: { 'Sec-Fetch-Site': site } }))
      assert.equal(result.status, '403', site)
    }
  })

  await t.test("CSRF: the app's own Origin, or neither header (mobile), goes ahead", async () => {
    const token = accessToken(POOLS.in)
    routedTo(
      await invoke(lambda, mockRequest('/api/v1/children', { method: 'POST', cookies: { '__Host-access': token }, headers: { Origin: 'HTTPS://superpower-dev.example.com' } })),
      'alb.ap-south-1.example.com',
    )
    routedTo(
      await invoke(lambda, mockRequest('/api/v1/children', { method: 'POST', cookies: { '__Host-access': token }, headers: { 'Sec-Fetch-Site': 'same-origin' } })),
      'alb.ap-south-1.example.com',
    )
    routedTo(
      await invoke(lambda, mockRequest('/api/v1/children', { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } })),
      'alb.ap-south-1.example.com',
    )
  })

  await t.test('CSRF: a GET from another Origin is not refused (it changes nothing)', async () => {
    const result = await invoke(
      lambda,
      mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) }, headers: { Origin: 'https://evil.example.com' } }),
    )
    routedTo(result, 'alb.ap-south-1.example.com')
  })

  await t.test('re-routing carries the configured X-Origin-Verify over and drops a viewer copy', async () => {
    const result = await invoke(
      lambda,
      mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) }, headers: { 'X-Origin-Verify': 'forged' } }),
    )
    routedTo(result, 'alb.ap-south-1.example.com')
    assert.deepEqual(result.origin.custom.customHeaders['x-origin-verify'], [{ key: 'X-Origin-Verify', value: ORIGIN_VERIFY_VALUE }])
    assert.equal(result.headers['x-origin-verify'], undefined)
    assert.equal(result.origin.custom.protocol, 'https')
    assert.equal(result.origin.custom.readTimeout, 60)
  })

  await t.test('a rotated header value in the distribution config is used as-is', async () => {
    const rotated = { 'x-origin-verify': [{ key: 'X-Origin-Verify', value: 'next-secret' }] }
    const result = await invoke(
      lambda,
      mockRequest('/api/v1/users/me', { cookies: { '__Host-access': accessToken(POOLS.in) }, originCustomHeaders: rotated }),
    )
    assert.deepEqual(result.origin.custom.customHeaders, rotated)
  })
})
