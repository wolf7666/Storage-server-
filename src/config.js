'use strict';

/**
 * Configuration for the Agent Gateway.
 *
 * Everything is env-driven and every security-relevant switch fails closed:
 * no credentials on disk means no agent can connect until the first-run
 * bootstrap mints one, and a token only gets the scopes it was issued with.
 */

const fs = require('node:fs');
const path = require('node:path');

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    // Real environment always wins over the file, so CI/tests can override.
    if (!(key in process.env)) process.env[key] = val;
  }
}

function toInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

const ALL_SCOPES = ['read', 'write', 'exec', 'deploy', 'admin'];
const DEFAULT_SCOPES = ['read', 'write', 'exec', 'deploy'];

function parseScopes(raw, fallback = DEFAULT_SCOPES) {
  const list = String(raw ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s) => ALL_SCOPES.includes(s));
  return list.length ? list : [...fallback];
}

function loadConfig(rootDir = path.join(__dirname, '..'), overrides = {}) {
  loadDotEnv(path.join(rootDir, '.env'));
  const env = { ...process.env, ...overrides };

  const workspaceRoot = path.resolve(rootDir, String(env.GATEWAY_ROOT || '.').trim() || '.');
  const port = toInt(env.PORT, 8790, { min: 0, max: 65535 });

  return {
    rootDir,
    host: String(env.HOST || '0.0.0.0').trim(),
    port,

    /** The directory agents see as "/". Everything else is unreachable. */
    workspaceRoot,
    /** Extra names/paths agents must never touch, on top of the built-in list. */
    denyGlobs: String(env.GATEWAY_DENY_GLOBS || '')
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean),

    /** Where the bearer tokens live. 0600, outside git, never served over HTTP. */
    credentialsFile: path.resolve(rootDir, String(env.GATEWAY_CREDENTIALS_FILE || './gateway-credentials.json')),
    /** The .env the gateway itself boots from; env_config edits exactly this file. */
    envFile: path.resolve(rootDir, String(env.GATEWAY_ENV_FILE || './.env')),
    /** Scopes for the token created on first run (empty token file bootstrap). */
    bootstrapScopes: parseScopes(env.GATEWAY_BOOTSTRAP_SCOPES),
    /** Set to 1 to stop the gateway from creating a token when none exist. */
    bootstrapDisabled: TRUTHY.has(String(env.GATEWAY_NO_BOOTSTRAP || '').toLowerCase()),
    /** Allow a token issued without the `admin` scope to mint new tokens. */
    selfServiceTokens: TRUTHY.has(String(env.GATEWAY_SELF_SERVICE_TOKENS || '').toLowerCase()),

    /** Requests per minute, per credential (or per IP when unauthenticated). */
    ratePerMin: toInt(env.GATEWAY_RATE_PER_MIN, 300, { min: 10, max: 100000 }),
    /** Largest single file an agent may read or write. */
    maxFileBytes: toInt(env.GATEWAY_MAX_FILE_MB, 16, { min: 1, max: 2048 }) * 1024 * 1024,
    /** Largest shell command output returned to the agent. */
    maxOutputBytes: toInt(env.GATEWAY_MAX_OUTPUT_KB, 256, { min: 1, max: 8192 }) * 1024,
    /** Default and hard ceiling for a shell command's runtime. */
    execTimeoutMs: toInt(env.GATEWAY_EXEC_TIMEOUT_SEC, 120, { min: 1, max: 1800 }) * 1000,
    execMaxMs: toInt(env.GATEWAY_EXEC_MAX_TIMEOUT_SEC, 600, { min: 5, max: 3600 }) * 1000,

    /**
     * Shell access. The whole point of this gateway is an agent that can write
     * files, so this defaults ON — but it can be killed globally without touching
     * per-token scopes.
     */
    execEnabled: env.GATEWAY_ALLOW_EXEC !== '0' && env.GATEWAY_ALLOW_EXEC !== 'false',

    /** Restart self (the supervisor relaunches) when a deploy changes HEAD. */
    restartEnabled: env.GATEWAY_ALLOW_RESTART !== '0',
    restartCommand: String(env.GATEWAY_RESTART_CMD || '').trim(),

    /** Poll origin and fast-forward so a push deploys with no CI at all. 0 = off. */
    autoSyncSec: toInt(env.AUTO_SYNC_SEC, 0, { min: 0, max: 86400 }),
    /** Branch to track for auto-sync/deploy. Blank = whatever is checked out. */
    deployBranch: String(env.DEPLOY_BRANCH || '').trim(),

    /** Plan disk size; inside a container statfs reports the HOST disk instead. */
    diskQuotaGb: (() => {
      const n = Number(env.DISK_QUOTA_GB);
      return Number.isFinite(n) ? Math.min(1_000_000, Math.max(0, n)) : 0;
    })(),

    tlsCertFile: String(env.TLS_CERT_FILE || '').trim(),
    tlsKeyFile: String(env.TLS_KEY_FILE || '').trim(),

    allowedOrigins: String(env.ALLOWED_ORIGINS || '*').trim(),
    /** Trust x-forwarded-* (required behind Cloudflare). */
    trustProxy: env.TRUST_PROXY !== '0',

    /** HMAC used to sign short-lived download links for workspace files. */
    publicUrl: String(env.PUBLIC_URL || '').trim().replace(/\/+$/, ''),
    signingSecret: String(env.GATEWAY_SIGNING_SECRET || '').trim(),
    linkTtlSec: toInt(env.GATEWAY_LINK_TTL_SEC, 3600, { min: 60, max: 86400 }),

    scopes: ALL_SCOPES,
    logLevel: String(env.LOG_LEVEL || 'info').trim(),
  };
}

module.exports = { loadConfig, ALL_SCOPES, DEFAULT_SCOPES, parseScopes, TRUTHY };
