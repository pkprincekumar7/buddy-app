// Maestro runScript helper: the stand-in API's control routes (e2e-stand-in/server.mts).
// It runs on this machine, not the device, so localhost is the stand-in on both platforms.
// Inputs come from the runScript's env:
//   ACTION=reset    SCENARIO=<name> WITH=a,b         a fresh scenario (subflows/start.yaml),
//                                                    with the server's BEHAVIOURS named
//   ACTION=fail     ROUTE="POST /auth/signin" STATUS=401 ONCE=true
//                   TIMES=2                          fails twice, then answers as before
//                   DETAIL='{"code":"…","msg":"…"}'  the error's detail, JSON or plain text
//   ACTION=slow     ROUTE=… MS=2000
//   ACTION=offline  ON=true|false                    every API request's connection dropped
//   ACTION=finish                                    a held generation finishes at its next poll
//   ACTION=sent     ROUTE=… EXPECTED='[{…}]'         fails unless the bodies the app sent to
//                                                    ROUTE, in order, are exactly EXPECTED;
//                   FIELD=params                     or another part of each call: params
//                                                    (the path's {…}), path or query
//                   WAIT_MS=3000                     keeps asking until they are, for a save
//                                                    the app sends after a pause (a debounce)
//   ACTION=calls    ROUTE=…                          output.calls: what the app sent
//   ACTION=missing                                   fails if a request had no stub

// An input the flow didn't give is undefined, or Maestro passes it through unexpanded.
const has = name => {
  const v = globalThis[name];
  return (
    v !== undefined &&
    v !== null &&
    v !== '' &&
    v !== 'undefined' &&
    !String(v).startsWith('${')
  );
};
const arg = (name, fallback) =>
  has(name) ? String(globalThis[name]) : fallback;
const base = arg('STAND_IN_URL', 'http://localhost:5299');

function call(method, path, body) {
  const options = { headers: { 'Content-Type': 'application/json' } };
  if (body !== undefined) options.body = JSON.stringify(body);
  const res =
    method === 'GET'
      ? http.get(base + path, options)
      : http.post(base + path, options);
  if (res.status >= 300) {
    throw new Error(
      `stand-in ${method} ${path} answered ${res.status}: ${res.body}`,
    );
  }
  return json(res.body);
}

function parsed(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return text;
  }
}

/** JSON with the keys sorted, so two values compare by content. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map(k => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

const callsTo = route =>
  call('GET', `/__e2e/calls?route=${encodeURIComponent(route)}`);

const action = arg('ACTION', '');
if (action === 'reset') {
  const extras = arg('WITH', '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  call('POST', '/__e2e/reset', {
    scenario: arg('SCENARIO', 'everythingDone'),
    with: extras,
  });
} else if (action === 'fail') {
  call('POST', '/__e2e/fail', {
    route: arg('ROUTE', ''),
    status: Number(arg('STATUS', '500')),
    detail: parsed(arg('DETAIL', 'Something went wrong')),
    once: arg('ONCE', 'false') === 'true',
    times: Number(arg('TIMES', '0')),
  });
} else if (action === 'slow') {
  call('POST', '/__e2e/slow', {
    route: arg('ROUTE', ''),
    ms: Number(arg('MS', '2000')),
  });
} else if (action === 'finish') {
  call('POST', '/__e2e/finish', {});
} else if (action === 'offline') {
  call('POST', '/__e2e/offline', { on: arg('ON', 'true') !== 'false' });
} else if (action === 'sent') {
  const route = arg('ROUTE', '');
  const field = arg('FIELD', 'body');
  const want = canonical(JSON.parse(arg('EXPECTED', '[]')));
  const sentNow = () => canonical(callsTo(route).map(c => c[field]));
  // No sleep in Maestro's JavaScript: each check is a request to the stand-in, so asking
  // again until the deadline is the wait.
  const deadline = Date.now() + Number(arg('WAIT_MS', '0'));
  let got = sentNow();
  while (got !== want && Date.now() < deadline) got = sentNow();
  if (got !== want) {
    throw new Error(`${route} was sent ${field} ${got}, expected ${want}`);
  }
} else if (action === 'calls') {
  output.calls = callsTo(arg('ROUTE', ''));
} else if (action === 'missing') {
  const missing = call('GET', '/__e2e/missing');
  if (missing.length > 0) {
    throw new Error(
      `requests with no stub (add them to the scenario): ${missing.join(', ')}`,
    );
  }
} else {
  throw new Error(`stand-in.js: unknown ACTION "${action}"`);
}
