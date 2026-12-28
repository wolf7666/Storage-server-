'use strict';

/**
 * The tool surface agents get. Every entry declares the scope it requires, so the
 * MCP `tools/list` reply and the actual dispatch enforce the same policy — an agent
 * can never call a tool it was not shown.
 */

const path = require('node:path');
const fs = require('node:fs');
const { spawn, execFile } = require('node:child_process');

const OBJ = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const STR = (description) => ({ type: 'string', description });
const BOOL = (description) => ({ type: 'boolean', description });

/** Env vars that must never reach a shell an agent asked us to run. */
const SCRUB_ENV = ['GATEWAY_TOKEN', 'GATEWAY_SIGNING_SECRET', 'TLS_KEY_FILE'];

function childEnv(root) {
  const env = { ...process.env };
  for (const key of SCRUB_ENV) delete env[key];
  // Anything the operator named as a secret is stripped by name pattern too.
  for (const key of Object.keys(env)) {
    if (/TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY$/i.test(key) && !['GH_TOKEN', 'GITHUB_TOKEN'].includes(key)) delete env[key];
  }
  env.PATH = env.PATH || '/usr/local/bin:/usr/bin:/bin';
  env.AGENT_GATEWAY = '1';
  env.GATEWAY_ROOT = root;
  return env;
}

function runShell(command, { cwd, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve) => {
    if (typeof command !== 'string' || !command.length) return resolve({ error: 'command must be a non-empty string' });
    if (command.length > 20000) return resolve({ error: 'command too long (20000 chars max)' });
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(command)) return resolve({ error: 'command contains control characters' });
    const cap = maxOutputBytes;
    const child = spawn('/bin/bash', ['-lc', command], { cwd, env: childEnv(cwd), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let overflow = false;
    const timer = setTimeout(() => {
      child.killedByTimeout = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => {
      if (Buffer.byteLength(stdout) < cap) stdout += d.toString('utf8');
      else overflow = true;
    });
    child.stderr.on('data', (d) => {
      if (Buffer.byteLength(stderr) < cap) stderr += d.toString('utf8');
      else overflow = true;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ error: err.message });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: typeof code === 'number' ? code : null,
        signal: signal || null,
        timedOut: Boolean(child.killedByTimeout),
        stdout: stdout.slice(0, cap),
        stderr: stderr.slice(0, cap),
        truncated: overflow || Buffer.byteLength(stdout) >= cap || Buffer.byteLength(stderr) >= cap,
      });
    });
  });
}

function runGit(args, { cwd, timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        exitCode: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || (err && err.message) || '').trim(),
      });
    });
  });
}

function validBranch(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}(\/[A-Za-z0-9._-]+)*$/.test(name) && !name.includes('..');
}

function dirSize(dir, budget = 2_000_000) {
  let bytes = 0;
  let files = 0;
  const stack = [dir];
  while (stack.length && files < budget) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      try {
        bytes += fs.statSync(full).size;
        files += 1;
      } catch {
        /* raced */
      }
    }
  }
  return { bytes, files };
}

function buildTools({ config, workspace, credentials, audit, log, identity, link = () => ({ error: 'signed links are not wired up on this gateway' }) }) {
  const root = workspace.root;

  const restart = () => {
    const note = { scheduled: true, executed: config.restartEnabled, method: config.restartCommand ? 'command' : 'self-exit' };
    if (!config.restartEnabled) {
      note.blocked = 'GATEWAY_ALLOW_RESTART=0';
      return note;
    }
    setTimeout(() => {
      try {
        if (config.restartCommand) {
          spawn('/bin/bash', ['-lc', config.restartCommand], { cwd: root, detached: true, stdio: 'ignore' }).unref();
        } else {
          process.exit(0); // the supervisor loop in install.sh relaunches us
        }
      } catch (err) {
        log('error', `restart failed: ${err.message}`);
      }
    }, 250);
    return note;
  };

  const tools = [
    // ---------------------------------------------------------------- status
    {
      name: 'gateway_status',
      scope: 'read',
      description: 'What this gateway is, which workspace it exposes, your scopes, and honest host resource numbers.',
      inputSchema: OBJ({}),
      async run(args, ctx) {
        const sys = require('./system');
        const disk = await sys.getDiskReport({ appDir: root, dataDir: root, quotaGb: config.diskQuotaGb });
        const memory = sys.getMemoryReport();
        const head = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
        const commit = await runGit(['log', '-1', '--format=%h %s', '--date=short'], { cwd: root });
        return {
          service: identity.service,
          version: identity.version,
          role: 'ai-agent gateway (headless)',
          workspace: { root, name: path.basename(root), maxFileMb: Math.round(config.maxFileBytes / 1024 / 1024) },
          tools: { total: tools.length, forYou: visibleFor(ctx.credential).map((t) => t.name) },
          yourCredential: { id: ctx.credential.id, label: ctx.credential.label, scopes: ctx.credential.scopes },
          capabilities: {
            write: ctx.credential.scopes.includes('write'),
            exec: config.execEnabled,
            restart: config.restartEnabled,
            autoSyncSec: config.autoSyncSec,
            deployBranch: config.deployBranch || head.stdout || '(checked-out branch)',
          },
          git: { branch: head.stdout, head: commit.stdout },
          disk: {
            source: disk.source,
            totalBytes: disk.totalBytes,
            usedBytes: disk.usedBytes,
            freeBytes: disk.freeBytes,
            measuredBytes: disk.measuredBytes,
            container: disk.container,
          },
          memory: { total: memory.total, used: memory.used, source: memory.source, container: memory.container },
          node: process.version,
          uptimeSec: Math.round(process.uptime()),
          toolCount: tools.length,
        };
      },
    },
    {
      name: 'system_stats',
      scope: 'read',
      description: 'Workspace size, file count, load average and per-credential usage counters.',
      inputSchema: OBJ({}),
      run(args, ctx) {
        const size = dirSize(root);
        return {
          workspaceFiles: size.files,
          workspaceBytes: size.bytes,
          loadAvg: require('node:os').loadavg().map((n) => Number(n.toFixed(2))),
          credentials: credentials.list().map((c) => ({ id: c.id, label: c.label, scopes: c.scopes, uses: c.uses || 0, lastUsedAt: c.lastUsedAt })),
          caller: { id: ctx.credential.id, label: ctx.credential.label },
        };
      },
    },

    // ------------------------------------------------------------------ fs
    {
      name: 'fs_list',
      scope: 'read',
      description: 'List a directory inside the workspace. Paths are workspace-relative ("/" is the root). Protected paths (.env, .git, keys) are never listed.',
      inputSchema: OBJ({
        path: STR('directory, default "/"'),
        recursive: BOOL('descend a few levels'),
        depth: { type: 'integer', minimum: 1, maximum: 9 },
        glob: STR('only entries whose path matches this glob, e.g. "*.js" or "src/**"'),
        limit: { type: 'integer', minimum: 1, maximum: 5000 },
      }),
      run: (args) => workspace.list(args.path || '/', args),
    },
    {
      name: 'fs_read',
      scope: 'read',
      description: 'Read a text file with a line window. Returns sha256 so fs_write can detect a concurrent change.',
      inputSchema: OBJ({
        path: STR('file path'),
        offset: { type: 'integer', minimum: 0, description: '0-based line offset' },
        limit: { type: 'integer', minimum: 1, maximum: 20000, description: 'lines to return' },
        encoding: { type: 'string', enum: ['utf8', 'base64'] },
      }, ['path']),
      run: (args) => workspace.read(args.path, args),
    },
    {
      name: 'fs_stat',
      scope: 'read',
      description: 'Size, type and permissions of one path.',
      inputSchema: OBJ({ path: STR('path') }, ['path']),
      run: (args) => workspace.stat(args.path),
    },
    {
      name: 'fs_search',
      scope: 'read',
      description: 'Regex search across workspace text files (no shell needed).',
      inputSchema: OBJ({
        pattern: STR('JavaScript regex'),
        path: STR('directory to search, default "/"'),
        glob: STR('filename glob filter, e.g. "*.ts"'),
        ignoreCase: BOOL(),
        maxResults: { type: 'integer', minimum: 1, maximum: 500 },
      }, ['pattern']),
      run: (args) => workspace.search(args),
    },
    {
      name: 'fs_write',
      scope: 'write',
      description: 'Create or replace a whole file. Atomic. Pass ifSha256 from fs_read to avoid clobbering a newer version.',
      inputSchema: OBJ({
        path: STR('file path'),
        content: STR('full file content'),
        mode: { type: 'string', enum: ['overwrite', 'append'] },
        ifSha256: STR('require the current file to hash to this value'),
      }, ['path', 'content']),
      run: (args, ctx) => {
        const out = workspace.write(args.path, args.content, { mode: args.mode, ifSha256: args.ifSha256 });
        audit('fs.write', out.error ? `FAILED ${out.error}` : `${out.path} ${out.bytes}b (${out.created ? 'created' : 'replaced'})`, ctx, !out.error);
        return out;
      },
    },
    {
      name: 'fs_edit',
      scope: 'write',
      description: 'Surgical find/replace in one file. Fails on zero or ambiguous matches unless all=true — safest way to change existing code.',
      inputSchema: OBJ({
        path: STR('file path'),
        find: STR('exact text to find'),
        replace: STR('replacement text'),
        all: BOOL('replace every occurrence'),
      }, ['path', 'find', 'replace']),
      run: (args, ctx) => {
        const out = workspace.edit(args.path, args);
        audit('fs.edit', out.error ? `FAILED ${out.error}` : `${out.path} x${out.replacements}`, ctx, !out.error);
        return out;
      },
    },
    {
      name: 'fs_mkdir',
      scope: 'write',
      description: 'Create a directory (parents included).',
      inputSchema: OBJ({ path: STR('directory path') }, ['path']),
      run: (args, ctx) => {
        const out = workspace.mkdir(args.path);
        audit('fs.mkdir', out.error ? `FAILED ${out.error}` : args.path, ctx, !out.error);
        return out;
      },
    },
    {
      name: 'fs_move',
      scope: 'write',
      description: 'Rename or move within the workspace.',
      inputSchema: OBJ({ from: STR('source'), to: STR('destination') }, ['from', 'to']),
      run: (args, ctx) => {
        const out = workspace.move(args.from, args.to);
        audit('fs.move', out.error ? `FAILED ${out.error}` : `${args.from} -> ${args.to}`, ctx, !out.error);
        return out;
      },
    },
    {
      name: 'fs_remove',
      scope: 'write',
      description: 'Delete a file, or a directory with recursive=true (max 5000 entries).',
      inputSchema: OBJ({ path: STR('path'), recursive: BOOL() }, ['path']),
      run: (args, ctx) => {
        const out = workspace.remove(args.path, { recursive: Boolean(args.recursive) });
        audit('fs.remove', out.error ? `FAILED ${out.error}` : `${args.path}${args.recursive ? ' (recursive)' : ''}`, ctx, !out.error);
        return out;
      },
    },

    // ---------------------------------------------------------------- shell
    {
      name: 'shell_exec',
      scope: 'exec',
      description: 'Run one bash command in the workspace root (npm, git, curl, editors…). Secrets are stripped from the environment; output and runtime are capped.',
      inputSchema: OBJ({
        command: STR('bash command line'),
        timeoutSec: { type: 'integer', minimum: 1, maximum: 3600 },
      }, ['command']),
      async run(args, ctx) {
        if (!config.execEnabled) return { error: 'shell access is disabled on this gateway (GATEWAY_ALLOW_EXEC=0)' };
        const timeoutMs = Math.min((Number(args.timeoutSec) || config.execTimeoutMs / 1000) * 1000, config.execMaxMs);
        const out = await runShell(String(args.command || ''), { cwd: root, timeoutMs, maxOutputBytes: config.maxOutputBytes });
        audit('shell.exec', out.error ? `FAILED ${out.error}` : `$ ${String(args.command).slice(0, 180)} -> exit ${out.exitCode}${out.timedOut ? ' (timeout)' : ''}`, ctx, !out.error);
        return out;
      },
    },

    // ------------------------------------------------------------------ git
    {
      name: 'git_status',
      scope: 'read',
      description: 'Branch, HEAD and porcelain status of the deployment.',
      inputSchema: OBJ({}),
      async run() {
        const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
        const head = await runGit(['log', '-1', '--format=%h %ad %s', '--date=short'], { cwd: root });
        const status = await runGit(['status', '--porcelain=v1'], { cwd: root });
        const remote = await runGit(['config', '--get', 'remote.origin.url'], { cwd: root });
        return {
          isRepo: branch.ok,
          branch: branch.stdout,
          head: head.stdout,
          origin: remote.stdout ? remote.stdout.replace(/\/\/[^@/]*@/, '//') : '',
          changes: status.stdout.split('\n').filter(Boolean).slice(0, 300),
          changeCount: status.stdout.split('\n').filter(Boolean).length,
        };
      },
    },
    {
      name: 'git_log',
      scope: 'read',
      description: 'Recent commits.',
      inputSchema: OBJ({ limit: { type: 'integer', minimum: 1, maximum: 200 }, oneline: BOOL() }),
      async run(args) {
        const n = Math.min(Math.max(Number(args.limit) || 20, 1), 200);
        const res = await runGit(['log', `-${n}`, args.oneline === false ? '--format=%h %ad %an %s' : '--oneline', '--date=short'], { cwd: root });
        return { commits: res.stdout.split('\n').filter(Boolean) };
      },
    },
    {
      name: 'git_diff',
      scope: 'read',
      description: 'Uncommitted diff (staged optional), truncated to keep your context small.',
      inputSchema: OBJ({ staged: BOOL(), path: STR('limit to one path'), maxChars: { type: 'integer', minimum: 500, maximum: 400000 } }),
      async run(args) {
        const res = await runGit(['diff', ...(args.staged ? ['--cached'] : []), ...(args.path ? ['--', args.path] : [])], { cwd: root });
        const cap = Math.min(Math.max(Number(args.maxChars) || 60000, 500), 400000);
        return { diff: res.stdout.slice(0, cap), truncated: res.stdout.length > cap, stat: (await runGit(['diff', '--stat', ...(args.staged ? ['--cached'] : [])], { cwd: root })).stdout };
      },
    },

    // --------------------------------------------------------------- deploy
    {
      name: 'deploy_pull',
      scope: 'deploy',
      description: 'Fetch + fast-forward the deployment to origin, run the test suite if asked, roll back automatically on failure, then restart when code changed.',
      inputSchema: OBJ({
        branch: STR('branch to deploy; defaults to DEPLOY_BRANCH or the checked-out branch'),
        runTests: BOOL('npm test before switching traffic (default true)'),
        restart: BOOL('restart the service when HEAD moved (default true)'),
      }),
      async run(args, ctx) {
        let branch = String(args.branch || config.deployBranch || '').trim();
        if (!branch) {
          const cur = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: root });
          branch = cur.stdout;
        }
        if (!validBranch(branch)) return { error: `invalid branch name: ${branch}` };
        const fetched = await runGit(['fetch', '--depth', '1', 'origin', branch], { cwd: root, timeoutMs: 180000 });
        if (!fetched.ok) {
          audit('deploy.pull', `FAILED fetch ${branch}: ${fetched.stderr || fetched.stdout}`, ctx, false);
          return { error: `git fetch origin ${branch} failed`, detail: fetched.stderr || fetched.stdout };
        }
        const before = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).stdout;
        const short = (sha1) => String(sha1 || '').slice(0, 7);
        const reset = await runGit(['reset', '--hard', 'FETCH_HEAD'], { cwd: root });
        if (!reset.ok) return { error: 'git reset failed', detail: reset.stderr };
        const after = (await runGit(['rev-parse', 'HEAD'], { cwd: root })).stdout;
        const result = { branch, before: short(before), after: short(after), changed: before !== after };
        if (args.runTests !== false) {
          const tests = await runShell('npm test', { cwd: root, timeoutMs: Math.min(config.execMaxMs * 2, 900000), maxOutputBytes: config.maxOutputBytes });
          result.tests = { exitCode: tests.exitCode, tail: (tests.stdout + tests.stderr).split('\n').filter(Boolean).slice(-15).join('\n') };
          if (tests.exitCode !== 0) {
            await runGit(['reset', '--hard', before], { cwd: root });
            result.rolledBackTo = short(before);
            result.error = 'tests failed; deployment rolled back';
            audit('deploy.pull', `FAILED tests on ${short(after)}, rolled back to ${short(before)}`, ctx, false);
            return result;
          }
        }
        if (result.changed && args.restart !== false) result.restart = restart();
        audit('deploy.pull', `${branch} ${short(before)}->${short(after)}${result.changed && args.restart !== false ? ' +restart' : ''}`, ctx);
        return result;
      },
    },
    {
      name: 'service_restart',
      scope: 'deploy',
      description: 'Restart the gateway process so new code/config is live. The supervisor relaunches it; in-flight requests are lost.',
      inputSchema: OBJ({}),
      run(args, ctx) {
        audit('service.restart', 'requested', ctx);
        return restart();
      },
    },
    {
      name: 'env_config',
      scope: 'deploy',
      description: "Read the gateway's own .env (secret values masked) or set keys atomically. Separate from fs_write, which cannot touch .env.",
      inputSchema: OBJ({
        action: { type: 'string', enum: ['get', 'set'] },
        updates: { type: 'object', additionalProperties: { type: 'string' }, description: 'keys to set (action=set)' },
        restart: BOOL('restart after writing'),
      }),
      run(args, ctx) {
        const file = config.envFile;
        const map = new Map();
        try {
          for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
            const t = line.trim();
            if (!t || t.startsWith('#')) continue;
            const eq = t.indexOf('=');
            if (eq > 0) map.set(t.slice(0, eq).trim(), t.slice(eq + 1).trim());
          }
        } catch {
          /* no .env yet */
        }
        if ((args.action || 'get') === 'get') {
          const env = {};
          const hidden = [];
          for (const [k, v] of map) {
            if (/TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(k)) {
              hidden.push(k);
              env[k] = v ? `<set: ${v.length} chars>` : '<empty>';
            } else env[k] = v;
          }
          return { action: 'get', file: path.basename(file), env, hidden, note: 'secret values are never returned over the gateway' };
        }
        const updates = args.updates;
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) return { error: 'updates must be an object' };
        const keys = Object.keys(updates);
        if (!keys.length) return { error: 'updates is empty' };
        if (keys.length > 60) return { error: 'too many keys at once (60 max)' };
        const written = [];
        for (const key of keys) {
          if (!/^[A-Z][A-Z0-9_]{0,64}$/.test(key)) return { error: `invalid key name: ${key}` };
          const value = String(updates[key] ?? '');
          if (value.length > 4096 || /[\r\n]/.test(value)) return { error: `invalid value for ${key}` };
          map.set(key, value);
          written.push(/TOKEN|SECRET|PASSWORD|KEY|CREDENTIAL/i.test(key) ? `${key}=<hidden>` : key);
        }
        const tmp = `${file}.env-write.tmp`;
        fs.writeFileSync(tmp, [...map].map(([k, v]) => `${k}=${v}`).join('\n') + '\n', { mode: 0o600 });
        fs.renameSync(tmp, file);
        audit('env.set', written.join(','), ctx);
        return { action: 'set', written: keys.length, keys: written, restart: args.restart ? restart() : undefined };
      },
    },
    {
      name: 'logs_tail',
      scope: 'read',
      description: 'Recent gateway log lines, including the audit trail of every agent action.',
      inputSchema: OBJ({
        limit: { type: 'integer', minimum: 1, maximum: 1000 },
        level: { type: 'string', enum: ['info', 'warn', 'error'] },
        category: STR('e.g. audit, auth, deploy'),
        search: STR('substring filter'),
      }),
      run: (args) => identity.getLogs(args),
    },

    // ------------------------------------------------------------ credentials
    {
      name: 'file_link',
      scope: 'read',
      description: 'Make a short-lived signed URL for one workspace file, so a human can open it in a browser without being given your token.',
      inputSchema: OBJ({ path: STR('file to share'), ttlSec: { type: 'integer', minimum: 60, maximum: 604800 } }, ['path']),
      run: (args) => {
        try {
          return { url: link(args.path, args.ttlSec), expiresInSeconds: Number(args.ttlSec) || config.linkTtlSec };
        } catch (err) {
          return { error: err?.message || String(err) };
        }
      },
    },
    {
      name: 'credentials_list',
      scope: 'admin',
      description: 'List issued agent credentials (labels and scopes only — tokens are hashed at rest and never readable back).',
      inputSchema: OBJ({}),
      run: () => ({ credentials: credentials.list(), note: 'to rotate, revoke and re-add; tokens are shown once at creation' }),
    },
    {
      name: 'credentials_add',
      scope: 'admin',
      description: 'Mint a new agent token with explicit scopes. The plaintext token is returned exactly once.',
      inputSchema: OBJ({
        label: STR('who/what this token is for'),
        scopes: { type: 'array', items: { type: 'string', enum: config.scopes }, description: 'subset of read/write/exec/deploy/admin' },
        note: STR('free-form remark'),
      }, ['label']),
      run: (args, ctx) => {
        const granted = credentials.create({
          label: args.label,
          scopes: Array.isArray(args.scopes) && args.scopes.length ? args.scopes.filter((s) => config.scopes.includes(s)) : ['read', 'write'],
          note: args.note,
        });
        audit('credentials.add', `${granted.credential.label} [${granted.credential.scopes.join(',')}] by ${ctx.credential.id}`, ctx);
        return {
          token: granted.token,
          scopes: granted.credential.scopes,
          label: granted.credential.label,
          id: granted.credential.id,
          warning: 'store this now — only its hash is kept on disk',
        };
      },
    },
    {
      name: 'credentials_revoke',
      scope: 'admin',
      description: 'Revoke a credential by id. Takes effect on the next request.',
      inputSchema: OBJ({ id: STR('credential id') }, ['id']),
      run: (args, ctx) => {
        const ok = credentials.revoke(String(args.id));
        audit('credentials.revoke', `${args.id} ${ok ? 'ok' : 'not found'} by ${ctx.credential.id}`, ctx, ok);
        return { revoked: ok, id: args.id };
      },
    },
  ];

  /** What a given credential may see. Disabled features are not advertised at all. */
  function visibleFor(credential) {
    const scopes = new Set(credential?.scopes || []);
    return tools.filter((t) => {
      if (t.scope === 'admin' && !scopes.has('admin')) return false;
      if (t.scope === 'exec' && !config.execEnabled) return false;
      return scopes.has(t.scope);
    });
  }

  function call(name, args, ctx) {
    const tool = tools.find((t) => t.name === name);
    if (!tool) return { error: `unknown tool: ${name}`, available: visibleFor(ctx.credential).map((t) => t.name) };
    if (!visibleFor(ctx.credential).includes(tool)) {
      if (tool.scope === 'exec' && !config.execEnabled) {
        return { error: 'shell access is disabled on this gateway (GATEWAY_ALLOW_EXEC=0)', yourScopes: ctx.credential.scopes };
      }
      return { error: `not permitted: ${name} requires the '${tool.scope}' scope`, yourScopes: ctx.credential.scopes };
    }
    return tool.run(args || {}, ctx);
  }

  return { tools, visibleFor, call, restart, runShell, runGit };
}

module.exports = { buildTools, validBranch, childEnv, dirSize };
