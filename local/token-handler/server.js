'use strict'

// The local stack's stand-in for the edge token handler (docs/cognito-auth-plan.md 6.3,
// mode 2): the same code as Lambda@Edge's /auth/* function
// (infra-live-edge/functions/token-handler-lambda.js.tpl, plan 5.1), run as a plain HTTP
// server behind the local gateway, against the `local` identity environment's real pools
// and their public `local` client. So sign-in, Google, passkeys and MFA are managed login's
// own screens, as deployed; only the API behind them runs on this machine.
//
//   docker compose -f docker-compose.yml -f docker-compose.cognito.yml up -d --build
//
// (docker-compose.cognito.yml runs this as the `local-signin` service, in place of mode 1's
// dev-only form, so the gateway's /auth/* route is the same in both modes.)
//
// What differs from the edge, and why:
// - The template's two inputs are filled in here, not by Terraform's templatefile(): the
//   template has no other interpolation, and render() refuses one that appears
//   (server.test.js checks the result against Terraform's own render).
// - The pools come from TOKEN_HANDLER_POOLS (location => { domain, region, client_id }, no
//   secret_name: the `local` client is public), which moto-setup writes to
//   /cognito/cognito.env from the identity stack's SSM parameters (scripts/local-aws-setup.py).
// - The cookies get the local names every service reads with APP_ENV=local
//   (backend/common/cookies.py: access, refresh, loc), without `Secure`, as mode 1's sign-in
//   sets them: the app runs on plain http://localhost, where browsers drop prefixed cookies.
//   The handler itself keeps its deployed names; translating happens on the way in and out.
// - GET /health answers 200, for the compose health check.
//
// Settings (environment): TOKEN_HANDLER_POOLS, APP_ORIGIN (the app as the browser reaches
// it, http://localhost:5173), TOKEN_HANDLER_TEMPLATE (the .tpl's path) and PORT (8000).

const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')

// The template's inputs, exactly as the .tpl writes them.
const INPUTS = {
  pools: '${jsonencode(pools)}',
  app_origin: '${jsonencode(app_origin)}',
}

// Deployed name => local name (backend/common/cookies.py), and the PKCE cookies' prefix.
const COOKIE_NAMES = {
  '__Host-access': 'access',
  '__Secure-refresh': 'refresh',
  '__Host-loc': 'loc',
}
const DEPLOYED_PKCE_PREFIX = '__Host-pkce-'
const LOCAL_PKCE_PREFIX = 'pkce-'
const LOCAL_TO_DEPLOYED = Object.fromEntries(Object.entries(COOKIE_NAMES).map(([d, l]) => [l, d]))

// The template with its inputs filled in. JSON is a JavaScript expression, as jsonencode()'s
// output is; anything else templatefile() would have interpreted is refused.
function render(template, inputs) {
  let out = template
  for (const [name, placeholder] of Object.entries(INPUTS)) {
    if (!out.includes(placeholder)) throw new Error(`the template no longer has ${placeholder}`)
    if (!(name in inputs)) throw new Error(`no value for the template's ${name}`)
    out = out.split(placeholder).join(JSON.stringify(inputs[name]))
  }
  const left = out.match(/\$\{|%\{/)
  if (left) throw new Error(`the template has an interpolation this stand-in doesn't fill: ${left[0]}`)
  return out
}

// Loads the rendered handler as a module of its own (its own secrets cache and deps).
function load(rendered) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-handler-'))
  const file = path.join(dir, 'index.js')
  fs.writeFileSync(file, rendered)
  try {
    return require(file)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// TOKEN_HANDLER_POOLS, checked: every location a { domain, region, client_id } of strings.
function parsePools(raw) {
  let pools
  try {
    pools = JSON.parse(raw || '')
  } catch (_) {
    throw new Error('TOKEN_HANDLER_POOLS must be a JSON object of location => { domain, region, client_id }')
  }
  if (!pools || typeof pools !== 'object' || Array.isArray(pools) || !Object.keys(pools).length) {
    throw new Error('TOKEN_HANDLER_POOLS has no pool: apply the local identity stack (docs/getting-started.md)')
  }
  for (const [location, pool] of Object.entries(pools)) {
    for (const field of ['domain', 'region', 'client_id']) {
      if (!pool || typeof pool[field] !== 'string' || !pool[field]) {
        throw new Error(`TOKEN_HANDLER_POOLS[${location}] has no ${field}`)
      }
    }
    if ('secret_name' in pool) throw new Error(`TOKEN_HANDLER_POOLS[${location}]: the local client has no secret`)
  }
  return pools
}

function toDeployedName(name) {
  if (name in LOCAL_TO_DEPLOYED) return LOCAL_TO_DEPLOYED[name]
  if (name.startsWith(LOCAL_PKCE_PREFIX)) return DEPLOYED_PKCE_PREFIX + name.slice(LOCAL_PKCE_PREFIX.length)
  return name
}

function toLocalName(name) {
  if (name in COOKIE_NAMES) return COOKIE_NAMES[name]
  if (name.startsWith(DEPLOYED_PKCE_PREFIX)) return LOCAL_PKCE_PREFIX + name.slice(DEPLOYED_PKCE_PREFIX.length)
  return name
}

// The browser's Cookie header, with the local names given their deployed ones.
function cookiesIn(header) {
  return header
    .split(';')
    .map((pair) => {
      const idx = pair.indexOf('=')
      if (idx < 0) return pair.trim()
      return toDeployedName(pair.slice(0, idx).trim()) + '=' + pair.slice(idx + 1).trim()
    })
    .filter(Boolean)
    .join('; ')
}

// A Set-Cookie the handler made, with its local name and without `Secure`.
function cookieOut(value) {
  const idx = value.indexOf('=')
  const renamed = toLocalName(value.slice(0, idx)) + value.slice(idx)
  return renamed
    .split('; ')
    .filter((attr) => attr !== 'Secure')
    .join('; ')
}

// node's request => the origin-request event CloudFront gives Lambda@Edge.
function toEvent(req) {
  const url = new URL(req.url, 'http://local')
  const headers = {}
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const key = req.rawHeaders[i]
    let value = req.rawHeaders[i + 1]
    const name = key.toLowerCase()
    if (name === 'cookie') value = cookiesIn(value)
    ;(headers[name] = headers[name] || []).push({ key, value })
  }
  return {
    Records: [{ cf: { request: { method: req.method, uri: url.pathname, querystring: url.search.slice(1), headers } } }],
  }
}

// The handler's response => node's.
function send(res, response) {
  const headers = {}
  for (const [name, values] of Object.entries(response.headers || {})) {
    const list = values.map((h) => (name === 'set-cookie' ? cookieOut(h.value) : h.value))
    headers[values[0].key] = name === 'set-cookie' ? list : list[0]
  }
  res.writeHead(Number(response.status), response.statusDescription, headers)
  res.end(response.body === undefined ? undefined : response.body)
}

function createServer(handler) {
  return http.createServer((req, res) => {
    if (req.url === '/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' })
      res.end('ok\n')
      return
    }
    // The handler's routes read no body; drain it so the connection can be reused.
    req.resume()
    handler(toEvent(req)).then(
      (response) => send(res, response),
      (err) => {
        console.error('token handler stand-in: ' + err.message)
        res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ detail: { code: 'auth_unavailable', msg: 'Service Unavailable.' } }))
      }
    )
  })
}

function main(environ = process.env) {
  const templatePath = environ.TOKEN_HANDLER_TEMPLATE || '/app/token-handler-lambda.js.tpl'
  const appOrigin = environ.APP_ORIGIN || 'http://localhost:5173'
  const pools = parsePools(environ.TOKEN_HANDLER_POOLS)
  const lambda = load(render(fs.readFileSync(templatePath, 'utf8'), { pools, app_origin: appOrigin }))
  const port = Number(environ.PORT || 8000)
  createServer(lambda.handler).listen(port, () => {
    console.log(`token handler stand-in on :${port} for ${appOrigin}, locations ${Object.keys(pools).sort().join(', ')}`)
  })
}

if (require.main === module) main()

module.exports = { render, load, parsePools, cookiesIn, cookieOut, toEvent, createServer }
