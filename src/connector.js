'use strict';

/**
 * AI Connector — lets an external coding agent (Claude, GitHub Copilot, Codex, …)
 * read and edit this server's files and run it remotely.
 *
 * Two transports, same guarded core:
 *   • MCP over Streamable HTTP at POST /mcp  → native "custom connector" for
 *     Claude Desktop / Claude Code / VS Code Copilot / Codex (tools/list, tools/call).
 *   • Plain REST under /connector/*          → for anything that can only do HTTP
 *     (GitHub Actions relay for Copilot, curl, a bot).
 *
 * This endpoint is remote code execution by design, so the defaults are fail-closed:
 *   • no CONNECTOR_TOKEN  → connector does not exist (404, not 401 — nothing to probe)
 *   • shell access        → opt-in via CONNECTOR_ALLOW_EXEC=1
 *   • writes              → blocked entirely when CONNECTOR_READONLY=1
 *   • paths               → confined to CONNECTOR_ROOT; secrets/.git always denied
 *   • env reads           → secret values are never returned, only key names
 *   • every mutating call → written to the audit log with the caller's IP
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { execFile } = require('node:child_process');

const PROTOCOL_VERSION = '2025-06-18';
const MAX_ARG_TEXT = 64 * 1024;

/** Never readable or writable through the connector, no matter what CONNECTOR_ROOT is. */
const HARD_DENY = ['.env', '.env.*', '*.pem', '*.key', 'id_rsa', 'id_rsa.pub', '*.kdbx', '.npmrc', '.netrc'];
/** Writable-area excludes: editing these by an agent breaks the running service. */
const ALWAYS_DENY_DIRS = ['.git', 'node_modules'];

function toRegex(glob) {
  return new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '\u0001')
        .replace(/\*\*/g, '\u0002')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0001/g, '(?:.*/)?')
        .replace(/\u0002/g, '.*') +
      '$',
    'i',
  );
}

function matchesAny(rel, patterns) {
  const base = path.basename(rel);
  return patterns.some((g) => {
    if (g.endsWith('/**')) return rel === g.slice(0, -3) || rel.startsWith(g.slice(0, -2));
    if (g.includes('/')) return toRegex(g).test(rel);
    return toRegex(g).test(base);
  });
}

function constantTimeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/** Simple fixed-window limiter, per client IP. */
function createLimiter(limitPerMinute) {
  const buckets = new Map();
  return function allow(key) {
    const now = Date.now();
    const win = Math.floor(now / 60000);
    let bucket = buckets.get(key);
    if (!bucket || bucket.win !== win) {
      bucket = { win, count: 0 };
      buckets.set(key, bucket);
      if (buckets.size > 10000) {
        for (const [k, v] of buckets) if (v.win !== win) buckets.delete(k);
      }
    }
    bucket.count += 1;
    return { allowed: bucket.count <= limitPerMinute, retryAfter: Math.max(1, Math.ceil((60000 - (now % 60000)) / 1000)) };
  };
}

/**
 * Confine a caller-supplied path to the workspace and refuse secrets.
 * Returns { rel, abs } or { error }.
 */
function resolveInRoot(rootDir, rawPath, denyPatterns) {
  const given = String(rawPath ?? '').trim();
  if (!given) return { rel: '.', abs: rootDir };
  if (given.includes('\u0000')) return { error: 'path contains NUL' };
  const candidate = path.isAbsolute(given) ? path.resolve(given) : path.resolve(rootDir, given);
  const rel = path.relative(rootDir, candidate).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { error: `path escapes the workspace root (${path.basename(rootDir)}/)` };
  }
  const relKey = rel === '' ? '.' : rel;
  if (relKey.split('/').some((seg) => ALWAYS_DENY_DIRS.includes(seg))) {
    return { error: `path under a protected directory (${ALWAYS_DENY_DIRS.join(', ')}) is not exposed` };
  }
  if (matchesAny(relKey, denyPatterns)) return { error: 'path matches CONNECTOR_DENY_GLOBS (secret or protected file)' };
  // A symlink inside the workspace could point anywhere, so the resolved target must
  // also be inside it (and the link itself must not be a symlink).
  try {
    if (fs.lstatSync(candidate).isSymbolicLink()) return { error: 'symlinks are not followed' };
  } catch {
    /* not created yet */
  }
  const realRoot = (() => {
    try {
      return fs.realpathSync(rootDir);
    } catch {
      return rootDir;
    }
  })();
  let realAbs = candidate;
  try {
    realAbs = fs.realpathSync(candidate);
  } catch {
    /* does not exist yet — the write will create it under candidate */
  }
  const relReal = path.relative(realRoot, realAbs);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) return { error: 'path resolves outside the workspace root' };
  return { rel: relKey, abs: candidate };
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

function childEnv(rootDir) {
  const env = { ...process.env };
  // Never hand the connector's own secrets to a shell it just got asked to run.
  for (const k of ['CONNECTOR_TOKEN', 'API_KEY', 'HMAC_SECRET', 'PANEL_PASSWORD']) delete env[k];
  env.PATH = env.PATH || '/usr/local/bin:/usr/bin:/bin';
  env.NIGHT_CONNECTOR = '1';
  return env;
}

function runShell(command, { cwd, timeoutMs = 60000, env }) {
  return new Promise((resolve) => {
    if (!/^[\x20-\x7e\t ]+$/.test(command)) return resolve({ error: 'command must be printable ASCII' });
    const child = spawn('/bin/bash', ['-lc', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let truncated = false;
    const cap = 200 * 1024;
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      truncated = true;
    }, Math.min(Math.max(Number(timeoutMs) || 60000, 1000), 300000));
    child.stdout.on('data', (d) => {
      if (out.length < cap) out += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (err.length < cap) err += d.toString('utf8');
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ error: e.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: code,
        signal: signal || null,
        stdout: out.slice(0, cap),
        stderr: err.slice(0, cap),
        truncated: truncated || out.length >= cap || err.length >= cap,
        killed: truncated,
      });
    });
  });
}

function runGit(args, { cwd, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || err?.message || '').trim(),
      });
    });
  });
}

function describeRepo(rootDir) {
  const read = (rel) => {
    try {
      return fs.readFileSync(path.join(rootDir, rel), 'utf8').trim();
    } catch {
      return '';
    }
  };
  return { head: read('.git/HEAD') };
}

function byteLength(str) {
  return Buffer.byteLength(String(str || ''), 'utf8');
}

function createConnector({ config, store, appRoot, version = '1.0.0', onRestart }) {
  const rootDir = path.resolve(config.connectorRoot || appRoot);
  const denyPatterns = [...HARD_DENY, ...config.connectorDeny];
  const limit = createLimiter(config.connectorRatePerMin);

  const enabled = () => Boolean(config.connectorToken);

  function clientIp(req) {
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return fwd || req.socket.remoteAddress || 'unknown';
  }

  function authorized(req) {
    if (!enabled()) return false;
    const auth = String(req.headers.authorization || '').trim();
    const bearer = /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '').trim() : '';
    const candidate = bearer || String(req.headers['x-connector-token'] || '').trim();
    return constantTimeEqual(candidate, config.connectorToken);
  }

  function audit(action, detail, req, ok = true) {
    const ip = req ? clientIp(req) : 'internal';
    const note = String(detail ?? '').slice(0, 400);
    store.addLog(ok ? 'info' : 'warn', 'connector', `${action} from ${ip}${note ? `: ${note}` : ''}`, {
      action,
      ip,
      ok,
      detail: note,
    });
  }

  // ----------------------------------------------------------------- file tools

  function fsList(rawPath, { recursive = false, limit = 500 } = {}) {
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    let st;
    try {
      st = fs.statSync(target.abs);
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    if (!st.isDirectory()) return { error: `not a directory: ${target.rel}` };
    const items = [];
    const walk = (dir, relPrefix, depth) => {
      if (items.length >= limit) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (items.length >= limit) return;
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (ALWAYS_DENY_DIRS.includes(entry.name) || matchesAny(rel, denyPatterns)) continue;
        const full = path.join(dir, entry.name);
        let stat = null;
        try {
          stat = entry.isSymbolicLink() ? null : fs.statSync(full);
        } catch {
          /* raced */
        }
        items.push({
          path: rel,
          type: entry.isDirectory() ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file',
          size: stat ? stat.size : 0,
          mtime: stat ? new Date(stat.mtimeMs).toISOString() : null,
        });
        if (recursive && entry.isDirectory() && depth > 0) walk(full, rel, depth - 1);
      }
    };
    walk(target.abs, target.rel === '.' ? '' : target.rel, recursive ? 3 : 0);
    return { root: target.rel, count: items.length, truncated: items.length >= limit, items };
  }

  function fsRead(rawPath, { offset = 0, limit = 2000 } = {}) {
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    let st;
    try {
      st = fs.statSync(target.abs);
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    if (st.isDirectory()) return { error: `${target.rel} is a directory — use fs_list` };
    if (st.size > config.connectorMaxFileBytes) {
      return { error: `file too large (${st.size} bytes > ${config.connectorMaxFileBytes} limit)` };
    }
    const buf = fs.readFileSync(target.abs);
    if (looksBinary(buf)) return { binary: true, path: target.rel, size: st.size, note: 'binary file; use shell_exec (base64) or /pull links' };
    const lines = buf.toString('utf8').split('\n');
    const from = Math.max(0, Number(offset) || 0);
    const take = Math.min(Math.max(1, Number(limit) || 2000), 20000);
    return {
      path: target.rel,
      size: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      totalLines: lines.length,
      fromLine: from + 1,
      toLine: Math.min(lines.length, from + take),
      content: lines.slice(from, from + take).join('\n'),
    };
  }

  function guardWrite() {
    if (config.connectorReadOnly) return 'connector is read-only (CONNECTOR_READONLY=1)';
    return null;
  }

  function fsWrite(rawPath, content, { mode = 'overwrite' } = {}) {
    const blocked = guardWrite();
    if (blocked) return { error: blocked };
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    const text = String(content ?? '');
    if (byteLength(text) > config.connectorMaxFileBytes) {
      return { error: `payload too large (${byteLength(text)} bytes > ${config.connectorMaxFileBytes} limit)` };
    }
    let exists = false;
    try {
      exists = fs.statSync(target.abs).isFile();
    } catch {
      /* new file */
    }
    if (exists) {
      const prev = fs.readFileSync(target.abs);
      if (looksBinary(prev)) return { error: `${target.rel} is binary; refusing to overwrite as text` };
    }
    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    if (mode === 'append' && exists) fs.appendFileSync(target.abs, text, 'utf8');
    else fs.writeFileSync(target.abs, text, 'utf8');
    return { path: target.rel, bytes: byteLength(text), created: !exists, sha256: crypto.createHash('sha256').update(text).digest('hex').slice(0, 16) };
  }

  /** Exact-substring edit. Refuses ambiguous matches so an agent cannot half-edit a file. */
  function fsEdit(rawPath, { find = '', replace = '', all = false } = {}) {
    const blocked = guardWrite();
    if (blocked) return { error: blocked };
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    if (!find) return { error: 'find must not be empty' };
    let before;
    try {
      before = fs.readFileSync(target.abs, 'utf8');
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    const count = before.split(find).length - 1;
    if (count === 0) return { error: `no match for find (${target.rel})` };
    if (count > 1 && !all) return { error: `find matched ${count} places; pass all=true or make find unique` };
    const after = all ? before.split(find).join(replace) : before.replace(find, replace);
    fs.writeFileSync(target.abs, after, 'utf8');
    return { path: target.rel, replacements: all ? count : 1, bytesBefore: byteLength(before), bytesAfter: byteLength(after) };
  }

  function fsDelete(rawPath) {
    const blocked = guardWrite();
    if (blocked) return { error: blocked };
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    if (target.rel === '.') return { error: 'refusing to delete the workspace root' };
    const st = fs.statSync(target.abs);
    if (st.isDirectory() && !st.isSymbolicLink()) return { error: `${target.rel} is a directory; pass recursive via shell_exec` };
    fs.unlinkSync(target.abs);
    audit('fs.delete', target.rel, null);
    return { path: target.rel, deleted: true };
  }

  function fsMkdir(rawPath) {
    const blocked = guardWrite();
    if (blocked) return { error: blocked };
    const target = resolveInRoot(rootDir, rawPath, denyPatterns);
    if (target.error) return { error: target.error };
    fs.mkdirSync(target.abs, { recursive: true });
    return { path: target.rel, created: true };
  }

  // ------------------------------------------------------------------ service

  function status() {
    return {
      service: 'night-storage-node',
      version,
      mode: config.headless ? 'headless' : 'panel+headless',
      connector: {
        enabled: true,
        root: path.basename(rootDir),
        readOnly: config.connectorReadOnly,
        execAllowed: config.connectorExec,
        ratePerMin: config.connectorRatePerMin,
        autoSyncSec: config.autoSyncSec,
      },
      node: process.version,
      uptimeSec: Math.round(process.uptime()),
      git: describeRepo(rootDir),
      workspace: path.basename(rootDir),
    };
  }

  async function diskAndMemory() {
    const sys = require('./system');
    const disk = await sys.getDiskReport({ appDir: rootDir, dataDir: config.dataDir, quotaGb: config.diskQuotaGb });
    const memory = sys.getMemoryReport();
    return {
      disk: { totalBytes: disk.totalBytes, usedBytes: disk.usedBytes, freeBytes: disk.freeBytes, source: disk.source, measuredBytes: disk.measuredBytes, container: disk.container },
      memory: { total: memory.total, used: memory.used, source: memory.source, container: memory.container },
    };
  }

  const SYNC_BRANCH = /^[A-Za-z0-9._/-]{1,120}$/;

  async function gitPull({ branch = '', runTests = false, restart = false } = {}, req = null) {
    if (config.connectorReadOnly) return { error: 'connector is read-only (CONNECTOR_READONLY=1)' };
    let target = String(branch || '').trim();
    if (!target) {
      const head = describeRepo(rootDir).head;
      const m = /^ref: refs\/heads\/(.+)$/.exec(head);
      target = m ? m[1] : '';
    }
    if (!SYNC_BRANCH.test(target) || target.includes('..') || target.startsWith('-') || target.startsWith('/')) {
      return { error: 'invalid branch name' };
    }
    const fetched = await runGit(['fetch', '--depth', '1', 'origin', target], { cwd: rootDir, timeoutMs: 120000 });
    if (!fetched.ok) {
      audit('git.pull', `fetch failed: ${fetched.stderr}`, req, false);
      return { error: 'git fetch failed', detail: fetched.stderr || fetched.stdout };
    }
    const before = (await runGit(['rev-parse', '--short', 'HEAD'], { cwd: rootDir })).stdout;
    const reset = await runGit(['reset', '--hard', `origin/${target}`], { cwd: rootDir });
    if (!reset.ok) return { error: 'git reset failed', detail: reset.stderr };
    const after = (await runGit(['rev-parse', '--short', 'HEAD'], { cwd: rootDir })).stdout;
    const out = { branch: target, before, after, changed: before !== after };
    if (runTests) {
      const tests = await runShell('npm test', { cwd: rootDir, timeoutMs: 300000, env: childEnv(rootDir) });
      out.tests = { exitCode: tests.exitCode ?? null, tail: String(tests.stdout || tests.error || '').split('\n').slice(-12).join('\n') };
      if (tests.exitCode !== 0) {
        // never leave the deploy on a red build
        await runGit(['reset', '--hard', before], { cwd: rootDir });
        out.rolledBackTo = before;
        out.error = 'tests failed — rolled back';
        audit('git.pull', `tests failed on ${after}, rolled back to ${before}`, req, false);
        return out;
      }
    }
    if (restart && out.changed) out.restart = scheduleRestart(req);
    audit('git.pull', `${target} ${before}->${after}${out.changed && restart ? ' (restart)' : ''}`, req);
    return out;
  }

  function scheduleRestart(req = null) {
    audit('service.restart', 'requested over connector', req);
    const handler = onRestart || defaultRestart;
    let executed = true;
    if (!config.connectorRestart) executed = false;
    if (executed) setTimeout(() => handler(), 250);
    return { scheduled: true, executed, note: executed ? 'process will exit; the supervisor relaunches it' : 'CONNECTOR_ALLOW_RESTART=0 — restart suppressed' };
  }

  function defaultRestart() {
    try {
      if (fs.existsSync('/usr/local/bin/nsnode')) {
        spawn('/usr/local/bin/nsnode', ['restart'], { detached: true, stdio: 'ignore' }).unref();
        return;
      }
    } catch {
      /* fall through */
    }
    process.exit(0); // nohup supervisor loop in install.sh starts a fresh node
  }

  // Secret material must never leave over the connector, only its presence.
  const SECRET_KEYS = new Set(['API_KEY', 'HMAC_SECRET', 'PANEL_PASSWORD', 'CONNECTOR_TOKEN', 'TLS_KEY_FILE']);

  function envFile() {
    return path.join(rootDir, '.env');
  }

  function parseEnv() {
    const map = new Map();
    let raw = '';
    try {
      raw = fs.readFileSync(envFile(), 'utf8');
    } catch {
      return { map, raw: '' };
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      map.set(trimmed.slice(0, eq).trim(), trimmed.slice(eq + 1).trim());
    }
    return { map, raw };
  }

  function envAction({ action = 'get', updates = {}, restart = false } = {}, req = null) {
    const { map } = parseEnv();
    if (action === 'get') {
      const safe = {};
      const secrets = [];
      for (const [k, v] of map) {
        if (SECRET_KEYS.has(k.toUpperCase())) {
          secrets.push(k);
          safe[k] = v ? `<set: ${v.length} chars>` : '<empty>';
        } else safe[k] = v;
      }
      return { action: 'get', env: safe, hiddenSecrets: secrets, note: 'secret values are never returned; rotate them from the panel or edit .env over SSH' };
    }
    if (action !== 'set') return { error: 'action must be get or set' };
    if (config.connectorReadOnly) return { error: 'connector is read-only (CONNECTOR_READONLY=1)' };
    const blocked = guardWrite();
    if (blocked) return { error: blocked };
    const patch = updates && typeof updates === 'object' ? updates : null;
    if (!patch) return { error: 'updates must be an object' };
    const keys = Object.keys(patch);
    if (!keys.length) return { error: 'updates is empty' };
    if (keys.length > 40) return { error: 'too many keys at once (40 max)' };
    const written = [];
    for (const key of keys) {
      if (!/^[A-Z][A-Z0-9_]{1,60}$/.test(key)) return { error: `invalid key name: ${key}` };
      const value = String(patch[key] ?? '');
      if (value.length > 4096 || value.includes('\n')) return { error: `invalid value for ${key}` };
      map.set(key, value);
      written.push(SECRET_KEYS.has(key.toUpperCase()) ? `${key}=<hidden>` : key);
    }
    const rendered = [...map].map(([k, v]) => `${k}=${v}`).join('\n') + '\n';
    const file = envFile();
    const tmp = `${file}.connector-tmp`;
    fs.writeFileSync(tmp, rendered, 'utf8');
    fs.renameSync(tmp, file); // atomic: a crash can never leave a half-written .env
    audit('env.set', written.join(','), req);
    return { action: 'set', written, count: written.length, restart: restart ? scheduleRestart(req) : undefined };
  }

  // -------------------------------------------------------------------- tools

  const TOOLS = [
    {
      name: 'server_status',
      description: 'Connector/service identity plus git HEAD and safety flags.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => ({ ...status(), resources: await diskAndMemory() }),
    },
    {
      name: 'fs_list',
      description: 'List files/dirs under the workspace root. .git, node_modules and secret files are never shown.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path relative to the workspace root (default: root)' },
          recursive: { type: 'boolean' },
          limit: { type: 'integer', minimum: 1, maximum: 2000 },
        },
        additionalProperties: false,
      },
      run: (args) => fsList(args.path, args),
    },
    {
      name: 'fs_read',
      description: 'Read a text file (line-windowed). Refuses binaries and files above the size limit.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer', minimum: 0, description: '0-based line offset' },
          limit: { type: 'integer', minimum: 1, maximum: 20000 },
        },
        required: ['path'],
        additionalProperties: false,
      },
      run: (args) => fsRead(args.path, args),
    },
    {
      name: 'fs_write',
      description: 'Create or replace a whole file with new content.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          mode: { type: 'string', enum: ['overwrite', 'append'] },
        },
        required: ['path', 'content'],
        additionalProperties: false,
      },
      run: (args, req) => {
        const out = fsWrite(args.path, args.content, { mode: args.mode });
        audit('fs.write', out.error ? `FAILED ${out.error}` : `${out.path} (${out.bytes}b)`, req, !out.error);
        return out;
      },
    },
    {
      name: 'fs_edit',
      description: 'Surgical find/replace inside one file. Fails if the match is missing or ambiguous (unless all=true).',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          find: { type: 'string' },
          replace: { type: 'string' },
          all: { type: 'boolean' },
        },
        required: ['path', 'find', 'replace'],
        additionalProperties: false,
      },
      run: (args, req) => {
        const out = fsEdit(args.path, args);
        audit('fs.edit', out.error ? `FAILED ${out.error}` : `${out.path} x${out.replacements}`, req, !out.error);
        return out;
      },
    },
    {
      name: 'fs_mkdir',
      description: 'Create a directory under the workspace root.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      run: (args) => fsMkdir(args.path),
    },
    {
      name: 'fs_delete',
      description: 'Delete one file (no directories, never .env or secrets).',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      run: (args, req) => {
        const out = fsDelete(args.path);
        audit('fs.delete', out.error ? `FAILED ${out.error}` : args.path, req, !out.error);
        return out;
      },
    },
    {
      name: 'shell_exec',
      description: 'Run one bash command in the workspace root. Requires CONNECTOR_ALLOW_EXEC=1. Secrets are stripped from the child environment.',
      inputSchema: {
        type: 'object',
        properties: {
          command: { type: 'string', maxLength: 8000 },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000 },
        },
        required: ['command'],
        additionalProperties: false,
      },
      run: async (args, req) => {
        if (!config.connectorExec) return { error: 'shell access is disabled (set CONNECTOR_ALLOW_EXEC=1 in .env)' };
        const out = await runShell(String(args.command || ''), {
          cwd: rootDir,
          timeoutMs: args.timeoutMs,
          env: childEnv(rootDir),
        });
        audit('shell.exec', out.error ? `FAILED ${out.error}` : `$ ${String(args.command).slice(0, 160)} -> exit ${out.exitCode}`, req, !out.error);
        return out;
      },
    },
    {
      name: 'git_status',
      description: 'Branch, HEAD, and working-tree changes of the deployment.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: async () => {
        const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: rootDir });
        const head = await runGit(['log', '-1', '--format=%h %s'], { cwd: rootDir });
        const porcelain = await runGit(['status', '--porcelain'], { cwd: rootDir });
        return {
          branch: branch.stdout,
          head: head.stdout,
          dirty: porcelain.stdout.split('\n').filter(Boolean),
          root: path.basename(rootDir),
        };
      },
    },
    {
      name: 'git_log',
      description: 'Recent commits.',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } },
        additionalProperties: false,
      },
      run: async (args) => {
        const res = await runGit(['log', `-${Math.min(Math.max(Number(args.limit) || 10, 1), 100)}`, '--format=%h %ad %s', '--date=short'], { cwd: rootDir });
        return { commits: res.stdout.split('\n').filter(Boolean) };
      },
    },
    {
      name: 'git_diff',
      description: 'Unified diff of uncommitted work (or a commit range), truncated.',
      inputSchema: {
        type: 'object',
        properties: { staged: { type: 'boolean' }, maxChars: { type: 'integer', minimum: 1000, maximum: 200000 } },
        additionalProperties: false,
      },
      run: async (args) => {
        const res = await runGit(['diff', ...(args.staged ? ['--cached'] : [])], { cwd: rootDir });
        const cap = Math.min(Math.max(Number(args.maxChars) || 40000, 1000), 200000);
        return { diff: res.stdout.slice(0, cap), truncated: res.stdout.length > cap, lines: res.stdout.split('\n').length };
      },
    },
    {
      name: 'deploy_pull',
      description: 'Fetch + hard-reset the deployment to a branch on origin, optionally run npm test (auto-rollback on failure) and restart the service.',
      inputSchema: {
        type: 'object',
        properties: {
          branch: { type: 'string', description: 'Defaults to the currently checked-out branch' },
          runTests: { type: 'boolean' },
          restart: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      run: async (args, req) => gitPull(args, req),
    },
    {
      name: 'env_config',
      description: "Read .env (secret values are masked) or set keys atomically. Use action='set' with updates={KEY:'value'}.",
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set'] },
          updates: { type: 'object', additionalProperties: { type: 'string' } },
          restart: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      run: (args, req) => envAction(args, req),
    },
    {
      name: 'service_restart',
      description: 'Restart the node process so new code/config takes effect (the supervisor relaunches it).',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      run: (args, req) => scheduleRestart(req),
    },
    {
      name: 'logs_tail',
      description: 'Recent server log lines (uploads, encodes, connector audit).',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 500 },
          level: { type: 'string', enum: ['info', 'warn', 'error'] },
          category: { type: 'string' },
        },
        additionalProperties: false,
      },
      run: (args) => {
        const items = store.getLogs({
          limit: Math.min(Math.max(Number(args.limit) || 80, 1), 500),
          level: args.level || '',
          category: args.category || '',
        });
        return { count: items.length, items };
      },
    },
    {
      name: 'videos_list',
      description: 'Stored videos with status, size and playback ids (the node\'s own media library).',
      inputSchema: {
        type: 'object',
        properties: { limit: { type: 'integer', minimum: 1, maximum: 500 } },
        additionalProperties: false,
      },
      run: (args) => {
        const n = Math.min(Math.max(Number(args.limit) || 50, 1), 200);
        const { total, items } = store.listVideos({ limit: n });
        return {
          total,
          count: items.length,
          items: items.map((v) => ({
            id: v.id,
            title: v.title,
            status: v.status,
            size: v.size,
            qualities: (v.qualities || []).length,
            hasHls: Boolean(v.hasHls),
            views: v.views || 0,
          })),
        };
      },
    },
  ];

  const byName = new Map(TOOLS.map((t) => [t.name, t]));

  function toolDefs() {
    if (config.connectorExec) return TOOLS;
    // Do not advertise a tool that would only answer "disabled": that wastes the
    // agent's context and invites it to retry.
    return TOOLS.filter((t) => t.name !== 'shell_exec');
  }

  // ------------------------------------------------------- MCP (JSON-RPC 2.0)

  async function handleMcp(req, res) {
    const reject = (code, payload, headers) => {
      req.resume(); // never leave an unread body stalling the client
      return json(res, code, payload, headers);
    };
    if (!enabled()) return reject(404, { error: 'not found' });
    if (!authorized(req)) return reject(401, { error: 'invalid connector token' });
    const rl = limit(`mcp:${clientIp(req)}`);
    if (!rl.allowed) return reject(429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfter) });

    let body;
    try {
      body = await readJsonBody(req, 4 * 1024 * 1024);
    } catch (err) {
      return json(res, 400, { error: err.message || 'bad json' });
    }

    const single = !Array.isArray(body);
    const messages = single ? [body] : body;
    const replies = [];

    for (const msg of messages) {
      const id = msg?.id;
      const method = String(msg?.method || '');
      const params = msg?.params || {};
      if (!method) continue;
      if (method.startsWith('notifications/') || method === 'initialized') {
        if (!single) replies.push({ jsonrpc: '2.0', id: id ?? null, result: {} });
        continue;
      }
      try {
        if (method === 'initialize') {
          replies.push({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: String(params.protocolVersion || PROTOCOL_VERSION),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'night-storage-node', version, title: 'Night Storage Node connector' },
              instructions: `Files and service control for the workspace '${path.basename(rootDir)}'. Writes ${config.connectorReadOnly ? 'DISABLED (read-only)' : 'allowed'}; shell ${config.connectorExec ? 'allowed' : 'disabled'}.`,
            },
          });
        } else if (method === 'ping') {
          replies.push({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'tools/list') {
          replies.push({
            jsonrpc: '2.0',
            id,
            result: {
              tools: toolDefs().map(({ run, ...def }) => def),
            },
          });
        } else if (method === 'tools/call') {
          const name = String(params.name || '');
          const tool = byName.get(name);
          if (!tool) {
            replies.push({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${name}` } });
            continue;
          }
          if (!toolDefs().includes(tool)) {
            // Known but switched off: answer as a tool result so the agent reads why
            // instead of treating it as a protocol failure and retrying.
            replies.push({
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify({ error: `${name} is disabled on this node (see server_status / connector flags)`, enabled: false }, null, 2) }],
                isError: true,
              },
            });
            continue;
          }
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          let payload;
          let isError = false;
          try {
            payload = await tool.run(args, req);
            if (payload && payload.error) isError = true;
          } catch (err) {
            payload = { error: err?.message || String(err) };
            isError = true;
            audit(name, `threw: ${payload.error}`, req, false);
          }
          const text = JSON.stringify(payload, null, 2).slice(0, MAX_ARG_TEXT);
          replies.push({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text }], isError },
          });
        } else {
          replies.push({ jsonrpc: '2.0', id: id ?? null, error: { code: -32601, message: `method not found: ${method}` } });
        }
      } catch (err) {
        replies.push({ jsonrpc: '2.0', id: id ?? null, error: { code: -32603, message: err?.message || 'internal error' } });
      }
    }

    const reply = single ? replies[0] || { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'empty request' } } : replies;
    return json(res, 200, reply, { 'cache-control': 'no-store' });
  }

  // ------------------------------------------------------------------ REST API

  async function handleConnectorRest(req, res, url, pathname) {
    const method = String(req.method || 'GET').toUpperCase();
    const reject = (code, payload, headers) => {
      if (method !== 'GET' && method !== 'HEAD') req.resume();
      return json(res, code, payload, headers);
    };
    if (!enabled()) return reject(404, { error: 'connector disabled — set CONNECTOR_TOKEN in .env' });
    if (!authorized(req)) return reject(401, { error: 'invalid connector token' });
    const rl = limit(`rest:${clientIp(req)}`);
    if (!rl.allowed) return reject(429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfter) });
    const sub = pathname.replace(/^\/connector\/?/, '');

    if (sub === 'status' && method === 'GET') {
      const resources = await diskAndMemory();
      const videos = store.listVideos({ limit: 200 }).items;
      return json(res, 200, {
        ...status(),
        ...resources,
        videos: {
          total: videos.length,
          ready: videos.filter((v) => v.status === 'ready').length,
          failed: videos.filter((v) => v.status === 'failed').length,
          bytes: videos.reduce((s, v) => s + (v.size || 0), 0),
        },
        tools: toolDefs().map(({ run, ...d }) => d.name),
        napiHint: `/Napi ${config.publicBaseUrl || `http://${config.host}:${config.port}`} <API_KEY>`,
      });
    }

    if (sub === 'logs' && method === 'GET') {
      const items = store.getLogs({
        limit: Number(url.searchParams.get('limit')) || 80,
        level: url.searchParams.get('level') || '',
        category: url.searchParams.get('category') || '',
      });
      const q = (url.searchParams.get('q') || '').toLowerCase();
      return json(res, 200, { count: items.length, items: q ? items.filter((l) => String(l.message).toLowerCase().includes(q)) : items });
    }

    if (sub === 'tools' && method === 'GET') {
      return json(res, 200, { tools: toolDefs().map(({ run, ...d }) => d) });
    }

    // REST mirror of the file tools for agents that cannot speak MCP.
    if (sub === 'files' && method === 'GET') {
      const p = url.searchParams.get('path') || '';
      if (url.searchParams.get('list') === '1') return json(res, 200, fsList(p, { recursive: url.searchParams.get('recursive') === '1' }));
      return json(res, 200, fsRead(p, { offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 2000 }));
    }

    let body = {};
    if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
      try {
        body = await readJsonBody(req, 16 * 1024 * 1024);
      } catch (err) {
        return json(res, 400, { error: err.message || 'bad json' });
      }
    }

    if (sub === 'files' && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      const mode = method === 'PATCH' ? 'edit' : 'write';
      let out;
      if (mode === 'edit') out = fsEdit(body.path, { find: body.find, replace: body.replace, all: Boolean(body.all) });
      else out = fsWrite(body.path, body.content, { mode: body.mode });
      audit(mode === 'edit' ? 'fs.edit' : 'fs.write', out.error ? `FAILED ${out.error}` : String(body.path || ''), req, !out.error);
      return json(res, out.error ? 400 : 200, out);
    }

    if (sub === 'call' && method === 'POST') {
      const tool = byName.get(String(body.name || ''));
      if (!tool || !toolDefs().includes(tool)) return json(res, 404, { error: `unknown tool: ${body.name}` });
      let out;
      try {
        out = await tool.run(body.arguments || {}, req);
      } catch (err) {
        out = { error: err?.message || String(err) };
      }
      return json(res, 200, { name: body.name, result: out });
    }

    if (sub === 'sync' && method === 'POST') {
      const out = await gitPull({ branch: body.branch, runTests: body.runTests !== false, restart: body.restart !== false }, req);
      return json(res, out.error ? 500 : 200, out);
    }

    if (sub === 'exec' && method === 'POST') {
      if (!config.connectorExec) return json(res, 403, { error: 'shell access is disabled (CONNECTOR_ALLOW_EXEC=1 to enable)' });
      const out = await runShell(String(body.command || ''), { cwd: rootDir, timeoutMs: body.timeoutMs, env: childEnv(rootDir) });
      audit('shell.exec', out.error ? `FAILED ${out.error}` : `$ ${String(body.command).slice(0, 160)} -> exit ${out.exitCode}`, req, !out.error);
      return json(res, 200, out);
    }

    if (sub === 'env' && method === 'POST') {
      const out = envAction({ action: body.action || 'get', updates: body.updates, restart: body.restart }, req);
      return json(res, out.error ? 400 : 200, out);
    }

    if (sub === 'restart' && method === 'POST') {
      return json(res, 202, { accepted: true, restart: scheduleRestart(req) });
    }

    return json(res, 404, { error: 'unknown connector endpoint', endpoints: ['/connector/status', '/connector/logs', '/connector/tools', '/connector/files', '/connector/call', '/connector/sync', '/connector/exec', '/connector/env', '/connector/restart', 'POST /mcp'] });
  }

  /**
   * Zero-Action-minute deploys: poll origin and fast-forward. Restart is only
   * triggered when HEAD actually moved, so an idle poll never kills the service.
   */
  function startAutoSync() {
    if (!config.autoSyncSec || !enabled()) return null;
    const everyMs = Math.max(15, config.autoSyncSec) * 1000;
    const timer = setInterval(async () => {
      try {
        const res = await gitPull({ runTests: false, restart: true }, null);
        if (res.error) store.addLog('warn', 'connector', `auto-sync: ${res.error} ${res.detail || ''}`.trim());
        else if (res.changed) store.addLog('info', 'connector', `auto-sync deployed ${res.before} -> ${res.after} (${res.branch})`);
      } catch (err) {
        store.addLog('warn', 'connector', `auto-sync threw: ${err?.message || err}`);
      }
    }, everyMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return {
    enabled,
    handleMcp,
    handleConnectorRest,
    startAutoSync,
    tools: () => toolDefs().map(({ run, ...d }) => d),
    // exported for tests
    _internals: { resolveInRoot, fsList, fsRead, fsWrite, fsEdit, envAction, matchesAny, constantTimeEqual },
  };
}

function json(res, code, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    // Browser-hosted agents (Copilot web, Claude web connectors) preflight these.
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'Content-Type, Authorization, X-Connector-Token',
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    ...extraHeaders,
  });
  res.end(body);
  return true;
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

module.exports = { createConnector, PROTOCOL_VERSION, HARD_DENY, resolveInRoot, matchesAny };
