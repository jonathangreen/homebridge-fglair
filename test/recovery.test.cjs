const {test, after, afterEach} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {FglairApi, FglairHttpError} = require('../dist/fglairApi');
const {HeatpumpAccessory} = require('../dist/platformAccessory');
const {FujitsuPlatformPlugin} = require('../dist/platform');

const realFetch = global.fetch;
const log = {debug() {}, info() {}, warn() {}, error() {}};
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fglair-recovery-'));
const tokens = {access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 3600};
let sequence = 0;

function api(expires = 0, logger = log) {
  const tokenPath = path.join(directory, String(sequence++));
  fs.writeFileSync(tokenPath, JSON.stringify({access: 'old-access', refresh: 'old-refresh', expires}));
  return new FglairApi('test@example.invalid', 'test-password', logger, tokenPath);
}

// Object.create skips field initializers, so give bare accessories their default update state.
function bareAccessory() {
  const accessory = Object.create(HeatpumpAccessory.prototype);
  Object.assign(accessory, {
    updating: false,
    retryAfter: 0,
    failures: 0,
    pendingInput: false,
    local_state: {getInitialized() { return {}; }},
  });
  return accessory;
}

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    body: {async cancel() {}},
    async json() { return body; },
  };
}

afterEach(() => { global.fetch = realFetch; });
after(() => { fs.rmSync(directory, {recursive: true, force: true}); });

for (const status of [400, 401, 403, 404, 422]) {
  test(`rejected refresh (${status}) falls back to login without logging tokens`, async () => {
    const messages = [];
    const client = api(0, {...log, debug: (...args) => messages.push(args)});
    const urls = [];
    global.fetch = async url => {
      urls.push(url);
      return url.includes('refresh_token') ? response(status, {}) : response(200, tokens);
    };
    await client.authenticate();
    assert.equal(client.tokens.access, tokens.access_token);
    assert.equal(urls.length, 2);
    assert.match(urls[1], /sign_in/);
    assert(!JSON.stringify(messages).includes(tokens.access_token));
    assert(!JSON.stringify(messages).includes(tokens.refresh_token));
  });
}

test('parallel requests share one token refresh', async () => {
  const client = api();
  let calls = 0;
  global.fetch = async () => {
    calls++;
    await new Promise(setImmediate);
    return response(200, tokens);
  };
  await Promise.all([client.authenticate(), client.authenticate(), client.authenticate()]);
  assert.equal(calls, 1);
});

test('API 401 refreshes credentials and retries with the new token', async () => {
  const client = api(Date.now() + 3600000);
  let calls = 0;
  global.fetch = async (url, options) => {
    calls++;
    if (url.includes('refresh_token')) return response(200, tokens);
    if (options.headers.Authorization === 'auth_token old-access') return response(401, {});
    return response(200, [{device: {mac: 'ABC', dsn: 'test-device'}}]);
  };
  assert.equal((await client.getDevices()).abc.dsn, 'test-device');
  assert.equal(calls, 3);
});

test('repeated API 401 stops after one authenticated retry', async () => {
  const client = api(Date.now() + 3600000);
  let calls = 0;
  global.fetch = async url => {
    calls++;
    return url.includes('refresh_token') ? response(200, tokens) : response(401, {});
  };
  await assert.rejects(client.getDevices(), /HTTP 401/);
  assert.equal(calls, 3);
});

test('malformed token response does not overwrite saved credentials', async () => {
  const client = api();
  const saved = fs.readFileSync(client.tokenPath, 'utf8');
  global.fetch = async () => response(200, {});
  await assert.rejects(client.authenticate(), /invalid token response/);
  assert.equal(fs.readFileSync(client.tokenPath, 'utf8'), saved);
});

test('refresh outage preserves credentials and permits a later retry', async () => {
  const client = api();
  let calls = 0;
  global.fetch = async () => { calls++; return response(503, {}); };
  await assert.rejects(client.authenticate(), /HTTP 503/);
  assert.equal(calls, 1);
  assert.equal(client.tokens.refresh, 'old-refresh');
  global.fetch = async () => response(200, tokens);
  await client.authenticate();
  assert.equal(client.tokens.access, tokens.access_token);
});

test('invalid device lists and failed HTTP responses reject clearly', async () => {
  const client = api(Date.now() + 3600000);
  global.fetch = async () => response(503, {});
  await assert.rejects(client.getDevices(), /HTTP 503/);
  global.fetch = async () => response(200, {});
  await assert.rejects(client.getDevices(), /invalid device list/);
});

test('requests use a 15 second deadline and propagate timeout failures', async () => {
  const client = api(Date.now() + 3600000);
  const originalTimeout = AbortSignal.timeout;
  let deadline;
  AbortSignal.timeout = ms => { deadline = ms; return new AbortController().signal; };
  global.fetch = async (url, options) => {
    assert(options.signal instanceof AbortSignal);
    throw new Error('request timed out');
  };
  try {
    await assert.rejects(client.getDevices(), /request timed out/);
    assert.equal(deadline, 15000);
  } finally {
    AbortSignal.timeout = originalTimeout;
  }
});

test('poll failure is contained, backs off, then recovers', async () => {
  const accessory = bareAccessory();
  let calls = 0;
  let errors = 0;
  accessory.platform = {log: {error() { errors++; }}};
  accessory.updateLoop = async () => { if (++calls === 1) throw new Error('offline'); };
  await accessory.mainUpdateLoop();
  assert.equal(accessory.updating, false);
  assert(accessory.retryAfter > Date.now());
  await accessory.mainUpdateLoop();
  assert.equal(calls, 1);
  accessory.retryAfter = 0;
  await accessory.mainUpdateLoop();
  assert.equal(calls, 2);
  assert.equal(errors, 1);
});

test('slow updates do not overlap', async () => {
  const accessory = bareAccessory();
  let calls = 0;
  let finish;
  accessory.updateLoop = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const pending = accessory.mainUpdateLoop();
  await accessory.mainUpdateLoop();
  assert.equal(calls, 1);
  finish();
  await pending;
  assert.equal(accessory.updating, false);
});

test('failed property synchronization retries on the first poll after backoff', async () => {
  const accessory = bareAccessory();
  accessory.main_loop_counter = 29;
  accessory.local_state = {getInitialized() { return {}; }};
  accessory.remote_state = {setProperties(properties) { assert.deepEqual(properties, []); }};
  let calls = 0;
  accessory.platform = {log, DeviceApi: {
    async getDeviceProperties() {
      if (++calls === 1) throw new Error('offline');
      return [];
    },
  }};
  await accessory.mainUpdateLoop();
  assert.equal(calls, 1);
  accessory.retryAfter = 0;
  await accessory.mainUpdateLoop();
  assert.equal(calls, 2);
});

test('failed writes retain pending commands without replacing newer input', async () => {
  const accessory = bareAccessory();
  accessory.main_loop_counter = 0;
  accessory.dsn = 'test-device';
  const property = {
    pending: true,
    raw: 3,
    get value() { return this.raw; },
    set value(value) { this.raw = value; this.pending = true; },
    initialized() { return this.pending; },
    reset() { this.pending = false; },
  };
  accessory.local_state = {
    operation: property,
    getInitialized() { return property.pending ? {operation: property.value} : {}; },
  };
  accessory.platform = {log, DeviceApi: {async setDeviceProperties() { throw new Error('offline'); }}};
  await assert.rejects(accessory.updateLoop(), /offline/);
  assert.equal(property.pending, true);
  assert.equal(property.value, 3);
  accessory.platform.DeviceApi.setDeviceProperties = async () => {
    property.value = 7;
    throw new Error('offline');
  };
  await assert.rejects(accessory.updateLoop(), /offline/);
  assert.equal(property.value, 7);
});

function pendingWriteAccessory(setDeviceProperties) {
  const accessory = bareAccessory();
  accessory.main_loop_counter = 0;
  accessory.dsn = 'test-device';
  const property = {
    pending: true,
    raw: 3,
    get value() { return this.raw; },
    set value(value) { this.raw = value; this.pending = true; },
    initialized() { return this.pending; },
    reset() { this.pending = false; },
  };
  accessory.local_state = {
    operation: property,
    getInitialized() { return property.pending ? {operation: property.value} : {}; },
  };
  const counts = {syncs: 0, errors: 0};
  accessory.remoteSync = async () => { counts.syncs++; };
  accessory.platform = {log: {...log, error() { counts.errors++; }}, DeviceApi: {setDeviceProperties}};
  return {accessory, property, counts};
}

for (const status of [400, 404, 422]) {
  test(`writes rejected by FGLair (${status}) are dropped and state is resynced`, async () => {
    const {accessory, property, counts} = pendingWriteAccessory(async () => { throw new FglairHttpError(status); });
    await accessory.updateLoop();
    assert.equal(property.pending, false);
    assert.equal(counts.syncs, 1);
    assert.equal(counts.errors, 1);
  });
}

for (const status of [401, 408, 429, 500, 503]) {
  test(`writes that fail transiently (${status}) are retained`, async () => {
    const {accessory, property, counts} = pendingWriteAccessory(async () => { throw new FglairHttpError(status); });
    await assert.rejects(accessory.updateLoop(), new RegExp(`HTTP ${status}`));
    assert.equal(property.pending, true);
    assert.equal(property.value, 3);
    assert.equal(counts.syncs, 0);
  });
}

test('discovery does not retry when accessory setup fails', async () => {
  const platform = Object.create(FujitsuPlatformPlugin.prototype);
  platform.config = {name: 'Test', username: 'test', password: 'test', mac: 'abc'};
  platform.api = {
    hap: {uuid: {generate() { return 'test-uuid'; }}},
    platformAccessory: class { constructor() { throw new Error('setup failed'); } },
  };
  platform.accessories = [];
  const errors = [];
  platform.log = {...log, error: (...args) => errors.push(args.join(' '))};
  platform.DeviceApi = {
    async getDevices() { return {abc: {dsn: 'test-device'}}; },
    async getDeviceProperties() { return []; },
  };
  const originalTimeout = global.setTimeout;
  let retried = false;
  global.setTimeout = () => { retried = true; };
  try {
    await platform.discoverDevices();
  } finally {
    global.setTimeout = originalTimeout;
  }
  assert.equal(retried, false);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /setup failed/);
});

for (const stage of ['devices', 'properties']) {
  test(`discovery retries after ${stage} fails`, async () => {
    const platform = Object.create(FujitsuPlatformPlugin.prototype);
    platform.config = {name: 'Test', username: 'test', password: 'test', mac: 'abc'};
    platform.api = {hap: {uuid: {generate() { return 'test-uuid'; }}}};
    platform.accessories = [];
    platform.log = log;
    platform.DeviceApi = {
      async getDevices() {
        if (stage === 'devices') throw new Error('offline');
        return {abc: {dsn: 'test-device'}};
      },
      async getDeviceProperties() { throw new Error('offline'); },
    };
    const originalTimeout = global.setTimeout;
    let retry;
    let delay;
    global.setTimeout = (fn, ms) => { retry = fn; delay = ms; };
    try {
      await platform.discoverDevices();
      assert.equal(delay, 30000);
      assert.equal(typeof retry, 'function');
    } finally {
      global.setTimeout = originalTimeout;
    }
  });
}

for (const status of [408, 429]) {
  test(`transient refresh failure (${status}) keeps saved credentials without logging in`, async () => {
    const client = api();
    const urls = [];
    global.fetch = async url => { urls.push(url); return response(status, {}); };
    await assert.rejects(client.authenticate(), new RegExp(`HTTP ${status}`));
    assert.equal(urls.length, 1);
    assert.equal(client.tokens.refresh, 'old-refresh');
  });
}

test('a late 401 for a token that was already refreshed does not refresh again', async () => {
  const client = api(Date.now() + 3600000);
  let refreshes = 0;
  let oldTokenCalls = 0;
  let bothSent;
  const bothSentPromise = new Promise(resolve => { bothSent = resolve; });
  let refreshed;
  const refreshedPromise = new Promise(resolve => { refreshed = resolve; });
  global.fetch = async (url, options) => {
    if (url.includes('refresh_token')) {
      refreshes++;
      refreshed();
      return response(200, {...tokens, access_token: `access-${refreshes}`});
    }
    if (options.headers.Authorization === 'auth_token old-access') {
      // Both requests go out with the old token; the second 401 only arrives after the refresh.
      const call = ++oldTokenCalls;
      if (call === 2) bothSent();
      await bothSentPromise;
      if (call === 2) {
        await refreshedPromise;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return response(401, {});
    }
    return response(200, [{device: {mac: 'ABC', dsn: 'test-device'}}]);
  };
  const results = await Promise.all([client.getDevices(), client.getDevices()]);
  assert.equal(oldTokenCalls, 2);
  assert.equal(refreshes, 1);
  assert.equal(client.tokens.access, 'access-1');
  for (const devices of results) {
    assert.equal(devices.abc.dsn, 'test-device');
  }
});

test('saving tokens makes an existing token file private and leaves no temporary files', async () => {
  const client = api();
  fs.chmodSync(client.tokenPath, 0o644);
  global.fetch = async () => response(200, tokens);
  await client.authenticate();
  assert.equal(fs.statSync(client.tokenPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(client.tokenPath, 'utf8')).access, tokens.access_token);
  assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.tmp')), []);
});

const corruptTokenFiles = {
  'empty': '',
  'truncated': '{"access": "old-acc',
  'null': 'null',
  'wrongly typed': '{"access": 1, "refresh": null, "expires": "soon"}',
};
for (const [name, contents] of Object.entries(corruptTokenFiles)) {
  test(`${name} token file is ignored with a warning and triggers a fresh login`, async () => {
    const tokenPath = path.join(directory, String(sequence++));
    fs.writeFileSync(tokenPath, contents);
    const warnings = [];
    const logger = {...log, warn: (...args) => warnings.push(args)};
    const client = new FglairApi('test@example.invalid', 'test-password', logger, tokenPath);
    const urls = [];
    global.fetch = async url => { urls.push(url); return response(200, tokens); };
    await client.authenticate();
    assert.equal(warnings.length, 1);
    assert.equal(urls.length, 1);
    assert.match(urls[0], /sign_in/);
    assert.equal(client.tokens.access, tokens.access_token);
    assert(!JSON.stringify(warnings).includes('old-acc'));
  });
}

test('token file parse errors are logged without quoting the file', () => {
  const tokenPath = path.join(directory, String(sequence++));
  fs.writeFileSync(tokenPath, '{"access": secret-token');
  const warnings = [];
  const realParse = JSON.parse;
  // Node 20 and later quote part of the input in parse errors; simulate that on any version.
  JSON.parse = () => { throw new SyntaxError('Unexpected token \'s\', "secret-token" is not valid JSON'); };
  try {
    new FglairApi('test@example.invalid', 'test-password', {...log, warn: (...args) => warnings.push(args)}, tokenPath);
  } finally {
    JSON.parse = realParse;
  }
  assert.equal(warnings.length, 1);
  assert(!JSON.stringify(warnings).includes('secret'));
  assert.match(warnings[0].join(' '), /not valid JSON/);
});

test('a failed cleanup does not hide the error that stopped the token save', async () => {
  const client = api();
  global.fetch = async () => response(200, tokens);
  const {renameSync, rmSync} = fs;
  fs.renameSync = () => { throw new Error('rename failed'); };
  fs.rmSync = () => { throw new Error('cleanup failed'); };
  try {
    await assert.rejects(client.authenticate(), /rename failed/);
  } finally {
    fs.renameSync = renameSync;
    fs.rmSync = rmSync;
  }
});

test('rejected passwords are not sent again until a growing delay has passed', async () => {
  const client = api();
  const urls = [];
  let signIn = 401;
  global.fetch = async url => {
    urls.push(url);
    return url.includes('refresh_token') ? response(401, {}) : response(signIn, tokens);
  };
  await assert.rejects(client.authenticate(), /HTTP 401/);
  assert.equal(urls.filter(url => url.includes('sign_in')).length, 1);
  assert.equal(Math.round((client.loginBlockedUntil - Date.now()) / 1000), 60);

  // While blocked, a rejected refresh token does not lead to another password login.
  await assert.rejects(client.authenticate(), /rejected the username or password/);
  await assert.rejects(client.authenticate(), /rejected the username or password/);
  assert.equal(urls.filter(url => url.includes('sign_in')).length, 1);

  client.loginBlockedUntil = 0;
  await assert.rejects(client.authenticate(), /HTTP 401/);
  assert.equal(Math.round((client.loginBlockedUntil - Date.now()) / 1000), 120);

  client.loginBlockedUntil = 0;
  signIn = 200;
  await client.authenticate();
  assert.equal(client.tokens.access, tokens.access_token);
  assert.equal(client.loginFailures, 0);
  assert.equal(client.loginBlockedUntil, 0);
});

test('logins that fail for transient reasons do not block the next login', async () => {
  const client = api();
  global.fetch = async url => response(url.includes('refresh_token') ? 401 : 503, {});
  await assert.rejects(client.authenticate(), /HTTP 503/);
  assert.equal(client.loginBlockedUntil, 0);
});

test('missing token file logs in without a warning', async () => {
  const warnings = [];
  const logger = {...log, warn: (...args) => warnings.push(args)};
  const client = new FglairApi('test@example.invalid', 'test-password', logger, path.join(directory, String(sequence++)));
  global.fetch = async () => response(200, tokens);
  await client.authenticate();
  assert.equal(warnings.length, 0);
  assert.equal(client.tokens.access, tokens.access_token);
});

test('consecutive update failures back off exponentially up to five minutes, and success resets', async () => {
  const accessory = bareAccessory();
  accessory.platform = {log};
  let fail = true;
  accessory.updateLoop = async () => { if (fail) throw new Error('offline'); };
  const delays = [];
  for (let i = 0; i < 9; i++) {
    accessory.retryAfter = 0;
    const before = Date.now();
    await accessory.mainUpdateLoop();
    delays.push(Math.round((accessory.retryAfter - before) / 1000));
  }
  assert.deepEqual(delays, [5, 10, 20, 40, 80, 160, 300, 300, 300]);
  accessory.retryAfter = 0;
  fail = false;
  await accessory.mainUpdateLoop();
  assert.equal(accessory.failures, 0);
  assert.equal(accessory.retryAfter, 0);
  fail = true;
  const before = Date.now();
  await accessory.mainUpdateLoop();
  assert.equal(Math.round((accessory.retryAfter - before) / 1000), 5);
});

test('HomeKit input is sent immediately during a backoff', async () => {
  const accessory = bareAccessory();
  accessory.platform = {log};
  let calls = 0;
  accessory.updateLoop = async () => { calls++; throw new Error('offline'); };
  accessory.retryAfter = Date.now() + 60000;
  await accessory.mainUpdateLoop();
  assert.equal(calls, 0);
  const property = () => ({set normalized_value(value) { this.value = value; }});
  accessory.onSetState(21, property(), property(), 'TargetTemperature');
  await accessory.mainUpdateLoop();
  assert.equal(calls, 1);
  // The input has been consumed, so background polling waits out the backoff again.
  await accessory.mainUpdateLoop();
  assert.equal(calls, 1);
});

function pendingCommandAccessory() {
  const accessory = bareAccessory();
  const pending = {operation: 3};
  accessory.local_state = {getInitialized() { return {...pending}; }};
  accessory.platform = {log};
  accessory.updateLoop = async () => { throw new Error('offline'); };
  return {accessory, pending};
}

test('a command that failed to send is retried within 30 seconds, however long the backoff', async () => {
  const {accessory, pending} = pendingCommandAccessory();
  // A long outage has already pushed background polling out to five minutes.
  accessory.failures = 8;
  accessory.retryAfter = Date.now() + 200000;
  accessory.pendingInput = true;
  await accessory.mainUpdateLoop();
  assert.equal(accessory.failures, 8);
  assert(accessory.retryAfter - Date.now() <= 30000);

  // Scheduled retries of the command still count as failures, but stay 30 seconds apart.
  accessory.retryAfter = 0;
  await accessory.mainUpdateLoop();
  assert.equal(accessory.failures, 9);
  assert.equal(Math.round((accessory.retryAfter - Date.now()) / 1000), 30);

  // Once nothing is waiting to be sent, polling returns to the full backoff.
  delete pending.operation;
  accessory.retryAfter = 0;
  await accessory.mainUpdateLoop();
  assert.equal(Math.round((accessory.retryAfter - Date.now()) / 1000), 300);
});

test('a short backoff is not lengthened by a failed command', async () => {
  const {accessory} = pendingCommandAccessory();
  accessory.failures = 1;
  const retryAfter = Date.now() + 5000;
  accessory.retryAfter = retryAfter;
  accessory.pendingInput = true;
  await accessory.mainUpdateLoop();
  assert.equal(accessory.retryAfter, retryAfter);
});

test('repeated HomeKit input during an outage does not lengthen the backoff', async () => {
  const accessory = bareAccessory();
  accessory.platform = {log};
  let calls = 0;
  accessory.updateLoop = async () => { calls++; throw new Error('offline'); };
  accessory.failures = 3;
  const retryAfter = Date.now() + 20000;
  accessory.retryAfter = retryAfter;
  for (let i = 0; i < 10; i++) {
    accessory.pendingInput = true;
    await accessory.mainUpdateLoop();
  }
  assert.equal(calls, 10);
  assert.equal(accessory.failures, 3);
  assert(accessory.retryAfter <= retryAfter);
});
