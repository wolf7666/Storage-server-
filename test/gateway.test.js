'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startServer } = require('../server');

process.env.GATEWAY_QUIET = '1';

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-ws-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'app.js'), "const value = 1;\nmodule.exports = { value };\n", 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'db.js'), 'export const q = "SELECT 1";\n', 'utf8');
  fs.writeFileSync(path.join(root, '.env'), 'GATEWAY_TOKEN=leaky-token\nDB_PASSWORD=hunter2\nPORT=8790\n', 'utf8');
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  fs.writeFileSync(path.join(root, '.git', 'config'), '[core]\n', 'utf8');
  fs.mkdirSync(path.join(root, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'x', 'index.js'), 'vendor', 'utf8');
  return root;
}

function boot(overrides = {}) {
  const workspace = tempWorkspace();
  const credFile = path.join(path.dirname(workspace), `creds-${path.basename(workspace)}.json`);
  const { server, gateway, boot: bootstrap } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    GATEWAY_ROOT: workspace,
    GATEWAY_CREDENTIALS_FILE: credFile,
    GATEWAY_ENV_FILE: path.join(workspace, '.env'),
    GATEWAY_BOOTSTRAP_SCOPES: 'read,write,exec,deploy,admin',
    GATEWAY_RATE_PER_MIN: '5000',
    GATEWAY_ALLOW_EXEC: '1',
    GATEWAY_ALLOW_RESTART: '0',
    AUTO_SYNC_SEC: '0',
    DISK_QUOTA_GB: '40',
    PUBLIC_URL: '',
    DEPLOY_BRANCH: 'main',
    GATEWAY_DENY_GLOBS: '',
    GATEWAY_SIGNING_SECRET: '',
    TLS_CERT_FILE: '',
    TLS_KEY_FILE: '',
    ALLOWED_ORIGINS: '*',
    TRUST_PROXY: '1',
    ...overrides,
  });
  const ready = new Promise((resolve) => server.once('listening', () => resolve(server.address().port)));
  const cleanup = () => {
    server.close();
    fs.rmSync(workspace, { recursive: true, force: true });
    fs.rmSync(credFile, { force: true });
  };
  return { server, gateway, bootstrap, workspace, credFile, ready, cleanup };
}

function raw(port, method, urlPath, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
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
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function mcp(port, token, method, params = {}, id = 1) {
  return raw(port, 'POST', '/mcp', { token, body: { jsonrpc: '2.0', id, method, params } });
}

async function tool(port, token, name, args = {}) {
  const res = await mcp(port, token, 'tools/call', { name, arguments: args });
  const wrap = res.json?.result;
  return { http: res.status, result: wrap ? JSON.parse(wrap.content[0].text) : null, isError: wrap?.isError, error: res.json?.error };
}

test('first run mints one bootstrap token and stores only its hash', async () => {
  const app = boot();
  const port = await app.ready;
  try {
    assert.equal(app.bootstrap.created, true);
    assert.ok(app.bootstrap.token && app.bootstrap.token.length >= 32, 'token handed to the operator once');
    assert.deepEqual(app.bootstrap.credential.scopes, ['read', 'write', 'exec', 'deploy', 'admin']);

    const stored = fs.readFileSync(app.credFile, 'utf8');
    assert.ok(!stored.includes(app.bootstrap.token), 'plaintext token must never hit disk');
    assert.match(stored, /"hash": "[0-9a-f]{64}"/);
    const mode = fs.statSync(app.credFile).mode & 0o777;
    assert.equal(mode, 0o600, 'credential store is owner-only');

    // second start (same file) must not mint another
    const again = app.gateway.credentials.bootstrap();
    assert.equal(again.created, false);

    assert.equal((await raw(port, 'GET', '/mcp', { token: app.bootstrap.token })).status, 200, 'GET /mcp is the discovery hint');
    assert.equal((await raw(port, 'POST', '/mcp', { token: app.bootstrap.token, body: { jsonrpc: '2.0', id: 1, method: 'ping' } })).json.result !== undefined, true);
  } finally {
    app.cleanup();
  }
});

test('unauthenticated and wrong-token callers are rejected on every guarded route', async () => {
  const app = boot();
  const port = await app.ready;
  try {
    for (const p of ['/mcp', '/api/tools', '/api/fs/read?path=app.js', '/api/exec', '/api/status', '/api/logs']) {
      assert.equal((await raw(port, p === '/mcp' || p === '/api/exec' ? 'POST' : 'GET', p, { body: {} })).status, 401, `${p} needs a token`);
      assert.equal((await raw(port, p === '/mcp' || p === '/api/exec' ? 'POST' : 'GET', p, { token: 'wrong-token-value-123', body: {} })).status, 401, `${p} rejects bad token`);
    }
    // the front door stays public so an operator can find the endpoint
    const home = await raw(port, 'GET', '/');
    assert.equal(home.status, 200);
    assert.equal(home.json.role, 'headless AI agent gateway');
    const health = await raw(port, 'GET', '/health');
    assert.equal(health.json.ok, true);
    assert.equal(health.json.disk.source, 'quota', 'container host-disk lie stays fixed');
    assert.equal(health.json.disk.totalBytes, 40 * 1024 ** 3);
    assert.ok(health.json.credentials >= 1);
  } finally {
    app.cleanup();
  }
});

test('scope enforcement: a read-only agent cannot write, exec, or deploy', async () => {
  const app = boot({ GATEWAY_BOOTSTRAP_SCOPES: 'read' });
  const port = await app.ready;
  const token = app.bootstrap.token;
  try {
    const list = await mcp(port, token, 'tools/list');
    const names = list.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('fs_read') && names.includes('fs_search'), 'read tools visible');
    for (const hidden of ['fs_write', 'fs_edit', 'shell_exec', 'deploy_pull', 'credentials_add']) {
      assert.ok(!names.includes(hidden), `${hidden} must not be advertised to a read-only token`);
    }

    const blocked = await tool(port, token, 'fs_write', { path: 'hack.txt', content: 'x' });
    assert.equal(blocked.isError, true);
    assert.match(blocked.result.error, /not permitted.*'write' scope/);
    assert.ok(!fs.existsSync(path.join(app.workspace, 'hack.txt')));

    const exec = await tool(port, token, 'shell_exec', { command: 'id' });
    assert.match(exec.result.error, /not permitted/, 'exec scope required');

    const mint = await tool(port, token, 'credentials_add', { label: 'evil' });
    assert.match(mint.result.error, /'admin' scope/);

    const rest = await raw(port, 'POST', '/api/tools/call', { token, body: { name: 'fs_write', arguments: { path: 'x', content: 'y' } } });
    assert.equal(rest.status, 403, 'REST mirrors the same 403');
  } finally {
    app.cleanup();
  }
});

test('files: write, edit, search, move, delete round-trip inside the workspace', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const wrote = await tool(port, T, 'fs_write', { path: 'notes/todo.md', content: '# Tasks\n- fix login\n- fix logout\n' });
    assert.equal(wrote.result.created, true);
    assert.equal(fs.readFileSync(path.join(app.workspace, 'notes', 'todo.md'), 'utf8').startsWith('# Tasks'), true);

    const read = await tool(port, T, 'fs_read', { path: 'notes/todo.md' });
    assert.equal(read.result.totalLines, 4);
    assert.match(read.result.sha256, /^[0-9a-f]{64}$/);

    const stale = await tool(port, T, 'fs_write', { path: 'notes/todo.md', content: 'clobber', ifSha256: 'deadbeef' });
    assert.match(stale.result.error, /file changed since you read it/, 'optimistic concurrency works');

    const edit = await tool(port, T, 'fs_edit', { path: 'notes/todo.md', find: '- fix login', replace: '- fix login (done)' });
    assert.equal(edit.result.replacements, 1);
    const ambiguous = await tool(port, T, 'fs_edit', { path: 'notes/todo.md', find: 'fix', replace: 'patch' });
    assert.match(ambiguous.result.error, /matched 2 places/);
    const forced = await tool(port, T, 'fs_edit', { path: 'notes/todo.md', find: 'fix', replace: 'patch', all: true });
    assert.equal(forced.result.replacements, 2);

    const found = await tool(port, T, 'fs_search', { pattern: 'patch login', glob: '*.md' });
    assert.equal(found.result.results[0].path, 'notes/todo.md');
    assert.equal(found.result.results[0].line, 2);

    const moved = await tool(port, T, 'fs_move', { from: 'notes/todo.md', to: 'docs/todo.md' });
    assert.equal(moved.result.moved, true);
    assert.ok(!fs.existsSync(path.join(app.workspace, 'notes', 'todo.md')));

    const dirBlock = await tool(port, T, 'fs_remove', { path: 'docs' });
    assert.match(dirBlock.result.error, /is a directory; pass recursive/);
    const removed = await tool(port, T, 'fs_remove', { path: 'docs', recursive: true });
    assert.equal(removed.result.deleted, true);
    assert.ok(!fs.existsSync(path.join(app.workspace, 'docs')));

    const appended = await tool(port, T, 'fs_write', { path: 'app.js', content: '// touched\n', mode: 'append' });
    assert.equal(appended.result.created, false);
    assert.ok(fs.readFileSync(path.join(app.workspace, 'app.js'), 'utf8').endsWith('// touched\n'));
  } finally {
    app.cleanup();
  }
});

test('escape attempts: traversal, absolute paths, symlinks and protected paths', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    for (const p of ['../../etc/passwd', '/etc/passwd', '~/.ssh/id_rsa', app.workspace + '/../outside.txt']) {
      const res = await tool(port, T, 'fs_read', { path: p });
      assert.ok(res.result.error, `${p} must be refused`);
      const write = await tool(port, T, 'fs_write', { path: p, content: 'x' });
      assert.ok(write.result.error, `write to ${p} must be refused`);
    }
    for (const p of ['.env', '.env.production', '.git/config', 'node_modules/x/index.js', 'secrets.pem', 'api.key', '.npmrc', 'gateway-credentials.json']) {
      const read = await tool(port, T, 'fs_read', { path: p });
      assert.ok(read.result.error, `read ${p} refused`);
      const write = await tool(port, T, 'fs_write', { path: p, content: 'pwn' });
      assert.ok(write.result.error, `write ${p} refused`);
    }
    // hidden from listings, and invisible to search
    const ls = await tool(port, T, 'fs_list', { path: '/', recursive: true });
    const paths = ls.result.items.map((i) => i.path);
    assert.ok(paths.includes('app.js') && paths.includes('src'), 'normal files listed');
    assert.ok(!paths.some((p) => p.includes('.env')), '.env not listed');
    assert.ok(!paths.some((p) => p.includes('.git')), '.git not listed');
    assert.ok(!paths.some((p) => p.includes('node_modules')), 'node_modules not listed');
    const hunt = await tool(port, T, 'fs_search', { pattern: 'leaky-token' });
    assert.equal(hunt.result.results.length, 0, 'search cannot read .env');

    // symlink into /etc must not leak the target
    fs.symlinkSync('/etc/passwd', path.join(app.workspace, 'side-door'));
    const viaLink = await tool(port, T, 'fs_read', { path: 'side-door' });
    assert.ok(!String(viaLink.result.content || '').includes('root:'), 'symlink target not readable');
    assert.match(viaLink.result.error || 'symlinks', /symlink/i);

    // binary guard
    fs.writeFileSync(path.join(app.workspace, 'blob.bin'), Buffer.from([0, 1, 2, 3, 255]));
    const bin = await tool(port, T, 'fs_write', { path: 'blob.bin', content: 'text over binary' });
    assert.match(bin.result.error, /binary/, 'refuses to overwrite binary as text');
  } finally {
    app.cleanup();
  }
});

test('shell runs in the workspace, strips secrets, and obeys the kill switch', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const out = await tool(port, T, 'shell_exec', {
      command: 'pwd && node -v && printenv GATEWAY_TOKEN DB_PASSWORD GATEWAY_SIGNING_SECRET || echo SECRETS-STRIPPED',
      timeoutSec: 20,
    });
    assert.equal(out.result.exitCode, 0);
    assert.ok(out.result.stdout.includes(app.workspace), 'cwd is the workspace');
    assert.ok(out.result.stdout.includes('SECRETS-STRIPPED'), 'no secret env handed to the agent shell');
    assert.ok(!out.result.stdout.includes('leaky-token'));

    const timeout = await tool(port, T, 'shell_exec', { command: 'sleep 30', timeoutSec: 1 });
    assert.equal(timeout.result.timedOut, true, 'hard timeout enforced');
    assert.ok(timeout.result.stdout.length < 100);
  } finally {
    app.cleanup();
  }

  const off = boot({ GATEWAY_ALLOW_EXEC: '0' });
  const port2 = await off.ready;
  try {
    const res = await tool(port2, off.bootstrap.token, 'shell_exec', { command: 'id' });
    assert.match(res.result.error, /disabled/, 'global switch kills shell even for an exec-scoped token');
    const list = await mcp(port2, off.bootstrap.token, 'tools/list');
    assert.ok(!list.json.result.tools.map((t) => t.name).includes('shell_exec'), 'not advertised when disabled');
  } finally {
    off.cleanup();
  }
});

test('env_config reads masked and writes atomically', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const got = await tool(port, T, 'env_config', { action: 'get' });
    assert.equal(got.result.env.PORT, '8790', 'plain keys readable');
    assert.match(String(got.result.env.DB_PASSWORD), /^<set: \d+ chars>$/, 'password-like keys masked');
    assert.ok(!JSON.stringify(got.result).includes('hunter2'), 'no secret crosses the wire');
    assert.ok(got.result.hidden.includes('DB_PASSWORD'));

    const set = await tool(port, T, 'env_config', { action: 'set', updates: { AUTO_SYNC_SEC: '45', NEW_FLAG: 'on' } });
    assert.equal(set.result.written, 2);
    const onDisk = fs.readFileSync(path.join(app.workspace, '.env'), 'utf8');
    assert.ok(onDisk.includes('AUTO_SYNC_SEC=45') && onDisk.includes('NEW_FLAG=on'));
    assert.ok(onDisk.includes('DB_PASSWORD=hunter2'), 'existing secrets preserved');
    assert.ok(!fs.existsSync(path.join(app.workspace, '.env.env-write.tmp')));

    const bad = await tool(port, T, 'env_config', { action: 'set', updates: { 'bad-key': 'x' } });
    assert.match(bad.result.error, /invalid key name/);
    const multiline = await tool(port, T, 'env_config', { action: 'set', updates: { X: 'a\nb' } });
    assert.match(multiline.result.error, /invalid value/);
  } finally {
    app.cleanup();
  }
});

test('credentials can be minted, scoped, used and revoked by an admin agent', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const mint = await tool(port, T, 'credentials_add', { label: 'claude-code', scopes: ['read', 'write'] });
    const child = mint.result.token;
    assert.ok(child && child.length >= 32);
    assert.deepEqual(mint.result.scopes, ['read', 'write']);

    const ok = await tool(port, child, 'fs_write', { path: 'child.txt', content: 'written by scoped token' });
    assert.equal(ok.result.bytes, 23);
    const denied = await tool(port, child, 'credentials_add', { label: 'escalate' });
    assert.match(denied.result.error, /'admin' scope/, 'child cannot escalate');

    const listed = await tool(port, T, 'credentials_list', {});
    const entry = listed.result.credentials.find((c) => c.label === 'claude-code');
    assert.ok(!JSON.stringify(listed.result).includes(child), 'minted token not readable back from the store');

    const revoked = await tool(port, T, 'credentials_revoke', { id: entry.id });
    assert.equal(revoked.result.revoked, true);
    assert.equal((await tool(port, child, 'fs_read', { path: 'app.js' })).http, 401, 'revocation is immediate');
  } finally {
    app.cleanup();
  }
});

test('REST mirror does the same work for plain-HTTP agents', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const read = await raw(port, 'GET', '/api/fs/read?path=src/db.js', { token: T });
    assert.equal(read.status, 200);
    assert.ok(read.json.result.content.includes('SELECT 1'));

    const list = await raw(port, 'GET', '/api/fs/list?path=/&recursive=1', { token: T });
    assert.ok(list.json.result.items.some((i) => i.path === 'src/db.js'));

    const search = await raw(port, 'GET', '/api/fs/search?pattern=' + encodeURIComponent('module.exports') + '&glob=*.js', { token: T });
    assert.equal(search.json.result.results[0].path, 'app.js');

    const write = await raw(port, 'POST', '/api/fs/write', { token: T, body: { path: 'rest.md', content: '# from REST' } });
    assert.equal(write.status, 200);
    assert.ok(fs.existsSync(path.join(app.workspace, 'rest.md')));

    const exec = await raw(port, 'POST', '/api/exec', { token: T, body: { command: 'printf gateway-ok' } });
    assert.equal(exec.json.result.stdout, 'gateway-ok');

    const tools = await raw(port, 'GET', '/api/tools', { token: T });
    assert.ok(tools.json.tools.length >= 15);

    const unknown = await raw(port, 'POST', '/api/tools/call', { token: T, body: { name: 'no_such_tool' } });
    assert.equal(unknown.status, 403, 'unknown tool is a permission-shaped error, not a crash');

    const badRoute = await raw(port, 'GET', '/api/definitely-not-here', { token: T });
    assert.equal(badRoute.status, 404);
  } finally {
    app.cleanup();
  }
});

test('deploy_pull validates the branch before touching git', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    for (const branch of ['../evil', '-C', 'a b', 'refs/../../x', 'main; rm -rf /', '$(id)', 'x\ny']) {
      const res = await tool(port, T, 'deploy_pull', { branch });
      assert.match(res.result.error, /invalid branch name/, `${JSON.stringify(branch)} refused`);
    }
    // a blank branch is legal ("deploy what I configured") and must fail on git, not on us
    const blank = await tool(port, T, 'deploy_pull', { branch: '' });
    assert.ok(blank.result.error && !/invalid branch/.test(blank.result.error), 'blank falls through to the configured branch');
    assert.match(blank.result.error, /fetch|git/i, `git-shaped error, got ${blank.result.error}`);
    // a bogus-but-well-formed branch must be rejected by the remote, not crash the gateway
    const ghost = await tool(port, T, 'deploy_pull', { branch: 'no-such-branch-anywhere' });
    assert.match(ghost.result.error, /fetch|git/i);
    assert.ok(ghost.result.error, 'a well-formed but missing branch still errors cleanly');
    assert.ok(!fs.existsSync(path.join(app.workspace, 'package-lock.json')), 'a failed deploy installs nothing');
  } finally {
    app.cleanup();
  }
});

test('restart honours the kill switch instead of killing the gateway', async () => {
  const app = boot({ GATEWAY_ALLOW_RESTART: '0' });
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    const res = await tool(port, T, 'service_restart', {});
    assert.equal(res.result.executed, false);
    assert.match(res.result.blocked, /GATEWAY_ALLOW_RESTART=0/);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal((await raw(port, 'GET', '/health')).json.ok, true, 'process still alive');
  } finally {
    app.cleanup();
  }
});

test('every agent action lands in the audit log', async () => {
  const app = boot();
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    await tool(port, T, 'fs_write', { path: 'a.txt', content: 'A' });
    await tool(port, T, 'fs_edit', { path: 'a.txt', find: 'A', replace: 'B' });
    await tool(port, T, 'shell_exec', { command: 'true' });
    await tool(port, T, 'fs_read', { path: '.env' }); // must fail and be logged
    await raw(port, 'GET', '/api/logs?category=audit&limit=50', { token: 'bad-token' }); // unauthenticated probe
    const logs = await raw(port, 'GET', '/api/logs?limit=200', { token: T });
    const messages = logs.json.items.map((l) => l.message).join('\n');
    assert.match(messages, /audit fs\.write by .*bootstrap.*: a\.txt 1b/);
    assert.match(messages, /audit fs\.edit .*: a\.txt x1/);
    assert.match(messages, /audit shell\.exec .*exit 0/);
    assert.match(messages, /audit auth\.rejected .*missing or unknown token/);
    assert.ok(logs.json.items.every((l) => l.time && l.level), 'log lines are structured');
  } finally {
    app.cleanup();
  }
});

test('nsnode token CLI edits the live store without a restart', async () => {
  const app = boot();
  const port = await app.ready;
  const { execFileSync } = require('node:child_process');
  const cli = (args) =>
    execFileSync('node', [path.join(__dirname, '..', 'tools', 'token-cli.js'), ...args], {
      cwd: path.join(__dirname, '..'),
      encoding: 'utf8',
      env: { ...process.env, GATEWAY_ROOT: app.workspace, GATEWAY_CREDENTIALS_FILE: app.credFile, GATEWAY_BOOTSTRAP_SCOPES: 'read,write,exec' },
    });
  try {
    const minted = cli(['add', '--label', 'via-cli', '--scopes', 'read,write', '--print-token', '--quiet']).trim();
    assert.ok(minted.length >= 32, 'CLI prints the plaintext once');

    app.gateway.credentials.refreshIfChanged(true);
    const listed = await tool(port, app.bootstrap.token, 'credentials_list', {});
    assert.ok(listed.result.credentials.some((c) => c.label === 'via-cli'), 'running server sees the new credential');

    const wrote = await tool(port, minted, 'fs_write', { path: 'from-cli.txt', content: 'ok' });
    assert.equal(wrote.result.bytes, 2, 'CLI-minted token authenticates immediately');
    const denied = await tool(port, minted, 'shell_exec', { command: 'id' });
    assert.match(denied.result.error, /'exec' scope/, 'CLI scopes are honoured');

    const rows = cli(['list']);
    assert.match(rows, /via-cli/);

    const id = listed.result.credentials.find((c) => c.label === 'via-cli').id;
    cli(['revoke', id]);
    app.gateway.credentials.refreshIfChanged(true);
    assert.equal((await tool(port, minted, 'fs_read', { path: 'app.js' })).http, 401, 'revoked over CLI is dead on the next request');
    const rotated = cli(['rotate', app.bootstrap.credential?.id || 'bootstrap', '--print-token']).trim().split('\n').pop();
    app.gateway.credentials.refreshIfChanged(true);
    assert.notEqual(rotated, app.bootstrap.token);
    assert.equal((await tool(port, app.bootstrap.token, 'fs_read', { path: 'app.js' })).http, 401, 'rotate kills the old secret');
    assert.equal((await tool(port, rotated, 'fs_read', { path: 'app.js' })).http, 200, 'the replacement works');
  } finally {
    app.cleanup();
  }
});

test('signed file links work for browsers and die on tamper/expiry', async () => {
  const app = boot({ GATEWAY_SIGNING_SECRET: 'test-signing-secret', PUBLIC_URL: 'https://example.test' });
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    await tool(port, T, 'fs_write', { path: 'reports/run.md', content: '# Report\\nall green\\n' });
    const link = await tool(port, T, 'file_link', { path: 'reports/run.md', ttlSec: 600 });
    assert.ok(link.result.url.startsWith('https://example.test/file/reports/run.md?exp='), 'publicUrl is honoured');
    const u = new URL(link.result.url);
    const got = await raw(port, 'GET', `${u.pathname}${u.search}`);
    assert.equal(got.status, 200);
    assert.ok(got.text.includes('all green'));
    assert.match(got.headers['content-type'], /text\/markdown/);

    const tampered = await raw(port, 'GET', `${u.pathname}?exp=${u.searchParams.get('exp')}&sig=${'0'.repeat(64)}`);
    assert.equal(tampered.status, 403, 'HMAC mismatch is refused without a token');
    // Forge an already-expired link the way a stale bookmark would look.
    const crypto = require('node:crypto');
    const exp = Math.floor(Date.now() / 1000) - 5;
    const sig = crypto.createHmac('sha256', 'test-signing-secret').update(`GET\nreports/run.md\n${exp}`).digest('hex');
    assert.equal((await raw(port, 'GET', `/file/reports/run.md?exp=${exp}&sig=${sig}`)).status, 410, 'expired link is gone');
    for (const p2 of ['/file/.env', '/file/gateway-credentials.json', '/file/node_modules/x/index.js']) {
      const res = await raw(port, 'GET', p2);
      assert.equal(res.status, 403, `${p2} is refused even with the signature check passed`);
    }
    // traversal in a URL is normalised away by the router, and the HMAC covers the
    // normalised name — an unsigned request can never reach outside the workspace.
    const escape = await raw(port, 'GET', '/file/../etc/passwd');
    assert.ok(escape.status === 400 || escape.status === 403 || escape.status === 404, `no raw read: got ${escape.status}`);
    assert.ok(!String(escape.text).includes('root:x:0:0'), 'passwd never crosses the wire');
    const noSig = await tool(port, T, 'file_link', { path: 'reports/run.md' });
    assert.ok(!noSig.result.error);
  } finally {
    app.cleanup();
  }

  const off = boot({ GATEWAY_SIGNING_SECRET: '' });
  const port2 = await off.ready;
  try {
    const res = await tool(port2, off.bootstrap.token, 'file_link', { path: 'app.js' });
    assert.match(res.result.error, /GATEWAY_SIGNING_SECRET/, 'tool explains why there is no link');
    assert.equal((await raw(port2, 'GET', '/file/app.js')).status, 403);
  } finally {
    off.cleanup();
  }
});

test('rate limiting applies per client and says when to retry', async () => {
  const app = boot({ GATEWAY_RATE_PER_MIN: '12' });
  const port = await app.ready;
  const T = app.bootstrap.token;
  try {
    let last;
    for (let i = 0; i < 20; i += 1) last = await raw(port, 'GET', '/api/tools', { token: T });
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers['retry-after']) >= 1);
  } finally {
    app.cleanup();
  }
});
