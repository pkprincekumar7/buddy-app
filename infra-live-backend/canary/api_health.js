// CloudWatch Synthetics canary: this region's API health, straight at its ALB
// (production-readiness review, OBS-01 fix 8). Runs on syn-nodejs-puppeteer
// (infra-live-backend/terraform/canary.tf), every 5 minutes.
//
// /api/health through CloudFront reaches only the region Lambda@Edge routes it to, so
// each region's canary calls its own ALB, by its internal name, with the X-Origin-Verify
// header the listener rule asks for (alb.tf). The secret is read from SSM at run time,
// never put in the canary's code or environment, and the request and response headers
// are kept out of the run's report and artifacts.
//
// Plain Node, no dependencies: `Synthetics` and the AWS SDK come with the runtime and are
// loaded only in the handler, so api_health.test.js can run the rest anywhere.

"use strict";

const ORIGIN_VERIFY_HEADER = "X-Origin-Verify";

// The request the step sends: HTTPS to the ALB's name (its certificate covers it).
function buildRequest({ host, path, secret }) {
  if (!host) throw new Error("ALB_HOST is not set");
  if (!path || !path.startsWith("/")) throw new Error("HEALTH_PATH must start with /");
  if (!secret) throw new Error("the origin-verify secret is empty");
  return {
    hostname: host,
    method: "GET",
    path,
    port: 443,
    protocol: "https:",
    headers: { [ORIGIN_VERIFY_HEADER]: secret, "User-Agent": "superpower-api-canary" },
  };
}

// What the run reports: nothing about the headers or bodies, whatever the defaults.
const STEP_CONFIG = {
  includeRequestHeaders: false,
  includeResponseHeaders: false,
  includeRequestBody: false,
  includeResponseBody: false,
  restrictedHeaders: [ORIGIN_VERIFY_HEADER.toLowerCase()],
  continueOnHttpStepFailure: false,
};

// A 200 passes. A 403 is the listener's fixed answer to a missing or wrong header, so it
// names that; anything else is the service or the load balancer failing.
function checkStatus(statusCode) {
  if (statusCode === 200) return;
  if (statusCode === 403) {
    throw new Error("403: the ALB refused the X-Origin-Verify header (a rotation not applied to this region yet?)");
  }
  throw new Error(`health returned ${statusCode}, expected 200`);
}

// The step's callback: reads the response to its end, then checks the status.
function validate(res) {
  return new Promise((resolve, reject) => {
    res.on("data", () => {});
    res.on("error", reject);
    res.on("end", () => {
      try {
        checkStatus(res.statusCode);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function readSecret(ssm, GetParameterCommand, name) {
  if (!name) throw new Error("ORIGIN_VERIFY_PARAMETER is not set");
  const out = await ssm.send(new GetParameterCommand({ Name: name, WithDecryption: true }));
  return out.Parameter.Value;
}

async function run({ env, synthetics, ssm, GetParameterCommand }) {
  const secret = await readSecret(ssm, GetParameterCommand, env.ORIGIN_VERIFY_PARAMETER);
  const request = buildRequest({ host: env.ALB_HOST, path: env.HEALTH_PATH, secret });
  await synthetics.executeHttpStep("api-health", request, validate, STEP_CONFIG);
}

exports.handler = async () => {
  /* eslint-disable global-require */
  const synthetics = require("Synthetics");
  const { SSMClient, GetParameterCommand } = require("@aws-sdk/client-ssm");
  /* eslint-enable global-require */
  return run({ env: process.env, synthetics, ssm: new SSMClient({}), GetParameterCommand });
};

exports._test = { buildRequest, checkStatus, validate, run, STEP_CONFIG, ORIGIN_VERIFY_HEADER };
