'use strict'

// Tests for token-handler-lambda.js.tpl, the web app's token handler on /auth/* (see the
// .tpl's own top comment; docs/cognito-auth-plan.md 5.1). The template is rendered
// through real Terraform (render-template.js); Secrets Manager and Cognito are fakes.
//
// Run with: node --test infra-live-edge/functions/token-handler-lambda.test.js

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const path = require('node:path')
const { skipWithoutTerraform, renderTemplate, loadLambda } = require('./render-template')

const TEMPLATE_PATH = path.join(__dirname, 'token-handler-lambda.js.tpl')
const APP_ORIGIN = 'https://superpower-dev.example.com'

// What ../terraform/identity.tf builds (local.identity_web_pools).
const POOLS = {
  in: { domain: 'dev-auth-in.example.com', region: 'ap-south-1', client_id: 'inwebclient', secret_name: 'superpower/dev/identity/in/web-client-secret' },
  eu: { domain: 'dev-auth-eu.example.com', region: 'eu-west-1', client_id: 'euwebclient', secret_name: 'superpower/dev/identity/eu/web-client-secret' },
}
const SECRETS = {
  'superpower/dev/identity/in/web-client-secret': 'in-secret',
  'superpower/dev/identity/eu/web-client-secret': 'eu-secret',
}

function request(uri, { method = 'GET', querystring = '', cookies = {}, headers = {} } = {}) {
  const h = {}
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ')
  if (cookieHeader) h['cookie'] = [{ key: 'Cookie', value: cookieHeader }]
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = [{ key: k, value: v }]
  return { uri, method, querystring, headers: h }
}

async function invoke(lambda, req) {
  return lambda.handler({ Records: [{ cf: { request: req } }] })
}

function setCookies(res) {
  return (res.headers['set-cookie'] || []).map((h) => h.value)
}

function setCookie(res, name) {
  return setCookies(res).find((c) => c.startsWith(`${name}=`))
}

function header(res, name) {
  return ((res.headers[name] || [])[0] || {}).value
}

// A fake Cognito: records each call, answers from the queue.
function fakeUpstream(lambda, answers = []) {
  const calls = []
  lambda._deps.fetch = async (url, init) => {
    calls.push({ url, init })
    const answer = answers.shift()
    if (answer instanceof Error) throw answer
    if (!answer) throw new Error('unexpected fetch ' + url)
    return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body }
  }
  const secretReads = []
  lambda._deps.getSecret = async (name) => {
    secretReads.push(name)
    if (!(name in SECRETS)) throw new Error('no such secret')
    return SECRETS[name]
  }
  return { calls, secretReads }
}

test('token-handler-lambda', { skip: skipWithoutTerraform() }, async (t) => {
  const rendered = renderTemplate(TEMPLATE_PATH, { pools: POOLS, app_origin: APP_ORIGIN })
  const fresh = () => loadLambda(rendered)

  await t.test('no client secret is in the code', () => {
    for (const secret of Object.values(SECRETS)) assert.ok(!rendered.includes(secret))
  })

  // --- signin ----------------------------------------------------------------------

  await t.test('signin: redirects to the location\'s managed login with PKCE and state', async () => {
    const lambda = fresh()
    fakeUpstream(lambda)
    const res = await invoke(lambda, request('/auth/signin', { querystring: 'location=eu' }))
    assert.equal(res.status, '302')
    const target = new URL(header(res, 'location'))
    assert.equal(target.origin + target.pathname, 'https://dev-auth-eu.example.com/oauth2/authorize')
    const q = target.searchParams
    assert.equal(q.get('response_type'), 'code')
    assert.equal(q.get('client_id'), 'euwebclient')
    assert.equal(q.get('redirect_uri'), `${APP_ORIGIN}/auth/callback`)
    assert.equal(q.get('scope'), 'openid email aws.cognito.signin.user.admin')
    assert.equal(q.get('code_challenge_method'), 'S256')

    // __Host-loc waits for the callback: a cancelled sign-in leaves the session's alone.
    assert.equal(setCookie(res, '__Host-loc'), undefined)
    const state = q.get('state')
    assert.match(state, /^[A-Za-z0-9_-]{22}$/)
    const pkce = setCookie(res, `__Host-pkce-${state}`)
    assert.match(pkce, /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/)
    const [location, verifier] = pkce.split(';')[0].slice(`__Host-pkce-${state}=`.length).split('.')
    assert.equal(location, 'eu')
    assert.ok(verifier.length >= 43, 'RFC 7636: a verifier of at least 43 characters')
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
    assert.equal(q.get('code_challenge'), challenge)
    assert.equal(header(res, 'cache-control'), 'no-store')
  })

  await t.test('signin: each sign-in gets its own state and verifier', async () => {
    const lambda = fresh()
    const a = await startSignin(lambda)
    const b = await startSignin(lambda)
    assert.notEqual(a.state, b.state)
    assert.notEqual(a.verifier, b.verifier)
    assert.notEqual(a.name, b.name)
  })

  await t.test('signin: an unknown or missing location goes back to the app', async () => {
    const lambda = fresh()
    for (const querystring of ['', 'location=xx', 'location=__proto__', 'location=toString']) {
      const res = await invoke(lambda, request('/auth/signin', { querystring }))
      assert.equal(res.status, '302')
      assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=unknown_location`, querystring)
      assert.equal(setCookies(res).length, 0)
    }
  })

  // --- callback --------------------------------------------------------------------

  async function startSignin(lambda, location = 'in') {
    const res = await invoke(lambda, request('/auth/signin', { querystring: `location=${location}` }))
    const state = new URL(header(res, 'location')).searchParams.get('state')
    const name = `__Host-pkce-${state}`
    const pkce = setCookie(res, name).split(';')[0].slice(name.length + 1)
    // The cookie the browser sends back, and what the callback must clear.
    return { name, pkce, state, verifier: pkce.split('.')[1], cookie: { [name]: pkce }, cleared: `${name}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0` }
  }

  await t.test('callback: exchanges the code and sets the token cookies', async () => {
    const lambda = fresh()
    const { calls, secretReads } = fakeUpstream(lambda, [
      { status: 200, body: { access_token: 'AT', refresh_token: 'RT', id_token: 'IT', expires_in: 300 } },
    ])
    const { pkce, state, verifier, cookie, cleared } = await startSignin(lambda)
    const res = await invoke(
      lambda,
      request('/auth/callback', { querystring: `code=the-code&state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }),
    )
    assert.equal(res.status, '302')
    assert.equal(header(res, 'location'), `${APP_ORIGIN}/`)
    assert.equal(setCookie(res, '__Host-access'), '__Host-access=AT; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300')
    assert.equal(setCookie(res, '__Secure-refresh'), '__Secure-refresh=RT; Path=/auth/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000')
    assert.equal(setCookie(res, cookie && Object.keys(cookie)[0]), cleared)
    assert.equal(setCookie(res, '__Host-loc'), '__Host-loc=in; Path=/; Secure; SameSite=Lax; Max-Age=31536000')
    assert.ok(!setCookies(res).some((c) => c.includes('IT')), 'no ID token in a cookie')

    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://dev-auth-in.example.com/oauth2/token')
    assert.equal(calls[0].init.method, 'POST')
    assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from('inwebclient:in-secret').toString('base64'))
    const body = new URLSearchParams(calls[0].init.body)
    assert.equal(body.get('grant_type'), 'authorization_code')
    assert.equal(body.get('code'), 'the-code')
    assert.equal(body.get('code_verifier'), verifier)
    assert.equal(body.get('redirect_uri'), `${APP_ORIGIN}/auth/callback`)
    assert.equal(body.get('client_id'), 'inwebclient')
    assert.deepEqual(secretReads, ['superpower/dev/identity/in/web-client-secret'])
  })

  await t.test('callback: the client secret is read once per location', async () => {
    const lambda = fresh()
    const ok = { status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } }
    const { secretReads } = fakeUpstream(lambda, [ok, ok])
    for (let i = 0; i < 2; i++) {
      const { pkce, state, name, cookie, cleared } = await startSignin(lambda)
      await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }))
    }
    assert.equal(secretReads.length, 1)
  })

  await t.test('callback: a sign-in started in a second tab leaves the first one\'s working', async () => {
    const lambda = fresh()
    const ok = (n) => ({ status: 200, body: { access_token: `AT${n}`, refresh_token: `RT${n}`, expires_in: 300 } })
    const { calls } = fakeUpstream(lambda, [ok(1), ok(2)])
    const first = await startSignin(lambda)
    const second = await startSignin(lambda, 'eu')
    // The browser holds both cookies and sends both with each callback.
    const both = { ...first.cookie, ...second.cookie }
    const res1 = await invoke(lambda, request('/auth/callback', { querystring: `code=c1&state=${first.state}`, cookies: both }))
    assert.equal(header(res1, 'location'), `${APP_ORIGIN}/`)
    assert.equal(calls[0].url, 'https://dev-auth-in.example.com/oauth2/token')
    assert.equal(new URLSearchParams(calls[0].init.body).get('code_verifier'), first.verifier)
    assert.deepEqual(setCookies(res1).filter((c) => c.startsWith('__Host-pkce')), [first.cleared])
    const res2 = await invoke(lambda, request('/auth/callback', { querystring: `code=c2&state=${second.state}`, cookies: second.cookie }))
    assert.equal(header(res2, 'location'), `${APP_ORIGIN}/`)
    assert.equal(calls[1].url, 'https://dev-auth-eu.example.com/oauth2/token')
    assert.equal(new URLSearchParams(calls[1].init.body).get('code_verifier'), second.verifier)
    assert.equal(setCookie(res2, '__Host-loc'), '__Host-loc=eu; Path=/; Secure; SameSite=Lax; Max-Age=31536000')
  })

  await t.test('callback: a wrong or missing state, cookie or code never reaches Cognito', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda)
    const { pkce, state, name, cookie, cleared } = await startSignin(lambda)
    const otherState = 'A'.repeat(22)
    // [the request, the cookie it clears: only the one its state names, and none for a
    // state that isn't a state's shape]
    const cases = {
      'another state': [{ querystring: `code=c&state=${otherState}`, cookies: { ...cookie, '__Host-loc': 'in' } }, `__Host-pkce-${otherState}`],
      'a state that names no cookie': [{ querystring: 'code=c&state=other', cookies: { ...cookie, '__Host-loc': 'in' } }, null],
      'no state': [{ querystring: 'code=c', cookies: { ...cookie, '__Host-loc': 'in' } }, null],
      'no code': [{ querystring: `state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }, name],
      'no pkce cookie': [{ querystring: `code=c&state=${state}`, cookies: { '__Host-loc': 'in' } }, name],
      'a pkce cookie with extra parts': [{ querystring: `code=c&state=${state}`, cookies: { [name]: pkce + '.x', '__Host-loc': 'in' } }, name],
    }
    for (const [label, [req, clears]] of Object.entries(cases)) {
      const res = await invoke(lambda, request('/auth/callback', req))
      assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=signin_failed`, label)
      const pkceCookies = setCookies(res).filter((c) => c.startsWith('__Host-pkce'))
      assert.deepEqual(pkceCookies, clears ? [`${clears}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`] : [], label)
      assert.equal(setCookie(res, '__Host-access'), undefined, label)
    }
    assert.equal(calls.length, 0)
  })

  await t.test('callback: the code goes to the pool that started the sign-in, whatever __Host-loc says', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [{ status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } }])
    const { state, cookie } = await startSignin(lambda, 'eu')
    const res = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }))
    assert.equal(calls[0].url, 'https://dev-auth-eu.example.com/oauth2/token')
    assert.equal(setCookie(res, '__Host-loc'), '__Host-loc=eu; Path=/; Secure; SameSite=Lax; Max-Age=31536000')
  })

  await t.test('callback: the client is form-urlencoded before Basic (RFC 6749 2.3.1)', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [{ status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } }])
    lambda._deps.getSecret = async () => "a+b/c d!'"
    const { pkce, state, name, cookie, cleared } = await startSignin(lambda)
    await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: cookie }))
    assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from('inwebclient:a%2Bb%2Fc+d%21%27').toString('base64'))
  })

  await t.test('callback: managed login\'s error comes back as cancelled or signin_failed', async () => {
    const lambda = fresh()
    const { state, cleared } = await startSignin(lambda)
    const denied = await invoke(lambda, request('/auth/callback', { querystring: `error=access_denied&state=${state}` }))
    assert.equal(header(denied, 'location'), `${APP_ORIGIN}/?auth_error=cancelled`)
    assert.deepEqual(setCookies(denied).filter((c) => c.startsWith('__Host-pkce')), [cleared])
    const other = await invoke(lambda, request('/auth/callback', { querystring: 'error=server_error' }))
    assert.equal(header(other, 'location'), `${APP_ORIGIN}/?auth_error=signin_failed`)
  })

  await t.test('callback: a failed exchange or secret read sets no tokens', async () => {
    for (const answers of [[{ status: 400, body: { error: 'invalid_grant' } }], [new Error('timeout')], [{ status: 200, body: {} }]]) {
      const lambda = fresh()
      fakeUpstream(lambda, answers)
      const { pkce, state, name, cookie, cleared } = await startSignin(lambda)
      const res = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }))
      assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=signin_failed`)
      assert.equal(setCookie(res, '__Host-access'), undefined)
    }
    const lambda = fresh()
    fakeUpstream(lambda)
    lambda._deps.getSecret = async () => {
      throw new Error('AccessDenied')
    }
    const { pkce, state, name, cookie, cleared } = await startSignin(lambda)
    const res = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: { ...cookie, '__Host-loc': 'in' } }))
    assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=signin_failed`)
  })

  // --- refresh ---------------------------------------------------------------------

  const sameOrigin = { Origin: APP_ORIGIN }

  await t.test('refresh: GetTokensFromRefreshToken on the pool, new cookies, 204', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [
      { status: 200, body: { AuthenticationResult: { AccessToken: 'AT2', RefreshToken: 'RT2', IdToken: 'IT2', ExpiresIn: 300 } } },
    ])
    const res = await invoke(
      lambda,
      request('/auth/refresh', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'eu' }, headers: sameOrigin }),
    )
    assert.equal(res.status, '204')
    assert.equal(res.body, undefined)
    assert.equal(setCookie(res, '__Host-access'), '__Host-access=AT2; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300')
    assert.equal(setCookie(res, '__Secure-refresh'), '__Secure-refresh=RT2; Path=/auth/; Secure; HttpOnly; SameSite=Strict; Max-Age=2592000')
    assert.equal(calls[0].url, 'https://cognito-idp.eu-west-1.amazonaws.com/')
    assert.equal(calls[0].init.headers['X-Amz-Target'], 'AWSCognitoIdentityProviderService.GetTokensFromRefreshToken')
    assert.equal(calls[0].init.headers['Content-Type'], 'application/x-amz-json-1.1')
    assert.deepEqual(JSON.parse(calls[0].init.body), { RefreshToken: 'RT1', ClientId: 'euwebclient', ClientSecret: 'eu-secret' })
  })

  await t.test('refresh: without a new refresh token, the old cookie stays', async () => {
    const lambda = fresh()
    fakeUpstream(lambda, [{ status: 200, body: { AuthenticationResult: { AccessToken: 'AT2', ExpiresIn: 300 } } }])
    const res = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' } }))
    assert.equal(res.status, '204')
    assert.equal(setCookie(res, '__Secure-refresh'), undefined)
  })

  await t.test('refresh: no session, or a token Cognito refuses, is a 401 that clears the token cookies', async () => {
    const cleared = (res) => {
      assert.equal(setCookie(res, '__Host-access'), '__Host-access=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
      assert.equal(setCookie(res, '__Secure-refresh'), '__Secure-refresh=; Path=/auth/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
      assert.equal(setCookie(res, '__Host-loc'), undefined, 'the remembered location stays')
    }
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [{ status: 400, body: { __type: 'NotAuthorizedException' } }])
    for (const cookies of [{}, { '__Secure-refresh': 'RT1' }, { '__Secure-refresh': 'RT1', '__Host-loc': 'xx' }]) {
      const res = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies }))
      assert.equal(res.status, '401')
      assert.equal(JSON.parse(res.body).detail.code, 'not_signed_in')
      cleared(res)
    }
    assert.equal(calls.length, 0)
    const refused = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' } }))
    assert.equal(refused.status, '401')
    assert.equal(JSON.parse(refused.body).detail.code, 'session_ended')
    cleared(refused)
    for (const type of ['UserNotFoundException', 'com.amazonaws.cognito#RefreshTokenReuseException']) {
      const again = fresh()
      fakeUpstream(again, [{ status: 400, body: { __type: type } }])
      const res = await invoke(again, request('/auth/refresh', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' } }))
      assert.equal(res.status, '401', type)
      cleared(res)
    }
  })

  await t.test("refresh: Cognito down or throttling is a 503 that keeps the session", async () => {
    const answers = [
      new Error('timeout'),
      { status: 500, body: { __type: 'InternalErrorException' } },
      // Cognito throttles, and refuses a misconfigured call, with a 400.
      { status: 400, body: { __type: 'TooManyRequestsException' } },
      { status: 400, body: { __type: 'InvalidParameterException' } },
      { status: 400, body: {} },
      { status: 200, body: {} },
    ]
    for (const answer of answers) {
      const lambda = fresh()
      fakeUpstream(lambda, [answer])
      const res = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' } }))
      assert.equal(res.status, '503')
      assert.equal(setCookies(res).length, 0)
    }
  })

  await t.test("refresh: a client secret Cognito refuses is a 503, and it's read again", async () => {
    const lambda = fresh()
    const refused = {
      status: 400,
      body: { __type: 'NotAuthorizedException', message: 'Unable to verify secret hash for client inwebclient' },
    }
    const ok = { status: 200, body: { AuthenticationResult: { AccessToken: 'AT2', ExpiresIn: 300 } } }
    const { secretReads } = fakeUpstream(lambda, [refused, ok])
    const cookies = { '__Secure-refresh': 'RT1', '__Host-loc': 'in' }
    const res = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies }))
    assert.equal(res.status, '503')
    assert.equal(JSON.parse(res.body).detail.code, 'refresh_unavailable')
    assert.equal(setCookies(res).length, 0, 'the session stays')
    const again = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies }))
    assert.equal(again.status, '204')
    assert.equal(secretReads.length, 2, 'the refused secret was dropped, not kept')
  })

  await t.test("callback: a client secret the token endpoint refuses is read again at the next sign-in", async () => {
    const lambda = fresh()
    const refused = { status: 401, body: { error: 'invalid_client' } }
    const ok = { status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } }
    const { secretReads } = fakeUpstream(lambda, [refused, ok])
    const first = await startSignin(lambda)
    const res = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${first.state}`, cookies: first.cookie }))
    assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=signin_failed`)
    const second = await startSignin(lambda)
    const again = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${second.state}`, cookies: second.cookie }))
    assert.equal(header(again, 'location'), `${APP_ORIGIN}/`)
    assert.equal(secretReads.length, 2, 'the refused secret was dropped, not kept')
  })

  await t.test('callback: any other refusal keeps the secret', async () => {
    const lambda = fresh()
    const ok = { status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } }
    const { secretReads } = fakeUpstream(lambda, [{ status: 400, body: { error: 'invalid_grant' } }, ok])
    for (let i = 0; i < 2; i++) {
      const { state, cookie } = await startSignin(lambda)
      await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: cookie }))
    }
    assert.equal(secretReads.length, 1)
  })

  // --- signout ---------------------------------------------------------------------

  await t.test('signout: revokes, clears the token cookies, 303 to managed login logout', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [{ status: 200, body: {} }])
    const res = await invoke(
      lambda,
      request('/auth/signout', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in', '__Host-access': 'AT' }, headers: sameOrigin }),
    )
    assert.equal(res.status, '303')
    const target = new URL(header(res, 'location'))
    assert.equal(target.origin + target.pathname, 'https://dev-auth-in.example.com/logout')
    assert.equal(target.searchParams.get('client_id'), 'inwebclient')
    assert.equal(target.searchParams.get('logout_uri'), `${APP_ORIGIN}/`)
    assert.equal(setCookie(res, '__Host-access'), '__Host-access=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
    assert.equal(setCookie(res, '__Secure-refresh'), '__Secure-refresh=; Path=/auth/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
    assert.equal(calls[0].url, 'https://dev-auth-in.example.com/oauth2/revoke')
    assert.equal(calls[0].init.headers.Authorization, 'Basic ' + Buffer.from('inwebclient:in-secret').toString('base64'))
    assert.equal(new URLSearchParams(calls[0].init.body).get('token'), 'RT1')
  })

  await t.test('signout: a client secret the revoke refuses is read again next time', async () => {
    const lambda = fresh()
    const { secretReads } = fakeUpstream(lambda, [{ status: 401, body: { error: 'invalid_client' } }, { status: 200, body: {} }])
    const cookies = { '__Secure-refresh': 'RT1', '__Host-loc': 'in' }
    for (let i = 0; i < 2; i++) {
      const res = await invoke(lambda, request('/auth/signout', { method: 'POST', cookies, headers: sameOrigin }))
      assert.equal(res.status, '303')
    }
    assert.equal(secretReads.length, 2)
  })

  await t.test('signout: a failed revoke still signs out; no location goes back to the app', async () => {
    const lambda = fresh()
    fakeUpstream(lambda, [new Error('timeout')])
    const res = await invoke(lambda, request('/auth/signout', { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' } }))
    assert.equal(res.status, '303')
    assert.ok(header(res, 'location').startsWith('https://dev-auth-in.example.com/logout?'))
    const none = await invoke(lambda, request('/auth/signout', { method: 'POST' }))
    assert.equal(none.status, '303')
    assert.equal(header(none, 'location'), `${APP_ORIGIN}/`)
    assert.equal(setCookies(none).length, 2)
  })

  await t.test("signout: without the location cookie, every pool is asked to revoke the token", async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda, [{ status: 200, body: {} }, { status: 400, body: { error: 'invalid_request' } }])
    const res = await invoke(lambda, request('/auth/signout', { method: 'POST', cookies: { '__Secure-refresh': 'RT1' } }))
    assert.equal(res.status, '303')
    assert.equal(header(res, 'location'), `${APP_ORIGIN}/`)
    assert.equal(setCookies(res).length, 2)
    assert.deepEqual(calls.map((c) => c.url).sort(), [
      'https://dev-auth-eu.example.com/oauth2/revoke',
      'https://dev-auth-in.example.com/oauth2/revoke',
    ])
    for (const call of calls) assert.equal(new URLSearchParams(call.init.body).get('token'), 'RT1')
  })

  // --- passkey ---------------------------------------------------------------------

  await t.test("passkey: redirects to the session's location's add-a-passkey page", async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda)
    const res = await invoke(lambda, request('/auth/passkey', { cookies: { '__Host-loc': 'eu' } }))
    assert.equal(res.status, '302')
    const target = new URL(header(res, 'location'))
    assert.equal(target.origin + target.pathname, 'https://dev-auth-eu.example.com/passkeys/add')
    assert.equal(target.searchParams.get('client_id'), 'euwebclient')
    assert.equal(target.searchParams.get('redirect_uri'), `${APP_ORIGIN}/AccountSettings`)
    assert.equal(header(res, 'cache-control'), 'no-store')
    assert.deepEqual(setCookies(res), [])
    assert.equal(calls.length, 0)
  })

  await t.test('passkey: no session location goes back to the app', async () => {
    for (const cookies of [{}, { '__Host-loc': 'xx' }]) {
      const res = await invoke(fresh(), request('/auth/passkey', { cookies }))
      assert.equal(res.status, '302')
      assert.equal(header(res, 'location'), `${APP_ORIGIN}/?auth_error=unknown_location`)
    }
  })

  await t.test('passkey: GET only', async () => {
    const res = await invoke(fresh(), request('/auth/passkey', { method: 'POST', cookies: { '__Host-loc': 'in' } }))
    assert.equal(res.status, '405')
    assert.equal(header(res, 'allow'), 'GET')
  })

  // --- routing and CSRF ------------------------------------------------------------

  await t.test('a POST from another site is refused (403) and never reaches Cognito', async () => {
    const lambda = fresh()
    const { calls } = fakeUpstream(lambda)
    for (const uri of ['/auth/refresh', '/auth/signout']) {
      for (const headers of [{ Origin: 'https://evil.example.com' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null' }]) {
        const res = await invoke(lambda, request(uri, { method: 'POST', cookies: { '__Secure-refresh': 'RT1', '__Host-loc': 'in' }, headers }))
        assert.equal(res.status, '403', `${uri} ${JSON.stringify(headers)}`)
        assert.equal(JSON.parse(res.body).detail.code, 'cross_site_request')
        assert.equal(setCookies(res).length, 0)
      }
    }
    assert.equal(calls.length, 0)
  })

  await t.test('an unknown path is a 404; a wrong method is a 405', async () => {
    const lambda = fresh()
    assert.equal((await invoke(lambda, request('/auth/other'))).status, '404')
    assert.equal((await invoke(lambda, request('/auth/signin/x'))).status, '404')
    const wrong = await invoke(lambda, request('/auth/refresh'))
    assert.equal(wrong.status, '405')
    assert.equal(header(wrong, 'allow'), 'POST')
    assert.equal((await invoke(lambda, request('/auth/signin', { method: 'POST', querystring: 'location=in' }))).status, '405')
    // A HEAD or a prefetch would spend the code, or replace a sign-in's PKCE cookie.
    for (const uri of ['/auth/callback', '/auth/signin']) {
      assert.equal((await invoke(lambda, request(uri, { method: 'HEAD', querystring: 'location=in&code=c&state=s' }))).status, '405', uri)
    }
  })

  // --- a public client (the local stack's stand-in, docs/cognito-auth-plan.md 6.3 mode 2) --

  await t.test('a pool without secret_name uses its client with no secret', async () => {
    const localPools = {
      in: { domain: 'local-auth-in.example.com', region: 'ap-south-1', client_id: 'inlocalclient' },
    }
    const localOrigin = 'http://localhost:5173'
    const lambda = loadLambda(renderTemplate(TEMPLATE_PATH, { pools: localPools, app_origin: localOrigin }))
    const { calls, secretReads } = fakeUpstream(lambda, [
      { status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } },
      { status: 200, body: { AuthenticationResult: { AccessToken: 'AT2', ExpiresIn: 300 } } },
      { status: 200, body: {} },
    ])

    // The code exchange: no Basic authentication, the client named in the body.
    const signin = await invoke(lambda, request('/auth/signin', { querystring: 'location=in' }))
    const state = new URL(header(signin, 'location')).searchParams.get('state')
    const name = `__Host-pkce-${state}`
    const pkce = setCookie(signin, name).split(';')[0].slice(name.length + 1)
    const res = await invoke(lambda, request('/auth/callback', { querystring: `code=c&state=${state}`, cookies: { [name]: pkce } }))
    assert.equal(res.status, '302')
    assert.equal(header(res, 'location'), `${localOrigin}/`)
    assert.equal(setCookie(res, '__Host-access'), '__Host-access=AT; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300')
    assert.equal(calls[0].url, 'https://local-auth-in.example.com/oauth2/token')
    assert.equal(calls[0].init.headers.Authorization, undefined)
    assert.equal(new URLSearchParams(calls[0].init.body).get('client_id'), 'inlocalclient')

    // The refresh: no ClientSecret in the body.
    const cookies = { '__Host-loc': 'in', '__Secure-refresh': 'RT' }
    const refreshed = await invoke(lambda, request('/auth/refresh', { method: 'POST', cookies, headers: { Origin: localOrigin } }))
    assert.equal(refreshed.status, '204')
    assert.deepEqual(JSON.parse(calls[1].init.body), { RefreshToken: 'RT', ClientId: 'inlocalclient' })

    // The revoke: no Basic authentication either.
    const out = await invoke(lambda, request('/auth/signout', { method: 'POST', cookies, headers: { Origin: localOrigin } }))
    assert.equal(out.status, '303')
    assert.equal(calls[2].url, 'https://local-auth-in.example.com/oauth2/revoke')
    assert.equal(calls[2].init.headers.Authorization, undefined)
    assert.equal(new URLSearchParams(calls[2].init.body).get('client_id'), 'inlocalclient')

    assert.equal(calls.length, 3)
    assert.deepEqual(secretReads, [], 'nothing read from Secrets Manager')
  })
})
