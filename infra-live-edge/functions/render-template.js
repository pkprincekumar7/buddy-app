'use strict'

// Shared by the Lambda@Edge tests (jwt-validator-lambda.test.js,
// token-handler-lambda.test.js): renders a .tpl through real Terraform, as
// ../terraform/lambda_edge.tf does, so the tests run exactly what gets deployed rather
// than an imitation of templatefile(). Needs the terraform CLI on PATH: without it the tests
// skip locally, but fail on CI (CI=true) or with REQUIRE_TERRAFORM=1, so a runner that lost
// terraform can't pass them by running nothing.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

function terraformAvailable() {
  try {
    execFileSync('terraform', ['version'], { stdio: 'ignore' })
    return true
  } catch (_) {
    return false
  }
}

// The template's inputs go in as one JSON document, so nested maps and lists arrive as
// they do from Terraform's own values. Only the inputs given are defined:
// templatefile() fails on any other the template names, so a render also proves what
// can't be in the code (the X-Origin-Verify secret, the client secrets).
function renderTemplate(templatePath, vars) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-template-test-'))
  try {
    const tf = `
terraform {
  required_version = ">= 1.0.0"
}
output "rendered" {
  value = templatefile(${JSON.stringify(templatePath)}, jsondecode(${JSON.stringify(JSON.stringify(vars))}))
}
`
    fs.writeFileSync(path.join(dir, 'main.tf'), tf)
    execFileSync('terraform', ['init', '-input=false'], { cwd: dir, stdio: 'ignore' })
    execFileSync('terraform', ['apply', '-auto-approve', '-input=false'], { cwd: dir, stdio: 'ignore' })
    return execFileSync('terraform', ['output', '-raw', 'rendered'], { cwd: dir }).toString('utf8')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// Loads rendered code as a fresh module (its own module-level state). mkdtempSync makes
// an owner-only directory with an unpredictable name, so nothing else can plant the file
// that require() then runs.
function loadLambda(rendered) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-template-rendered-'))
  const modulePath = path.join(dir, 'index.js')
  fs.writeFileSync(modulePath, rendered)
  try {
    delete require.cache[require.resolve(modulePath)]
    return require(modulePath)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

// The `skip` option for a test that renders a template: false when terraform is there,
// a reason to skip when it isn't, and an error where the tests must run (CI, or
// REQUIRE_TERRAFORM=1).
function skipWithoutTerraform(env = process.env, available = terraformAvailable) {
  if (available()) return false
  if (env.CI === 'true' || env.REQUIRE_TERRAFORM === '1') {
    throw new Error('terraform CLI not found on PATH: these tests must run here (CI or REQUIRE_TERRAFORM=1)')
  }
  return 'terraform CLI not found on PATH'
}

module.exports = { terraformAvailable, skipWithoutTerraform, renderTemplate, loadLambda }
