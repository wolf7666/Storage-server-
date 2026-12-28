'use strict';

/**
 * Agent Gateway entrypoint.
 *
 * First run with no credentials mints one bootstrap token and prints it ONCE, in a
 * banner that also says exactly how to hand it to Claude / Copilot / Codex. Everything
 * after that reads the hashed store; the plaintext is never written anywhere.
 */

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');

const { loadConfig } = require('./src/config');
const { createGateway } = require('./src/gateway');

let pkgVersion = '2.0.0';
try {
  pkgVersion = require('./package.json').version || pkgVersion;
} catch {
  /* standalone copy */
}

function banner({ config, gateway, boot, publicUrl }) {
  const lines = [];
  const shown = publicUrl || `http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`;
  const url = shown.replace(/\/+$/, '');
  lines.push('');
  lines.push('════════════════════════ AGENT GATEWAY ════════════════════════');
  lines.push(`  Listening      ${url}   (${config.tlsCertFile ? 'https' : 'http'}, pid ${process.pid}, all interfaces)`);
  lines.push(`  Workspace      ${gateway.workspace.root}`);
  lines.push(`  MCP endpoint   ${url}/mcp`);
  lines.push(`  REST mirror    ${url}/api/tools/call`);
  lines.push(`  Shell access   ${config.execEnabled ? 'ENABLED (GATEWAY_ALLOW_EXEC=1)' : 'disabled'}`);
  lines.push(`  Rate limit     ${config.ratePerMin}/min per client`);
  if (boot.created) {
    lines.push('');
    lines.push('  ── FIRST-RUN CREDENTIAL (shown one time, store it now) ──────────');
    lines.push(`     TOKEN   ${boot.token}`);
    lines.push(`     SCOPES  ${boot.credential.scopes.join(', ')}`);
    lines.push('');
    lines.push('   Connect Claude / Claude Code:');
    lines.push(`     claude mcp add --transport http vps ${url}/mcp \\`);
    lines.push(`       --header "Authorization: Bearer ${'<TOKEN>'}"`);
    lines.push('   (paste the TOKEN above in place of <TOKEN>)');
    lines.push('');
    lines.push('   Copilot / Codex / other clients: see docs/GATEWAY.md');
    lines.push(`   Rotate:  nsnode token add --label me   |   revoke: nsnode token revoke <id>`);
    lines.push(`   Stored:  ${config.credentialsFile} (hashes only, 0600)`);
  } else {
    lines.push('');
    lines.push(`  Credentials    ${gateway.credentials.list().length} issued${boot.skipped ? ` (${boot.skipped})` : ''} — tokens are printed only when created`);
    lines.push('  Mint another:  nsnode token add --label <who>');
  }
  lines.push('═══════════════════════════════════════════════════════════════');
  return lines.join('\n');
}

function startServer(overrides = {}) {
  const config = loadConfig(__dirname, overrides);
  const gateway = createGateway(config, { version: pkgVersion });

  const handler = (req, res) => {
    Promise.resolve(gateway.handle(req, res)).catch((err) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      if (!res.writableEnded) res.end(JSON.stringify({ error: err?.message || 'internal error' }));
    });
  };

  let server;
  let scheme = 'http';
  const hasTls = config.tlsCertFile && config.tlsKeyFile && fs.existsSync(config.tlsCertFile) && fs.existsSync(config.tlsKeyFile);
  if (hasTls) {
    server = https.createServer({ cert: fs.readFileSync(config.tlsCertFile), key: fs.readFileSync(config.tlsKeyFile) }, handler);
    scheme = 'https';
  } else {
    server = http.createServer(handler);
  }
  server.requestTimeout = 0; // long npm test / build runs over one tool call
  server.headersTimeout = 60000;
  server.keepAliveTimeout = 30000;

  const stopAutoSync = gateway.startAutoSync();
  const flushTimer = setInterval(() => gateway.flush(), 60000);
  flushTimer.unref?.();

  const boot = gateway.credentials.bootstrap();
  const publicUrl = String(process.env.PUBLIC_URL || '').trim() || `${scheme}://${config.host}:${config.port}`;

  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : config.port;
    gateway.log('info', `agent gateway ready on ${scheme}://0.0.0.0:${port} (workspace ${gateway.workspace.root})`);
    if (process.env.GATEWAY_QUIET !== '1') {
      console.log(banner({ config, gateway, boot, publicUrl: port !== config.port ? publicUrl.replace(/:\d+$/, `:${port}`) : publicUrl }));
    }
  });

  const teardown = (signal) => {
    gateway.log('info', `received ${signal}, shutting down`);
    gateway.flush();
    if (stopAutoSync) stopAutoSync();
    clearInterval(flushTimer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 4000).unref();
  };
  process.once('SIGTERM', () => teardown('SIGTERM'));
  process.once('SIGINT', () => teardown('SIGINT'));

  return { server, config, gateway, boot, publicUrl };
}

if (require.main === module) {
  startServer();
}

module.exports = { startServer, banner };
