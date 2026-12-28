'use strict';

/**
 * Agent Gateway — HTTP surface.
 *
 *   GET  /                 identity + how to connect (no auth needed to *see* this)
 *   GET  /health           liveness + resources (no auth)
 *   POST /mcp              MCP over Streamable HTTP (JSON-RPC 2.0) — the agent transport
 *   GET  /api/tools        the same tool schemas, for non-MCP clients
 *   POST /api/tools/call   one-shot tool invocation
 *   *    /api/fs/*         plain REST file operations (curl-friendly)
 *   POST /api/exec         one-shot shell
 *   GET  /api/logs         audit trail
 *
 * Auth: `Authorization: Bearer <token>`. No token, or a token without the scope a tool
 * needs, is a hard 401/403 — there is no anonymous mode and no shared admin password.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CredentialStore } = require('./credentials');
const { Workspace } = require('./workspace');
const { buildTools } = require('./tools');

const MAX_BODY = 32 * 1024 * 1024;

function createGateway(config, { version = '2.0.0', onRestart } = {}) {
  const logs = [];
  let logSeq = 0;

  function log(level, message, meta = null) {
    logs.push({ seq: ++logSeq, time: new Date().toISOString(), level, category: 'gateway', message, meta });
    if (logs.length > 5000) logs.splice(0, logs.length - 5000);
    const stamp = new Date().toISOString().slice(11, 19);
    if (level === 'error' || level !== 'info' || process.env.GATEWAY_VERBOSE_LOGS === '1') {
      console.log(`[${stamp}] ${level.toUpperCase()} ${message}`);
    }
  }

  const credentials = new CredentialStore(config, { log: (level, msg) => log(level, msg) });
  const workspace = new Workspace({ root: config.workspaceRoot, denyGlobs: config.denyGlobs, maxFileBytes: config.maxFileBytes });

  function audit(action, detail, ctx, ok = true) {
    const who = ctx?.credential ? `${ctx.credential.label || ctx.credential.id}#${ctx.credential.id}` : 'anonymous';
    log(ok ? 'info' : 'warn', `audit ${action} by ${who} from ${ctx?.ip || '?'}${detail ? `: ${String(detail).slice(0, 400)}` : ''}`, {
      category: 'audit',
      action,
      who,
      ip: ctx?.ip,
      ok,
      detail: String(detail ?? '').slice(0, 400),
    });
    if (logs.length) logs[logs.length - 1].category = 'audit';
  }

  const identity = {
    service: 'agent-gateway',
    version,
    getLogs: ({ limit = 200, level = '', category = '', search = '' } = {}) => {
      const n = Math.min(Math.max(Number(limit) || 200, 1), 1000);
      let items = logs;
      if (level) items = items.filter((l) => l.level === level);
      if (category) items = items.filter((l) => l.category === category);
      if (search) items = items.filter((l) => String(l.message).toLowerCase().includes(String(search).toLowerCase()));
      return { count: Math.min(items.length, n), total: items.length, items: items.slice(-n).reverse() };
    },
  };

  const api = buildTools({
    config,
    workspace,
    credentials,
    audit,
    log,
    identity,
    link: (rel, ttl) => signedUrlFor(rel, ttl),
  });
  if (onRestart) api.restart = onRestart;

  // ------------------------------------------------------------- rate limit
  const windows = new Map();
  function rateOk(key) {
    const win = Math.floor(Date.now() / 60000);
    let bucket = windows.get(key);
    if (!bucket || bucket.win !== win) {
      bucket = { win, count: 0 };
      windows.set(key, bucket);
      if (windows.size > 5000) for (const [k, v] of windows) if (v.win !== win) windows.delete(k);
    }
    bucket.count += 1;
    return { allowed: bucket.count <= config.ratePerMin, retryAfter: Math.max(1, Math.ceil((60000 - (Date.now() % 60000)) / 1000)) };
  }

  function clientIp(req) {
    if (config.trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (fwd) return fwd;
    }
    return String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/i, '');
  }

  function bearer(req) {
    const auth = String(req.headers.authorization || '').trim();
    if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
    return String(req.headers['x-gateway-token'] || '').trim();
  }

  function respond(res, status, payload, extra = {}) {
    const body = JSON.stringify(payload, null, 2);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
      'access-control-allow-origin': config.allowedOrigins,
      'access-control-allow-headers': 'Content-Type, Authorization, X-Gateway-Token',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'x-content-type-options': 'nosniff',
      ...extra,
    });
    res.end(body);
  }

  function readBody(req, maxBytes = MAX_BODY) {
    return new Promise((resolve, reject) => {
      if (req.method === 'GET' || req.method === 'HEAD') return resolve({});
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

  // ------------------------------------------------------------- MCP layer
  const PROTOCOL_VERSION = '2025-06-18';

  async function handleMcp(req, res, ctx) {
    let msg;
    try {
      msg = await readBody(req);
    } catch (err) {
      return respond(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: err.message } });
    }
    const single = !Array.isArray(msg);
    const list = single ? [msg] : msg;
    const replies = [];

    for (const item of list) {
      const id = item?.id ?? null;
      const method = String(item?.method || '');
      const params = item?.params || {};
      if (!method) continue;
      if (method.startsWith('notifications/') || method === 'initialized') continue; // 202, no body
      try {
        if (method === 'initialize') {
          replies.push({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: String(params.protocolVersion || PROTOCOL_VERSION),
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'agent-gateway', title: 'Night Storage Agent Gateway', version },
              instructions:
                `Workspace root: ${workspace.root}. ` +
                `Your scopes: ${ctx.credential.scopes.join(', ')}. ` +
                `Writes ${ctx.credential.scopes.includes('write') ? 'enabled' : 'BLOCKED'}, shell ${config.execEnabled && ctx.credential.scopes.includes('exec') ? 'enabled' : 'BLOCKED'}. ` +
                'Use fs_search/fs_read before fs_edit. deploy_pull runs the tests and rolls back on failure.',
            },
          });
        } else if (method === 'ping') {
          replies.push({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'tools/list') {
          replies.push({
            jsonrpc: '2.0',
            id,
            result: { tools: api.visibleFor(ctx.credential).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
          });
        } else if (method === 'tools/call') {
          const name = String(params.name || '');
          const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
          let payload;
          let isError = false;
          try {
            payload = await api.call(name, args, ctx);
            if (payload && payload.error) isError = true;
          } catch (err) {
            payload = { error: err?.message || String(err) };
            isError = true;
            audit(name, `threw ${payload.error}`, ctx, false);
          }
          replies.push({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: JSON.stringify(payload, null, 2).slice(0, 200000) }], isError },
          });
        } else {
          replies.push({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
        }
      } catch (err) {
        replies.push({ jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'internal error' } });
      }
    }

    if (!replies.length) {
      res.writeHead(202, { 'content-length': '0' });
      return res.end();
    }
    return respond(res, 200, single ? replies[0] : replies);
  }

  // ----------------------------------------------------------- REST layer
  async function handleRest(req, res, url, ctx) {
    const route = url.pathname.replace(/^\/api\/?/, '');
    const method = String(req.method || 'GET').toUpperCase();
    let body = {};
    if (method !== 'GET' && method !== 'HEAD') {
      try {
        body = await readBody(req);
      } catch (err) {
        return respond(res, 400, { error: err.message });
      }
    }
    const call = async (name, args) => {
      try {
        const result = await api.call(name, args, ctx);
        const bad = result && result.error;
        return respond(res, bad ? (/not permitted|unknown tool/.test(String(result.error)) ? 403 : 400) : 200, { tool: name, result });
      } catch (err) {
        return respond(res, 500, { tool: name, error: err?.message || String(err) });
      }
    };

    if (route === 'tools' && method === 'GET') {
      return respond(res, 200, { scopes: ctx.credential.scopes, tools: api.visibleFor(ctx.credential).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    }
    if (route === 'tools/call' && method === 'POST') return call(String(body.name || ''), body.arguments || {});
    if (route === 'exec' && method === 'POST') return call('shell_exec', { command: body.command, timeoutSec: body.timeoutSec });
    if (route === 'logs' && method === 'GET') {
      return respond(res, 200, identity.getLogs({
        limit: Number(url.searchParams.get('limit')) || 200,
        level: url.searchParams.get('level') || '',
        category: url.searchParams.get('category') || '',
        search: url.searchParams.get('search') || '',
      }));
    }
    if (route === 'status') {
      return call('gateway_status', {});
    }
    if (route.startsWith('fs/')) {
      const op = route.slice(3);
      if (op === 'read' && method === 'GET') return call('fs_read', { path: url.searchParams.get('path') || '/', offset: Number(url.searchParams.get('offset')) || 0, limit: Number(url.searchParams.get('limit')) || 400 });
      if (op === 'list' && method === 'GET') return call('fs_list', { path: url.searchParams.get('path') || '/', recursive: url.searchParams.get('recursive') === '1', glob: url.searchParams.get('glob') || '' });
      if (op === 'search' && method === 'GET') return call('fs_search', { path: url.searchParams.get('path') || '/', pattern: url.searchParams.get('pattern') || '', glob: url.searchParams.get('glob') || '' });
      if (op === 'write' && method === 'POST') return call('fs_write', body);
      if (op === 'edit' && method === 'POST') return call('fs_edit', body);
      if (op === 'mkdir' && method === 'POST') return call('fs_mkdir', body);
      if (op === 'remove' && method === 'POST') return call('fs_remove', body);
      if (op === 'move' && method === 'POST') return call('fs_move', body);
    }
    if (route === 'deploy' && method === 'POST') return call('deploy_pull', body);
    if (route === 'restart' && method === 'POST') return call('service_restart', {});
    if (route === 'env' && method === 'POST') return call('env_config', body);
    if (route === 'credentials' && method === 'GET') return call('credentials_list', {});
    if (route === 'credentials' && method === 'POST') return call('credentials_add', body);

    return respond(res, 404, { error: 'unknown endpoint', routes: ['/mcp', '/api/tools', '/api/tools/call', '/api/fs/{read,list,search,write,edit,mkdir,remove,move}', '/api/exec', '/api/deploy', '/api/env', '/api/logs', '/api/status', '/api/restart'] });
  }

  // --------------------------------------------------- signed file downloads
  const MIME = {
    '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.log': 'text/plain; charset=utf-8',
    '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8',
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
    '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.zip': 'application/zip', '.tar': 'application/x-tar',
    '.gz': 'application/gzip', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.mp3': 'audio/mpeg',
  };

  function signLink(relPath, ttlSec = config.linkTtlSec) {
    if (!config.signingSecret) throw new Error('GATEWAY_SIGNING_SECRET is not set, so signed links are unavailable');
    const target = workspace.resolve(relPath);
    if (target.error) throw new Error(target.error);
    const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(Number(ttlSec) || config.linkTtlSec, 86400 * 7));
    const sig = crypto.createHmac('sha256', config.signingSecret).update(`GET\n${target.rel}\n${exp}`).digest('hex');
    return { rel: target.rel, exp, signature: sig };
  }

  function signedUrlFor(relPath, ttlSec) {
    const { exp, signature, rel } = signLink(relPath, ttlSec);
    const base = config.publicUrl || `http://127.0.0.1:${config.port}`;
    return `${base}/file/${rel.split('/').map(encodeURIComponent).join('/')}?exp=${exp}&sig=${signature}`;
  }

  function handleSignedFile(req, res, url, ip) {
    if (!config.signingSecret) return respond(res, 403, { error: 'signed downloads are disabled (no GATEWAY_SIGNING_SECRET)' });
    const rel = decodeURIComponent(url.pathname.slice('/file/'.length)).replace(/^\/+/, '');
    const exp = Number(url.searchParams.get('exp') || 0);
    const given = String(url.searchParams.get('sig') || '');
    if (!rel) return respond(res, 400, { error: 'no file in the link' });
    const expect = crypto.createHmac('sha256', config.signingSecret).update(`GET\n${rel}\n${exp}`).digest('hex');
    const a = Buffer.from(expect, 'hex');
    const b = Buffer.from(/^[0-9a-f]{64}$/.test(given) ? given : '', 'hex');
    const ok = a.length === b.length && b.length > 0 && crypto.timingSafeEqual(a, b);
    if (!ok) {
      audit('file.link_rejected', rel, { ip }, false);
      return respond(res, 403, { error: 'bad signature' });
    }
    if (!exp || exp * 1000 < Date.now()) return respond(res, 410, { error: 'link expired' });
    const target = workspace.resolve(rel);
    if (target.error) return respond(res, 403, { error: target.error });
    let buf;
    try {
      buf = fs.readFileSync(target.abs);
    } catch (err) {
      return respond(res, 404, { error: err.code === 'ENOENT' ? 'no such file' : 'unreadable' });
    }
    if (buf.length > config.maxFileBytes) return respond(res, 413, { error: `file exceeds GATEWAY_MAX_FILE_MB` });
    audit('file.download', `${rel} ${buf.length}b`, { ip });
    res.writeHead(200, {
      'content-type': MIME[path.extname(target.abs).toLowerCase()] || 'application/octet-stream',
      'content-length': String(buf.length),
      'content-disposition': `inline; filename="${path.basename(target.abs).replace(/"/g, '')}"`,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': config.allowedOrigins,
    });
    return res.end(buf);
  }

  // ------------------------------------------------------------- front door
  async function handle(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const ip = clientIp(req);
    const rl = rateOk(`ip:${ip}`);

    if (method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': config.allowedOrigins, 'access-control-allow-headers': 'Content-Type, Authorization, X-Gateway-Token', 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS' });
      return res.end();
    }

    if (url.pathname === '/' && method === 'GET') {
      return respond(res, 200, {
        ok: true,
        service: identity.service,
        version,
        role: 'headless AI agent gateway',
        mcp: 'POST /mcp (JSON-RPC 2.0) with Authorization: Bearer <token>',
        rest: '/api/* mirror of the same tools',
        credentials: credentials.list().length ? `${credentials.list().length} issued` : 'none — set GATEWAY_TOKEN or run: nsnode token add',
        clients: ['claude', 'copilot', 'codex', 'any mcp client'],
      });
    }
    if (url.pathname === '/health' || url.pathname === '/api/health') {
      if (url.pathname === '/api/health' && !rl.allowed) return respond(res, 429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfter) });
      const sys = require('./system');
      const disk = await sys.getDiskReport({ appDir: workspace.root, dataDir: config.rootDir, quotaGb: config.diskQuotaGb });
      const memory = sys.getMemoryReport();
      return respond(res, 200, {
        ok: true,
        service: identity.service,
        version,
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        credentials: credentials.list().length,
        disk,
        memory: { total: memory.total, used: memory.used, source: memory.source, container: memory.container },
      });
    }

    // Signed browser download: no token in the URL, an HMAC instead. Lets an agent
    // hand you a link to a report/log it produced without sharing its credential.
    if (url.pathname.startsWith('/file/') || url.pathname === '/file') {
      if (!rl.allowed) return respond(res, 429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfter) });
      return handleSignedFile(req, res, url, ip);
    }

    if (!rl.allowed) return respond(res, 429, { error: 'rate limit exceeded' }, { 'retry-after': String(rl.retryAfter) });

    const needsAuth = url.pathname === '/mcp' || url.pathname.startsWith('/api/');
    if (!needsAuth) return respond(res, 404, { error: 'not found' });

    const credential = credentials.verify(bearer(req));
    if (!credential) {
      audit('auth.rejected', 'missing or unknown token', { ip }, false);
      if (method !== 'GET' && method !== 'HEAD') req.resume(); // never stall an unanswered body
      return respond(res, 401, { error: 'invalid or missing bearer token', hint: 'Authorization: Bearer <token> — mint one with: nsnode token add' });
    }
    const ctx = { credential, ip };
    if (url.pathname === '/mcp') {
      if (method !== 'POST') {
        return respond(res, 200, { ok: true, transport: 'mcp-streamable-http', usage: 'POST JSON-RPC 2.0 (initialize, tools/list, tools/call)', yourScopes: credential.scopes });
      }
      return handleMcp(req, res, ctx);
    }
    return handleRest(req, res, url, ctx);
  }

  function startAutoSync() {
    if (!config.autoSyncSec) return null;
    const timer = setInterval(async () => {
      try {
        const sysCtx = { credential: { id: 'auto-sync', label: 'auto-sync', scopes: ['deploy'] }, ip: 'internal' };
        const out = await api.call('deploy_pull', { runTests: false, restart: true }, sysCtx);
        if (out?.error) log('warn', `auto-sync: ${out.error} ${out.detail || ''}`.trim());
        else if (out?.changed) log('info', `auto-sync deployed ${out.before} -> ${out.after} (${out.branch})`);
      } catch (err) {
        log('warn', `auto-sync threw: ${err?.message || err}`);
      }
    }, Math.max(15, config.autoSyncSec) * 1000);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  return {
    handle,
    startAutoSync,
    signLink,
    signedUrlFor,
    credentials,
    workspace,
    api,
    config,
    log,
    logs: () => logs.slice(),
    flush: () => credentials.flushIfDirty(),
    stats: () => ({ requests: logSeq, credentials: credentials.list().length }),
    newTokenId: () => crypto.randomBytes(4).toString('hex'),
  };
}

module.exports = { createGateway, PROTOCOL_VERSION: '2025-06-18' };
