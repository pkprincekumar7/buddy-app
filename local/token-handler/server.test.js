'use strict'

// Tests for server.js, the local stack's stand-in for the edge token handler
// (docs/cognito-auth-plan.md 6.3, mode 2). Cognito is a fake; the handler is the real
// template, filled in by server.js and checked against Terraform's own render.
//
// Run with: node --test local/token-handler/server.test.js

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { skipWithoutTerraform, renderTemplate } = require('../../infra-live-edge/functions/render-template')
const { render, load, parsePools, cookiesIn, cookieOut, createServer } = require('./server')

const TEMPLATE_PATH = path.join(__dirname, '../../infra-live-edge/functions/token-handler-lambda.js.tpl')
const TEMPLATE = fs.readFileSync(TEMPLATE_PATH, 'utf8')
const APP_ORIGIN = 'http://localhost:5173'
const POOLS = {
  in: { domain: 'local-auth-in.example.com', region: 'ap-south-1', client_id: 'inlocalclient' },
  me: { domain: 'local-auth-me.example.com', region: 'ap-south-1', client_id: 'melocalclient' },
}
const CONSTANT_LINE = /^const (POOLS|APP_ORIGIN) = (.*)$/

test('render fills in the template as Terraform does', { skip: skipWithoutTerraform() }, () => {
  const ours = render(TEMPLATE, { pools: POOLS, app_origin: APP_ORIGIN }).split('\n')
  const terraform = renderTemplate(TEMPLATE_PATH, { pools: POOLS, app_origin: APP_ORIGIN }).split('\n')
  assert.equal(ours.length, terraform.length)
  let constants = 0
  for (let i = 0; i < ours.length; i++) {
    const a = ours[i].match(CONSTANT_LINE)
    if (a) {
      // jsonencode escapes some characters JSON.stringify doesn't; the values are the same.
      const b = terraform[i].match(CONSTANT_LINE)
      assert.equal(b[1], a[1])
      assert.deepEqual(JSON.parse(a[2]), JSON.parse(b[2]))
      constants++
    } else {
      assert.equal(ours[i], terraform[i], `line ${i + 1}`)
    }
  }
  assert.equal(constants, 2)
})

test('render refuses a template it can\'t fill in whole', () => {
  assert.throws(() => render(TEMPLATE + '\nconst X = ${other}\n', { pools: POOLS, app_origin: APP_ORIGIN }), /\$\{/)
  assert.throws(() => render(TEMPLATE + '\n%{ if true }%{ endif }\n', { pools: POOLS, app_origin: APP_ORIGIN }), /%\{/)
  assert.throws(() => render('const POOLS = {}', { pools: POOLS, app_origin: APP_ORIGIN }), /no longer has/)
  assert.throws(() => render(TEMPLATE, { pools: POOLS }), /app_origin/)
})

test('parsePools takes only public clients with a domain, region and client id', () => {
  assert.deepEqual(parsePools(JSON.stringify(POOLS)), POOLS)
  for (const raw of [undefined, '', 'not json', '[]', '{}', 'null']) assert.throws(() => parsePools(raw), /TOKEN_HANDLER_POOLS/, String(raw))
  assert.throws(() => parsePools(JSON.stringify({ in: { domain: 'd', region: 'r' } })), /in\] has no client_id/)
  assert.throws(() => parsePools(JSON.stringify({ in: { ...POOLS.in, secret_name: 's' } })), /no secret/)
})

test('cookies: local names in, local names out without Secure', () => {
  assert.equal(
    cookiesIn('access=A; refresh=R; loc=in; pkce-abc=in.v; other=1'),
    '__Host-access=A; __Secure-refresh=R; __Host-loc=in; __Host-pkce-abc=in.v; other=1'
  )
  assert.equal(cookieOut('__Host-access=A; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300'), 'access=A; Path=/; HttpOnly; SameSite=Strict; Max-Age=300')
  assert.equal(cookieOut('__Secure-refresh=; Path=/auth/; Secure; HttpOnly; SameSite=Strict; Max-Age=0'), 'refresh=; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=0')
  assert.equal(cookieOut('__Host-pkce-abc=in.v; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=600'), 'pkce-abc=in.v; Path=/; HttpOnly; SameSite=Lax; Max-Age=600')
})

// A running stand-in on a free port, with Cognito faked.
async function standIn(answers) {
  const lambda = load(render(TEMPLATE, { pools: POOLS, app_origin: APP_ORIGIN }))
  const calls = []
  lambda._deps.fetch = async (url, init) => {
    calls.push({ url, init })
    const answer = answers.shift()
    if (!answer) throw new Error('unexpected fetch ' + url)
    return { ok: answer.status < 300, status: answer.status, json: async () => answer.body }
  }
  lambda._deps.getSecret = async () => {
    throw new Error('a public client reads no secret')
  }
  const server = createServer(lambda.handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, calls, close: () => new Promise((resolve) => server.close(resolve)) }
}

function cookieValues(res) {
  return res.headers.getSetCookie()
}

test('a sign-in, a refresh and a sign-out through the stand-in', async () => {
  const s = await standIn([
    { status: 200, body: { access_token: 'AT', refresh_token: 'RT', expires_in: 300 } },
    { status: 200, body: { AuthenticationResult: { AccessToken: 'AT2', ExpiresIn: 300 } } },
    { status: 200, body: {} },
  ])
  try {
    const health = await fetch(`${s.base}/health`)
    assert.equal(health.status, 200)

    // Sign in: to the location's managed login, with the local PKCE cookie.
    const signin = await fetch(`${s.base}/auth/signin?location=in`, { redirect: 'manual' })
    assert.equal(signin.status, 302)
    const authorize = new URL(signin.headers.get('location'))
    assert.equal(authorize.origin, 'https://local-auth-in.example.com')
    assert.equal(authorize.searchParams.get('client_id'), 'inlocalclient')
    assert.equal(authorize.searchParams.get('redirect_uri'), `${APP_ORIGIN}/auth/callback`)
    const state = authorize.searchParams.get('state')
    const [pkce] = cookieValues(signin)
    assert.match(pkce, new RegExp(`^pkce-${state}=in\\.[A-Za-z0-9_-]+; Path=/; HttpOnly; SameSite=Lax; Max-Age=600$`))

    // The callback: the browser sends the local cookie back; the stand-in sets local names.
    const callback = await fetch(`${s.base}/auth/callback?code=c&state=${state}`, {
      redirect: 'manual',
      headers: { Cookie: pkce.split(';')[0] },
    })
    assert.equal(callback.status, 302)
    assert.equal(callback.headers.get('location'), `${APP_ORIGIN}/`)
    assert.deepEqual(cookieValues(callback).sort(), [
      'access=AT; Path=/; HttpOnly; SameSite=Strict; Max-Age=300',
      'loc=in; Path=/; SameSite=Lax; Max-Age=31536000',
      `pkce-${state}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
      'refresh=RT; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=2592000',
    ])
    assert.equal(s.calls[0].url, 'https://local-auth-in.example.com/oauth2/token')
    assert.equal(s.calls[0].init.headers.Authorization, undefined)

    // The refresh, from the app's own origin.
    const session = { Cookie: 'loc=in; refresh=RT', Origin: APP_ORIGIN }
    const refreshed = await fetch(`${s.base}/auth/refresh`, { method: 'POST', headers: session })
    assert.equal(refreshed.status, 204)
    assert.deepEqual(cookieValues(refreshed), ['access=AT2; Path=/; HttpOnly; SameSite=Strict; Max-Age=300'])
    assert.deepEqual(JSON.parse(s.calls[1].init.body), { RefreshToken: 'RT', ClientId: 'inlocalclient' })

    // A POST from another site is refused, as at the edge.
    const crossSite = await fetch(`${s.base}/auth/refresh`, { method: 'POST', headers: { ...session, Origin: 'https://evil.example' } })
    assert.equal(crossSite.status, 403)

    // Sign out: revoke, clear the local cookies, then managed login's logout.
    const out = await fetch(`${s.base}/auth/signout`, { method: 'POST', redirect: 'manual', headers: session })
    assert.equal(out.status, 303)
    const logout = new URL(out.headers.get('location'))
    assert.equal(logout.origin + logout.pathname, 'https://local-auth-in.example.com/logout')
    assert.equal(logout.searchParams.get('logout_uri'), `${APP_ORIGIN}/`)
    assert.deepEqual(cookieValues(out).sort(), [
      'access=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
      'refresh=; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=0',
    ])
    assert.equal(s.calls[2].url, 'https://local-auth-in.example.com/oauth2/revoke')
    assert.equal(s.calls.length, 3)
  } finally {
    await s.close()
  }
})

test('an unknown path is the handler\'s 404; a handler that throws is a 503', async () => {
  const s = await standIn([])
  try {
    const res = await fetch(`${s.base}/auth/other`)
    assert.equal(res.status, 404)
    assert.equal((await res.json()).detail.code, 'not_found')
  } finally {
    await s.close()
  }
  const server = createServer(async () => {
    throw new Error('boom')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/signin`)
    assert.equal(res.status, 503)
    assert.equal((await res.json()).detail.code, 'auth_unavailable')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})
