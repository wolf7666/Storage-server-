'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

function loadConfig(rootDir = path.join(__dirname, '..'), overrides = {}) {
  loadDotEnv(path.join(rootDir, '.env'));
  const env = { ...process.env, ...overrides };
  const dataDir = path.resolve(rootDir, env.DATA_DIR || './data');
  const apiKey = String(env.API_KEY || '').trim() || crypto.randomBytes(24).toString('hex');
  const hmacSecret = String(env.HMAC_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

  const rawPort = env.PORT !== undefined && env.PORT !== '' ? Number(env.PORT) : 25573;
  const port = Number.isFinite(rawPort) ? Math.max(0, Math.min(65535, rawPort)) : 25573;

  return {
    rootDir,
    host: String(env.HOST || '0.0.0.0').trim(),
    port,
    publicBaseUrl: String(env.PUBLIC_BASE_URL || '').trim().replace(/\/+$/, ''),
    apiKey,
    hmacSecret,
    panelPassword: String(env.PANEL_PASSWORD || '').trim(),
    // When PANEL_PASSWORD is unset the panel only unlocks on loopback unless this is 1.
    allowOpenPanel: env.ALLOW_OPEN_PANEL === '1' || env.ALLOW_OPEN_PANEL === 'true',
    dataDir,
    videosDir: path.join(dataDir, 'videos'),
    thumbsDir: path.join(dataDir, 'thumbs'),
    hlsDir: path.join(dataDir, 'hls'),
    tmpDir: path.join(dataDir, 'tmp'),
    tusDir: path.join(dataDir, 'tus'),
    dbFile: path.join(dataDir, 'db.json'),
    maxConcurrentJobs: Math.max(1, Math.min(4, Number(env.MAX_CONCURRENT_JOBS || 1) || 1)),
    maxVideoSizeBytes: Math.max(10, Number(env.MAX_VIDEO_SIZE_MB || 2048) || 2048) * 1024 * 1024,
    enableHls: env.ENABLE_HLS === '1' || env.ENABLE_HLS === 'true',
    signTtlSec: Math.max(60, Number(env.SIGN_TTL_SEC || 14400) || 14400),
    // ---- AI connector (remote file/shell control for Claude / Copilot / Codex) ----
    // Empty token means the connector does not exist at all: a public repo must never
    // ship an open remote-control endpoint by default.
    connectorToken: String(env.CONNECTOR_TOKEN || '').trim(),
    connectorRoot: path.resolve(rootDir, String(env.CONNECTOR_ROOT || '.').trim() || '.'),
    connectorExec: env.CONNECTOR_ALLOW_EXEC === '1' || env.CONNECTOR_ALLOW_EXEC === 'true',
    connectorReadOnly: env.CONNECTOR_READONLY === '1' || env.CONNECTOR_READONLY === 'true',
    connectorRestart: env.CONNECTOR_ALLOW_RESTART !== '0',
    connectorMaxFileBytes: Math.max(1024, Number(env.CONNECTOR_MAX_FILE_MB || 8) || 8) * 1024 * 1024,
    connectorRatePerMin: Math.max(10, Number(env.CONNECTOR_RATE_PER_MIN || 240) || 240),
    connectorDeny: String(env.CONNECTOR_DENY_GLOBS || '')
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean),
    // Periodic `git fetch && reset --hard` so a push deploys without any Action run.
    autoSyncSec: Math.max(0, Number(env.AUTO_SYNC_SEC || 0) || 0),
    // Serve only the JSON API + connector (no web dashboard) — how the VPS is meant to run.
    headless: env.HEADLESS === '1' || env.HEADLESS === 'true',
    // Real plan allowance. Inside a container statfs reports the HOST disk, so this
    // is the only way the panel can show honest free space. 0 = not declared.
    // Clamped: a typo like 1e99 must not turn the disk gauge into nonsense.
    diskQuotaGb: (() => {
      const n = Number(env.DISK_QUOTA_GB);
      return Number.isFinite(n) ? Math.min(1_000_000, Math.max(0, n)) : 0;
    })(),
    tlsCertFile: String(env.TLS_CERT_FILE || '').trim(),
    tlsKeyFile: String(env.TLS_KEY_FILE || '').trim(),
    ffmpegBin: String(env.FFMPEG_BIN || 'ffmpeg').trim(),
    ffprobeBin: String(env.FFPROBE_BIN || 'ffprobe').trim(),
    ytdlpBin: String(env.YTDLP_BIN || 'yt-dlp').trim(),
    discordMaxPartBytes: Math.floor((Number(env.DISCORD_MAX_PART_MB || 9.5) || 9.5) * 1024 * 1024),
    tgBotApiOrigin: String(env.TG_BOT_API_ORIGIN || 'https://api.telegram.org').trim().replace(/\/+$/, ''),
    allowedOrigins: String(env.ALLOWED_ORIGINS || '*').trim(),
  };
}

module.exports = { loadConfig };
