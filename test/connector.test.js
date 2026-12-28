'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startServer } = require('../server');

// The connector is remote file control, so every test runs against a throwaway
// workspace — never this repo — and pins every connector knob explicitly so the
// developer's own .env cannot change the outcome.
function makeWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nsn-connector-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'server.js'), "'use strict';\nconst x = 1;\nmodule.exports = { x };\n", 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'app.js'), "'use strict';\n// app\n", 'utf8');
  fs.writeFileSync(path.join(root, '.env'), 'API_KEY=super-secret-api-key\nHMAC_SECRET=super-secret-hmac\nPORT=3001\nCONNECTOR_TOKEN=token-abc\n', 'utf8');
  fs.mkdirSync(path.join(root, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'dep', 'index.js'), 'junk', 'utf8');
  return root;
}

function listen(server) {
  return new Promise((resolve) => server.once('listening', () => resolve(server.address().port)));
}

function request(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
          ...headers,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function rpc(port, token, method, params = {}, id = 1) {
  return request(port, 'POST', '/mcp', { token, body: { jsonrpc: '2.0', id, method, params } });
}

async function callTool(port, token, name, args = {}) {
  const res = await rpc(port, token, 'tools/call', { name, arguments: args });
  const text = res.json?.result?.content?.[0]?.text;
  return { http: res.status, payload: text ? JSON.parse(text) : null, isError: res.json?.result?.isError };
}

function startConnector(overrides = {}) {
  const root = makeWorkspace();
  const cfg = {
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'rest-api-key',
    HMAC_SECRET: 'test-hmac',
    PANEL_PASSWORD: 'panel-pass',
    DATA_DIR: path.join(root, 'data'),
    CONNECTOR_TOKEN: 'connector-token-123',
    CONNECTOR_ROOT: root,
    CONNECTOR_ALLOW_EXEC: '0',
    CONNECTOR_READONLY: '0',
    CONNECTOR_ALLOW_RESTART: '0',
    CONNECTOR_RATE_PER_MIN: '5000',
    CONNECTOR_DENY_GLOBS: '',
    AUTO_SYNC_SEC: '0',
    HEADLESS: '0',
    DISK_QUOTA_GB: '5',
    ...overrides,
  };
  const { server } = startServer(cfg);
  return { server, root, cfg };
}

test('connector is completely absent until a token is configured', async () => {
  const { server, root } = startConnector({ CONNECTOR_TOKEN: '' });
  const port = await listen(server);
  try {
    // 404, not 401: an unconfigured node must not advertise that a connector exists.
    assert.equal((await request(port, 'POST', '/mcp', { token: 'anything', body: {} })).status, 404);
    // the discovery hint must not advertise the endpoint either
    assert.equal((await request(port, 'GET', '/mcp')).status, 404);
    assert.equal((await request(port, 'GET', '/connector/status', { token: 'anything' })).status, 404);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP handshake, tool listing and bearer-token auth work', async () => {
  const { server, root } = startConnector();
  const port = await listen(server);
  try {
    assert.equal((await rpc(port, 'wrong-token', 'initialize')).status, 401);
    assert.equal((await rpc(port, '', 'tools/list')).status, 401);

    const init = await rpc(port, 'connector-token-123', 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.status, 200);
    assert.equal(init.json.result.serverInfo.name, 'night-storage-node');
    assert.ok(init.json.result.capabilities.tools, 'must advertise tool capability');
    assert.ok(init.json.result.instructions.includes('shell disabled'), 'must state its own limits');

    const list = await rpc(port, 'connector-token-123', 'tools/list');
    const names = list.json.result.tools.map((t) => t.name);
    for (const expected of ['fs_read', 'fs_write', 'fs_edit', 'deploy_pull', 'git_status', 'env_config', 'logs_tail']) {
      assert.ok(names.includes(expected), `missing tool ${expected}`);
    }
    assert.ok(!names.includes('shell_exec'), 'shell must not even be advertised while disabled');
    assert.ok(list.json.result.tools.every((t) => t.inputSchema && t.description));

    const unknown = await rpc(port, 'connector-token-123', 'methods/do-not-exist');
    assert.equal(unknown.json.error.code, -32601);

    const ping = await rpc(port, 'connector-token-123', 'ping');
    assert.deepEqual(ping.json.result, {});
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('files can be listed, read, created and edited over MCP', async () => {
  const { server, root } = startConnector();
  const port = await listen(server);
  try {
    const listed = await callTool(port, 'connector-token-123', 'fs_list', { path: '.' });
    const paths = listed.payload.items.map((i) => i.path);
    assert.ok(paths.includes('server.js') && paths.includes('src'), 'workspace files visible');
    assert.ok(!paths.includes('node_modules'), 'node_modules must be hidden');
    assert.ok(!paths.includes('.env'), '.env must be hidden');

    const read = await callTool(port, 'connector-token-123', 'fs_read', { path: 'server.js' });
    assert.ok(read.payload.content.includes("const x = 1;"));
    assert.equal(read.payload.totalLines, 4);

    const wrote = await callTool(port, 'connector-token-123', 'fs_write', { path: 'src/connector.js', content: "'use strict';\nmodule.exports = 42;\n" });
    assert.equal(wrote.payload.created, true);
    assert.equal(fs.readFileSync(path.join(root, 'src', 'connector.js'), 'utf8'), "'use strict';\nmodule.exports = 42;\n");

    const edited = await callTool(port, 'connector-token-123', 'fs_edit', { path: 'src/connector.js', find: '42', replace: '43' });
    assert.equal(edited.payload.replacements, 1);
    assert.ok(fs.readFileSync(path.join(root, 'src', 'connector.js'), 'utf8').includes('43'));

    const ambiguous = await callTool(port, 'connector-token-123', 'fs_edit', { path: 'src/connector.js', find: "'", replace: '"' });
    assert.match(ambiguous.payload.error, /matched \d+ places/, 'ambiguous find must be refused');
    const forced = await callTool(port, 'connector-token-123', 'fs_edit', { path: 'src/connector.js', find: "'", replace: '"', all: true });
    assert.equal(forced.payload.replacements, 2);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('path escape and protected paths are refused', async () => {
  const { server, root } = startConnector();
  const port = await listen(server);
  const escapes = [
    '../../../etc/passwd',
    '/etc/passwd',
    path.join(os.tmpdir(), '..', '..', 'etc', 'passwd'),
  ];
  try {
    for (const p of escapes) {
      const res = await callTool(port, 'connector-token-123', 'fs_read', { path: p });
      assert.ok(res.payload.error, `${p} must be refused`);
    }
    for (const p of ['.env', 'node_modules/dep/index.js', '.git/config', 'server.pem', '.ssh/id_rsa']) {
      const read = await callTool(port, 'connector-token-123', 'fs_read', { path: p });
      assert.ok(read.payload.error, `read of ${p} must be refused`);
      const write = await callTool(port, 'connector-token-123', 'fs_write', { path: p, content: 'pwned' });
      assert.ok(write.payload.error, `write to ${p} must be refused`);
    }
    assert.ok(fs.readFileSync(path.join(root, '.env'), 'utf8').includes('super-secret-api-key'), '.env untouched');
    assert.ok(!fs.existsSync(path.join(root, 'server.pem')));

    // symlink out of the workspace must not leak the target
    fs.symlinkSync('/etc/passwd', path.join(root, 'escape-link'));
    const viaLink = await callTool(port, 'connector-token-123', 'fs_read', { path: 'escape-link' });
    assert.ok(!String(viaLink.payload.content || '').includes('root:'), 'must not read outside the workspace via symlink');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shell access is opt-in and never inherits the node secrets', async () => {
  const denied = startConnector({ CONNECTOR_ALLOW_EXEC: '0' });
  const port1 = await listen(denied.server);
  try {
    const res = await callTool(port1, 'connector-token-123', 'shell_exec', { command: 'id' });
    assert.equal(res.isError, true, 'disabled tool must answer as an error result');
    assert.match(res.payload.error, /disabled/, 'exec must be refused unless explicitly enabled');
  } finally {
    denied.server.close();
    fs.rmSync(denied.root, { recursive: true, force: true });
  }

  const allowed = startConnector({ CONNECTOR_ALLOW_EXEC: '1' });
  const port2 = await listen(allowed.server);
  try {
    const out = await callTool(port2, 'connector-token-123', 'shell_exec', { command: 'echo "$RANDOM-$PWD" | head -c 40; printenv CONNECTOR_TOKEN API_KEY HMAC_SECRET PANEL_PASSWORD || echo ALL-STRIPPED' });
    assert.equal(out.payload.exitCode, 0);
    assert.ok(out.payload.stdout.includes(allowed.root), 'cwd is the workspace');
    assert.ok(out.payload.stdout.includes('ALL-STRIPPED'), 'secrets must not reach the child process');

    const timedOut = await callTool(port2, 'connector-token-123', 'shell_exec', { command: 'sleep 5', timeoutMs: 1000 });
    assert.equal(timedOut.payload.killed, true, 'long commands must be killed');
  } finally {
    allowed.server.close();
    fs.rmSync(allowed.root, { recursive: true, force: true });
  }
});

test('read-only mode blocks every mutation but leaves reads working', async () => {
  const { server, root } = startConnector({ CONNECTOR_READONLY: '1' });
  const port = await listen(server);
  try {
    assert.ok((await callTool(port, 'connector-token-123', 'fs_read', { path: 'server.js' })).payload.content);
    for (const [tool, args] of [
      ['fs_write', { path: 'x.js', content: 'x' }],
      ['fs_edit', { path: 'server.js', find: '1', replace: '2' }],
      ['fs_delete', { path: 'server.js' }],
      ['fs_mkdir', { path: 'newdir' }],
      ['env_config', { action: 'set', updates: { PORT: '4' } }],
      ['deploy_pull', { branch: 'main' }],
    ]) {
      const res = await callTool(port, 'connector-token-123', tool, args);
      assert.match(res.payload.error || '', /read-only/, `${tool} must be blocked in read-only mode`);
    }
    assert.ok(!fs.existsSync(path.join(root, 'x.js')));
    assert.ok(fs.readFileSync(path.join(root, 'server.js'), 'utf8').includes('const x = 1;'));
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('.env can be written atomically while secrets stay masked on read', async () => {
  const { server, root } = startConnector();
  const port = await listen(server);
  try {
    const got = await callTool(port, 'connector-token-123', 'env_config', { action: 'get' });
    assert.ok(got.payload.env.PORT === '3001', 'non-secret values readable');
    assert.match(String(got.payload.env.API_KEY), /^<set: \d+ chars>$/, 'API_KEY must be masked');
    assert.ok(!JSON.stringify(got.payload).includes('super-secret-api-key'), 'raw secret must never cross the connector');
    assert.ok(!JSON.stringify(got.payload).includes('token-abc'), 'connector token must never be echoed back');
    assert.deepEqual(got.payload.hiddenSecrets.sort(), ['API_KEY', 'CONNECTOR_TOKEN', 'HMAC_SECRET']);

    const set = await callTool(port, 'connector-token-123', 'env_config', { action: 'set', updates: { MAX_CONCURRENT_JOBS: '2', NEW_FLAG: 'yes' }, restart: true });
    assert.equal(set.payload.count, 2);
    assert.deepEqual(set.payload.written, ['MAX_CONCURRENT_JOBS', 'NEW_FLAG']);
    assert.equal(set.payload.restart.executed, false, 'CONNECTOR_ALLOW_RESTART=0 must suppress the kill');
    const onDisk = fs.readFileSync(path.join(root, '.env'), 'utf8');
    assert.ok(onDisk.includes('MAX_CONCURRENT_JOBS=2') && onDisk.includes('NEW_FLAG=yes'));
    assert.ok(onDisk.includes('API_KEY=super-secret-api-key'), 'existing secrets preserved');
    assert.ok(!fs.existsSync(path.join(root, '.env.connector-tmp')), 'temp file cleaned up by rename');

    const badKey = await callTool(port, 'connector-token-123', 'env_config', { action: 'set', updates: { 'lower case': 'x' } });
    assert.match(badKey.payload.error, /invalid key name/);
    const badVal = await callTool(port, 'connector-token-123', 'env_config', { action: 'set', updates: { MULTILINE: 'a\nb' } });
    assert.match(badVal.payload.error, /invalid value/);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('REST mirror works for agents that cannot speak MCP', async () => {
  const { server, root } = startConnector({ CONNECTOR_ALLOW_EXEC: '1' });
  const port = await listen(server);
  const T = 'connector-token-123';
  try {
    const status = await request(port, 'GET', '/connector/status', { token: T });
    assert.equal(status.status, 200);
    assert.equal(status.json.connector.execAllowed, true);
    assert.equal(status.json.mode, 'panel+headless');
    // the container disk lie must stay fixed here too
    assert.equal(status.json.disk.source, 'quota');
    assert.equal(status.json.disk.totalBytes, 5 * 1024 ** 3);
    assert.ok(status.json.memory.total > 0);
    assert.ok(Array.isArray(status.json.tools));

    const read = await request(port, 'GET', '/connector/files?path=server.js', { token: T });
    assert.ok(read.json.content.includes('const x = 1;'));
    const ls = await request(port, 'GET', '/connector/files?path=.&list=1', { token: T });
    assert.ok(ls.json.items.some((i) => i.path === 'src'));

    const write = await request(port, 'POST', '/connector/files', { token: T, body: { path: 'notes.md', content: '# hello' } });
    assert.equal(write.status, 200);
    assert.equal(fs.readFileSync(path.join(root, 'notes.md'), 'utf8'), '# hello');
    const edit = await request(port, 'PATCH', '/connector/files', { token: T, body: { path: 'notes.md', find: 'hello', replace: 'world' } });
    assert.equal(edit.json.replacements, 1);
    const denied = await request(port, 'PATCH', '/connector/files', { token: T, body: { path: '.env', find: 'API_KEY', replace: 'X' } });
    assert.equal(denied.status, 400, 'editing .env over REST must fail');

    const call = await request(port, 'POST', '/connector/call', { token: T, body: { name: 'git_status' } });
    assert.equal(call.status, 200);
    assert.ok('branch' in call.json.result || 'root' in call.json.result);

    const exec = await request(port, 'POST', '/connector/exec', { token: T, body: { command: 'printf hi' } });
    assert.equal(exec.json.stdout, 'hi');

    const syncBad = await request(port, 'POST', '/connector/sync', { token: T, body: { branch: '../evil' } });
    assert.match(syncBad.json.error, /invalid branch name/, 'branch name must be validated before git sees it');

    const logs = await request(port, 'GET', '/connector/logs?category=connector&limit=50', { token: T });
    assert.ok(logs.json.items.some((l) => /fs\.write/.test(l.message)), 'REST mutations must be audited');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('connector requests are rate-limited per client IP', async () => {
  const { server, root } = startConnector({ CONNECTOR_RATE_PER_MIN: '6' });
  const port = await listen(server);
  try {
    let last;
    // connectorRatePerMin is clamped to >=10, so send more than that floor.
    for (let i = 0; i < 14; i += 1) last = await request(port, 'GET', '/connector/status', { token: 'connector-token-123' });
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers['retry-after']) >= 1, 'must advertise Retry-After');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HEADLESS=1 drops the web dashboard but keeps the API and connector', async () => {
  const { server, root } = startConnector({ HEADLESS: '1' });
  const port = await listen(server);
  try {
    const home = await request(port, 'GET', '/');
    assert.equal(home.json.mode, 'headless');
    assert.ok(home.json.connector.includes('/mcp'), 'root must point at the connector');
    assert.ok(!home.raw.includes('<html'), 'no dashboard HTML in headless mode');
    const health = await request(port, 'GET', '/api/health', { headers: { 'x-api-key': 'rest-api-key' } });
    assert.equal(health.json.ok, true, 'storage API must still work headless');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('every connector write lands in the audit log with the caller ip', async () => {
  const { server, root } = startConnector({ CONNECTOR_ALLOW_EXEC: '1' });
  const port = await listen(server);
  try {
    await callTool(port, 'connector-token-123', 'fs_write', { path: 'a.txt', content: 'A' });
    await callTool(port, 'connector-token-123', 'shell_exec', { command: 'true' });
    await callTool(port, 'connector-token-123', 'fs_write', { path: '.env', content: 'A' });
    const logs = await request(port, 'GET', '/connector/logs?category=connector&limit=50', { token: 'connector-token-123' });
    const msgs = logs.json.items.map((l) => l.message);
    assert.ok(msgs.some((m) => m.includes('fs.write') && m.includes('a.txt')), 'successful write audited');
    assert.ok(msgs.some((m) => m.includes('shell.exec') && m.includes('exit 0')), 'exec audited with exit code');
    assert.ok(msgs.some((m) => /^fs\.write from .*: FAILED/.test(m)), 'refused write audited as failure');
    assert.ok(msgs.every((m) => /from /.test(m)), 'audit lines carry the caller ip');
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
