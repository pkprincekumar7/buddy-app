// Tests for the API health canary (api_health.js). Node's built-in runner, no
// dependencies, no AWS: Synthetics and SSM are fakes.
//   node --test infra-live-backend/canary/api_health.test.js

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { buildRequest, checkStatus, validate, run, STEP_CONFIG } = require("./api_health.js")._test;

const ENV = {
  ALB_HOST: "superpower-internal-ap-south-1.example.com",
  HEALTH_PATH: "/api/health",
  ORIGIN_VERIFY_PARAMETER: "/superpower/prod/backend/ap-south-1/canary/origin_verify",
};

function fakeResponse(statusCode) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  setImmediate(() => {
    res.emit("data", Buffer.from("{}"));
    res.emit("end");
  });
  return res;
}

function fakes({ secret = "s3cret", status = 200 } = {}) {
  const calls = { ssm: [], steps: [] };
  class GetParameterCommand {
    constructor(input) {
      this.input = input;
    }
  }
  const ssm = {
    send: async (cmd) => {
      calls.ssm.push(cmd.input);
      return { Parameter: { Value: secret } };
    },
  };
  const synthetics = {
    executeHttpStep: async (name, request, callback, config) => {
      calls.steps.push({ name, request, config });
      await callback(fakeResponse(status));
    },
  };
  return { calls, ssm, synthetics, GetParameterCommand };
}

test("buildRequest: HTTPS GET to the ALB with the origin-verify header", () => {
  const r = buildRequest({ host: ENV.ALB_HOST, path: "/api/health", secret: "abc" });
  assert.equal(r.hostname, ENV.ALB_HOST);
  assert.equal(r.protocol, "https:");
  assert.equal(r.port, 443);
  assert.equal(r.method, "GET");
  assert.equal(r.path, "/api/health");
  assert.equal(r.headers["X-Origin-Verify"], "abc");
});

test("buildRequest: refuses a missing host, a bad path or an empty secret", () => {
  assert.throws(() => buildRequest({ host: "", path: "/api/health", secret: "x" }), /ALB_HOST/);
  assert.throws(() => buildRequest({ host: "h", path: "api/health", secret: "x" }), /HEALTH_PATH/);
  assert.throws(() => buildRequest({ host: "h", path: "/api/health", secret: "" }), /secret/);
});

test("checkStatus: 200 passes, 403 names the header, others fail", () => {
  assert.doesNotThrow(() => checkStatus(200));
  assert.throws(() => checkStatus(403), /X-Origin-Verify/);
  assert.throws(() => checkStatus(503), /503/);
  assert.throws(() => checkStatus(404), /404/);
});

test("validate: resolves on 200 once the body is read, rejects otherwise", async () => {
  await validate(fakeResponse(200));
  await assert.rejects(validate(fakeResponse(502)), /502/);
});

test("STEP_CONFIG: no headers or bodies in the report", () => {
  assert.equal(STEP_CONFIG.includeRequestHeaders, false);
  assert.equal(STEP_CONFIG.includeResponseHeaders, false);
  assert.equal(STEP_CONFIG.includeRequestBody, false);
  assert.equal(STEP_CONFIG.includeResponseBody, false);
  assert.deepEqual(STEP_CONFIG.restrictedHeaders, ["x-origin-verify"]);
});

test("run: reads the secret from SSM, decrypted, and sends one step", async () => {
  const f = fakes();
  await run({ env: ENV, ...f });
  assert.deepEqual(f.calls.ssm, [{ Name: ENV.ORIGIN_VERIFY_PARAMETER, WithDecryption: true }]);
  assert.equal(f.calls.steps.length, 1);
  assert.equal(f.calls.steps[0].name, "api-health");
  assert.equal(f.calls.steps[0].request.headers["X-Origin-Verify"], "s3cret");
  assert.equal(f.calls.steps[0].config, STEP_CONFIG);
});

test("run: fails the run on an unhealthy answer", async () => {
  await assert.rejects(run({ env: ENV, ...fakes({ status: 503 }) }), /503/);
});

test("run: fails without the parameter name", async () => {
  await assert.rejects(run({ env: { ...ENV, ORIGIN_VERIFY_PARAMETER: "" }, ...fakes() }), /ORIGIN_VERIFY_PARAMETER/);
});
