'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { NodeStore, generateVideoId, VALID_ID } = require('./store');
const {
  safeEqual,
  isAuthorizedAdmin,
  isAuthorizedPanelOrApi,
  isAuthorizedPanelCookie,
  createPanelSessionToken,
  verifyResourceToken,
  buildSignedUrls,
  verifyTusSignature,
} = require('./auth');
const {
  QUALITY_PROFILES,
  detectBin,
  encodeVideoQualities,
  processVideoFile,
  getDiskStats,
} = require('./processor');
const { ingestVideoSource } = require('./extractor');
const { startTransferPullJob } = require('./transfer');
const { uploadToTelegramBotApi, uploadToDiscord } = require('./offload');
const { sendSignedWebhook } = require('./webhooks');
const { getDiskReport, getMemoryReport, invalidateUsageCache } = require('./system');
const { createConnector } = require('./connector');

const APP_ROOT = path.resolve(__dirname, '..');
const APP_VERSION = (() => {
  try { return require('../package.json').version || '0.0.0'; } catch { return '0.0.0'; }
})();

function parseRangeHeader(rawRange, size) {
  if (!rawRange) return { ok: true, start: 0, end: size - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rawRange).trim());
  if (!m || (m[1] === '' && m[2] === '')) return { ok: false };
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]));
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= size) {
    return { ok: false };
  }
  return { ok: true, start, end, partial: true };
}

function readJson(req, limitBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) {
        reject(new Error('JSON body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks, total).toString('utf8').trim();
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function requestBaseUrl(req, config) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${config.port}`).split(',')[0].trim();
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim();
  return `${proto}://${host}`;
}

function decodeTusMetadata(raw = '') {
  const out = {};
  for (const part of String(raw || '').split(',')) {
    const [k, b64] = part.trim().split(/\s+/);
    if (!k) continue;
    out[k] = b64 ? Buffer.from(b64, 'base64').toString('utf8') : '';
  }
  return out;
}

function esc(v) {
  return String(v == null ? '' : v)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderPlayerHtml({ video, streamUrl, hlsUrl, thumbUrl, qualityUrls = {} }) {
  const qualityEntries = Object.entries(qualityUrls || {});
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="robots" content="noindex, nofollow">
  <title>${esc(video.title || 'Video Player')}</title>
  <style>
    html,body{margin:0;height:100%;background:#000;color:#fff;font-family:system-ui,sans-serif;display:grid;place-items:center;overflow:hidden}
    .wrap{position:relative;width:100%;height:100%;display:grid;place-items:center}
    video{width:100%;height:100%;max-height:100vh;object-fit:contain;background:#000}
    .qwrap{position:absolute;top:12px;right:12px;z-index:5;background:rgba(10,14,22,.82);border:1px solid rgba(255,255,255,.2);border-radius:8px;padding:4px 8px;display:flex;align-items:center;gap:6px;font-size:12px}
    .qwrap select{background:transparent;color:#fff;border:0;outline:0;font:inherit;cursor:pointer}
    .qwrap option{background:#111824;color:#fff}
  </style>
  ${hlsUrl ? '<script src="https://cdn.jsdelivr.net/npm/hls.js@latest"></script>' : ''}
</head>
<body>
  <div class="wrap">
    <video id="p" controls playsinline webkit-playsinline controlsList="nodownload" oncontextmenu="return false;" ${thumbUrl ? `poster="${esc(thumbUrl)}"` : ''}></video>
    ${(hlsUrl || qualityEntries.length) ? `
      <div class="qwrap">
        <span>Quality</span>
        <select id="qSel" aria-label="Video Quality">
          ${hlsUrl ? '<option value="auto">Auto</option>' : '<option value="orig">Original</option>'}
          ${qualityEntries.map(([q]) => `<option value="${esc(q)}">${esc(q)}</option>`).join('')}
        </select>
      </div>` : ''}
  </div>
  <script>
    (function(){
      var v = document.getElementById('p');
      var sel = document.getElementById('qSel');
      var mp4 = ${JSON.stringify(streamUrl)};
      var hls = ${JSON.stringify(hlsUrl || '')};
      var qUrls = ${JSON.stringify(qualityUrls || {})};
      var inst = null;
      if (hls && window.Hls && Hls.isSupported()) {
        inst = new Hls();
        inst.loadSource(hls);
        inst.attachMedia(v);
      } else {
        v.src = hls && v.canPlayType('application/vnd.apple.mpegurl') ? hls : mp4;
      }
      if (sel) {
        sel.onchange = function() {
          var val = sel.value;
          if (inst && val === 'auto') { inst.currentLevel = -1; return; }
          if (inst && inst.levels && inst.levels.length) {
            var targetH = parseInt(val, 10);
            var idx = inst.levels.findIndex(function(l){ return l.height === targetH; });
            if (idx >= 0) { inst.currentLevel = idx; return; }
          }
          var nextUrl = val === 'orig' || val === 'auto' ? mp4 : (qUrls[val] || mp4);
          var t = v.currentTime || 0;
          var wasPaused = v.paused;
          v.src = nextUrl;
          v.addEventListener('loadedmetadata', function onMeta(){
            v.removeEventListener('loadedmetadata', onMeta);
            try { v.currentTime = t; } catch(e) {}
            if (!wasPaused) v.play().catch(function(){});
          });
        };
      }
    })();
  </script>
</body>
</html>`;
}

/** Client IP of a request, normalised for IPv4-mapped IPv6 sockets. */
function clientIp(req) {
  return String(req.socket?.remoteAddress || '').replace(/^::ffff:/i, '');
}

function isLoopback(req) {
  const ip = clientIp(req);
  return ip === '::1' || ip === 'localhost' || ip.startsWith('127.');
}

/**
 * Should a node with no PANEL_PASSWORD hand out panel access to this request?
 *
 * Default is fail-closed: the panel is only auto-unlocked for loopback clients.
 * Without this, a blank PANEL_PASSWORD (which is what .env.example ships) made
 * the entire admin panel — uploads, encodes, key generation, deletion —
 * readable and writable by anyone who could open the port on a public VPS.
 * Opt back in explicitly with ALLOW_OPEN_PANEL=1.
 */
function panelGuardOpen(req, config) {
  if (config.panelPassword) return false;
  return Boolean(config.allowOpenPanel) || isLoopback(req);
}

function createApp(config) {
  const store = new NodeStore(config);
  const ingestQueue = [];
  let activeIngestCount = 0;

  // Brute-force throttle for the panel password (in-memory, per client IP).
  const LOGIN_WINDOW_MS = 10 * 60 * 1000;
  const LOGIN_MAX_FAILS = 10;
  const loginFails = new Map();

  function loginThrottle(ip) {
    const now = Date.now();
    const rec = loginFails.get(ip);
    if (!rec || rec.resetAt <= now) return { blocked: false, fails: 0, retryAfter: 0 };
    return { blocked: rec.fails >= LOGIN_MAX_FAILS, fails: rec.fails, retryAfter: Math.ceil((rec.resetAt - now) / 1000) };
  }

  function recordLoginFail(ip) {
    const now = Date.now();
    const rec = loginFails.get(ip);
    if (!rec || rec.resetAt <= now) loginFails.set(ip, { fails: 1, resetAt: now + LOGIN_WINDOW_MS });
    else rec.fails += 1;
    // bound the table so a spray of source IPs cannot grow it without limit
    if (loginFails.size > 4096) {
      for (const [k, v] of loginFails) if (v.resetAt <= now) loginFails.delete(k);
      if (loginFails.size > 4096) loginFails.delete(loginFails.keys().next().value);
    }
  }

  store.addLog('info', 'server', `Storage node initialized (${store.videos.size} video(s) loaded)`, {
    dataDir: config.dataDir,
    port: config.port,
  });

  // AI connector: MCP (tools/list, tools/call) plus a REST mirror, both guarded by
  // CONNECTOR_TOKEN. Mounted before the API-key gate because it authenticates itself.
  const connector = createConnector({
    config,
    store,
    appRoot: APP_ROOT,
    version: APP_VERSION,
  });
  const stopAutoSync = connector.startAutoSync();

  const dashboardPath = path.join(config.rootDir, 'public', 'index.html');
  const getDashboardHtml = () => (fs.existsSync(dashboardPath) ? fs.readFileSync(dashboardPath, 'utf8') : '<h1>Night Storage Node</h1>');

  function corsHeaders(res, extra = {}) {
    return {
      'access-control-allow-origin': config.allowedOrigins || '*',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS',
      'access-control-allow-headers': 'Content-Type, Authorization, X-Api-Key, X-Panel-Token, AccessKey, AuthorizationSignature, AuthorizationExpire, Tus-Resumable, Upload-Length, Upload-Offset, Upload-Metadata, VideoId, Range',
      'access-control-expose-headers': 'Location, Upload-Offset, Upload-Length, Tus-Resumable, Tus-Version, Tus-Extension, Content-Range, Accept-Ranges',
      ...extra,
    };
  }

  function json(res, status, data, extraHeaders = {}) {
    res.writeHead(status, corsHeaders(res, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...extraHeaders,
    }));
    res.end(JSON.stringify(data));
  }

  async function pumpIngestQueue() {
    while (activeIngestCount < config.maxConcurrentJobs && ingestQueue.length > 0) {
      const task = ingestQueue.shift();
      activeIngestCount++;
      (async () => {
        const { jobId, videoId, body, type = 'ingest' } = task;
        if (type === 'encode') {
          try {
            store.setJob(jobId, { status: 'processing', stage: 'encoding', percent: 0 });
            store.addLog('info', 'encode', `Started multi-quality encoding for ${videoId}`, { qualities: body.qualities });
            const encoded = await encodeVideoQualities({
              videoId,
              store,
              config,
              qualities: body.qualities,
              generateHls: body.hls !== false,
              onProgress: (p) => store.setJob(jobId, p),
            });
            store.setJob(jobId, { status: 'completed', stage: 'encoded', percent: 100, video: encoded });
            store.addLog('info', 'encode', `Encoding completed for ${videoId}: ${(encoded.qualities || []).map((q) => q.label).join(', ')}`);
          } catch (err) {
            store.upsertVideo(videoId, { encodingStatus: 'failed', error: err.message });
            store.setJob(jobId, { status: 'failed', error: err.message });
            store.addLog('error', 'encode', `Encoding failed for ${videoId}: ${err.message}`);
          } finally {
            activeIngestCount--;
            pumpIngestQueue();
          }
          return;
        }

        const rawTmp = path.join(config.tmpDir, `ingest-${videoId}-${Date.now()}.mp4`);
        try {
          store.setJob(jobId, { status: 'downloading', stage: 'extracting' });
          store.upsertVideo(videoId, { status: 'downloading', sourceUrl: body.url || body.pageUrl || '' });
          store.addLog('info', 'ingest', `Started extracting ${videoId}`, { url: body.url || body.pageUrl || '' });

          const dl = await ingestVideoSource({
            url: body.url,
            pageUrl: body.pageUrl || '',
            headers: body.headers || {},
            outFile: rawTmp,
            config,
            onProgress: (p) => store.setJob(jobId, p),
          });

          let customThumb = '';
          if (body.coverUrl && /^https?:\/\//i.test(body.coverUrl)) {
            try {
              const tRes = await fetch(body.coverUrl);
              if (tRes.ok) {
                const buf = Buffer.from(await tRes.arrayBuffer());
                if (buf.length > 100) {
                  customThumb = path.join(config.tmpDir, `cover-${videoId}.jpg`);
                  fs.writeFileSync(customThumb, buf);
                }
              }
            } catch {}
          }

          store.setJob(jobId, { status: 'processing', stage: 'ffmpeg', downloadMethod: dl.method });
          store.upsertVideo(videoId, { status: 'processing' });

          const saved = await processVideoFile({
            rawFilePath: rawTmp,
            videoId,
            store,
            config,
            generateHls: Boolean(body.hls),
            qualities: Array.isArray(body.qualities) ? body.qualities : [],
            customThumbPath: customThumb,
            onProgress: (p) => store.setJob(jobId, p),
          });

          // Optional automated offload (Telegram DB / Discord) directly from VPS
          const offloadResult = {};
          if (body.tgBackup?.botToken && body.tgBackup?.chatId) {
            const tg = await uploadToTelegramBotApi({
              filePath: store.videoFilePath(videoId),
              thumbPath: saved.hasPoster ? store.thumbFilePath(videoId) : '',
              botToken: body.tgBackup.botToken,
              chatId: body.tgBackup.chatId,
              caption: saved.title,
              tgBotApiOrigin: config.tgBotApiOrigin,
            });
            offloadResult.telegram = tg;
            store.upsertVideo(videoId, { archiveId: String(tg.messageId || '') });
          }
          if (body.discordPost && (body.discordPost.webhookUrl || (body.discordPost.botToken && body.discordPost.channelId))) {
            const dc = await uploadToDiscord({
              filePath: store.videoFilePath(videoId),
              webhookUrl: body.discordPost.webhookUrl || '',
              botToken: body.discordPost.botToken || '',
              channelId: body.discordPost.channelId || '',
              content: body.discordPost.content || saved.title,
              maxPartBytes: config.discordMaxPartBytes,
              tmpDir: config.tmpDir,
              ffmpegBin: config.ffmpegBin,
            });
            offloadResult.discord = dc;
            store.upsertVideo(videoId, { discordMessageIds: dc.messageIds });
          }

          const finalVideo = store.getVideo(videoId);
          store.setJob(jobId, { status: 'completed', stage: 'ready', video: finalVideo, offload: offloadResult });
          store.addLog('info', 'ingest', `Ingest completed: ${finalVideo?.title || videoId} (${finalVideo?.size || 0} bytes via ${dl.method})`, {
            videoId,
            method: dl.method,
          });

          if (body.webhookUrl) {
            await sendSignedWebhook(body.webhookUrl, {
              event: 'video.ready',
              jobId,
              video: finalVideo,
              offload: offloadResult,
            }, body.webhookSecret || config.hmacSecret).catch(() => {});
          }
        } catch (err) {
          try { if (fs.existsSync(rawTmp)) fs.unlinkSync(rawTmp); } catch {}
          store.upsertVideo(videoId, { status: 'failed', error: err.message });
          store.setJob(jobId, { status: 'failed', error: err.message });
          store.addLog('error', 'ingest', `Ingest failed for ${videoId}: ${err.message}`);
          if (body.webhookUrl) {
            await sendSignedWebhook(body.webhookUrl, {
              event: 'video.failed',
              jobId,
              videoId,
              error: err.message,
            }, body.webhookSecret || config.hmacSecret).catch(() => {});
          }
        } finally {
          activeIngestCount--;
          pumpIngestQueue();
        }
      })();
    }
  }

  async function handleRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (method === 'OPTIONS') {
      res.writeHead(204, corsHeaders(res, { 'tus-resumable': '1.0.0', 'tus-version': '1.0.0', 'tus-extension': 'creation,creation-with-upload' }));
      res.end();
      return;
    }

    function sessionCookieHeader(req, token, clear = false) {
      const isHttps = String(req.headers['x-forwarded-proto'] || '').includes('https') || Boolean(req.socket?.encrypted);
      const attrs = ['Path=/', 'HttpOnly', isHttps ? 'SameSite=None; Secure' : 'SameSite=Lax'];
      if (clear) attrs.push('Max-Age=0');
      else attrs.push(`Max-Age=${86400 * 7}`);
      return `ns_panel_session=${encodeURIComponent(token)}; ${attrs.join('; ')}`;
    }

    // ---- AI connector endpoints (own token auth) ----
    if (pathname === '/mcp' && method === 'POST') return await connector.handleMcp(req, res);
    if (pathname === '/mcp' && method === 'GET') {
      if (!connector.enabled()) return json(res, 404, { error: 'not found' });
      return json(res, 200, {
        ok: true,
        transport: 'mcp-streamable-http',
        endpoint: '/mcp',
        usage: 'POST JSON-RPC 2.0 messages (initialize, tools/list, tools/call) with Authorization: Bearer <CONNECTOR_TOKEN>',
        configured: connector.enabled(),
      });
    }
    if (pathname === '/connector' || pathname.startsWith('/connector/')) {
      return await connector.handleConnectorRest(req, res, url, pathname);
    }

    // Public UI dashboard shell
    if (pathname === '/' && (method === 'GET' || method === 'HEAD')) {
      if (config.headless) {
        return json(res, 200, {
          ok: true,
          service: 'night-storage-node',
          mode: 'headless',
          version: APP_VERSION,
          connector: connector.enabled() ? 'enabled (/mcp, /connector/status)' : 'disabled (set CONNECTOR_TOKEN)',
          endpoints: ['/mcp', '/connector/status', '/connector/files', '/api/health', '/api/videos', '/tus', '/stream/:id'],
        });
      }
      const headers = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
      if (panelGuardOpen(req, config) || isAuthorizedAdmin(req, url, config, store)) {
        headers['set-cookie'] = sessionCookieHeader(req, createPanelSessionToken(config.hmacSecret));
      }
      res.writeHead(200, headers);
      res.end(method === 'HEAD' ? undefined : getDashboardHtml());
      return;
    }

    // Panel session & password login endpoints
    if (pathname === '/api/panel/session' && method === 'GET') {
      let authed = isAuthorizedPanelOrApi(req, url, config, store);
      const extra = {};
      let panelToken = '';
      if (!authed && panelGuardOpen(req, config)) {
        authed = true;
        panelToken = createPanelSessionToken(config.hmacSecret);
        extra['set-cookie'] = sessionCookieHeader(req, panelToken);
      } else if (authed) {
        panelToken = createPanelSessionToken(config.hmacSecret);
      }
      return json(res, 200, {
        ok: true,
        authenticated: authed,
        needsLogin: !authed && !panelGuardOpen(req, config),
        passwordProtected: Boolean(config.panelPassword),
        ...(panelToken ? { panelToken } : {}),
      }, extra);
    }

    if (pathname === '/api/panel/login' && method === 'POST') {
      const body = await readJson(req);
      const pass = String(body.password || '').trim();
      const ip = clientIp(req) || 'unknown';
      const throttle = loginThrottle(ip);
      if (throttle.blocked) {
        store.addLog('warn', 'auth', `Panel login rate-limited for ${ip} (${throttle.fails} failed attempts)`, { ip });
        return json(res, 429, { error: `Too many failed attempts. Try again in ${throttle.retryAfter}s.` }, { 'retry-after': String(throttle.retryAfter) });
      }
      // No password configured: only loopback (or an explicit ALLOW_OPEN_PANEL=1) may in.
      if (!config.panelPassword) {
        if (!panelGuardOpen(req, config)) {
          store.addLog('warn', 'auth', `Refused panel access from ${ip}: PANEL_PASSWORD is not set`, { ip });
          return json(res, 403, { error: 'Panel disabled: set PANEL_PASSWORD in .env and restart to allow remote access.' });
        }
      } else if (!(safeEqual(pass, config.panelPassword) || store.hasValidApiKey(pass))) {
        recordLoginFail(ip);
        store.addLog('warn', 'auth', `Failed Web Panel login attempt from ${ip}`, { ip });
        const left = Math.max(0, LOGIN_MAX_FAILS - (throttle.fails + 1));
        return json(res, 401, { error: left > 0 ? `Invalid password (${left} attempt(s) left)` : 'Invalid password' });
      }
      loginFails.delete(ip);
      const panelToken = createPanelSessionToken(config.hmacSecret);
      store.addLog('info', 'auth', 'Web Panel session authenticated');
      return json(res, 200, { ok: true, authenticated: true, panelToken }, {
        'set-cookie': sessionCookieHeader(req, panelToken),
      });
    }

    if (pathname === '/api/panel/logout' && method === 'POST') {
      return json(res, 200, { ok: true }, {
        'set-cookie': sessionCookieHeader(req, '', true),
      });
    }

    // Public health probe (limited details unless authorized)
    if (pathname === '/api/health' && method === 'GET') {
      const authed = isAuthorizedPanelOrApi(req, url, config, store);
      if (!authed) {
        return json(res, 200, { ok: true, service: 'night-storage-node', uptimeSec: Math.round(process.uptime()) });
      }
      const [ffmpegVer, ytdlpVer] = await Promise.all([
        detectBin(config.ffmpegBin, '-version'),
        detectBin(config.ytdlpBin, '--version'),
      ]);
      let playwrightAvailable = false;
      try { require.resolve('playwright'); playwrightAvailable = true; } catch {}
      const memory = getMemoryReport();
      return json(res, 200, {
        ok: true,
        service: 'night-storage-node',
        uptimeSec: Math.round(process.uptime()),
        node: process.version,
        binaries: { ffmpeg: ffmpegVer, ytdlp: ytdlpVer, playwright: playwrightAvailable },
        disk: await getDiskReport({
          appDir: APP_ROOT,
          dataDir: config.dataDir,
          quotaGb: config.diskQuotaGb,
        }),
        memory: {
          total: memory.total,
          free: memory.free,
          rss: memory.rss,
          source: memory.source,
          hostTotal: memory.hostTotal,
        },
        queue: { active: activeIngestCount, pending: ingestQueue.length },
      });
    }

    // Signed Stream Endpoint (/stream/:id?token=...&expires=...)
    const streamMatch = /^\/(stream|pull)\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
    if (streamMatch && (method === 'GET' || method === 'HEAD')) {
      const scope = streamMatch[1];
      const id = streamMatch[2];
      const token = url.searchParams.get('token') || '';
      const expires = url.searchParams.get('expires') || '';
      const authed = isAuthorizedPanelOrApi(req, url, config, store) || verifyResourceToken(config.hmacSecret, scope, id, token, expires);
      if (!authed) {
        store.addLog('warn', 'auth', `Blocked unsigned ${scope} request for ${id}`);
        res.writeHead(403, corsHeaders(res, { 'content-type': 'text/plain; charset=utf-8' }));
        res.end('Forbidden');
        return;
      }
      const reqQuality = String(url.searchParams.get('quality') || '').trim().toLowerCase();
      let fp = store.videoFilePath(id);
      if (scope === 'stream' && reqQuality && QUALITY_PROFILES[reqQuality]) {
        const qPath = store.videoQualityFilePath(id, reqQuality);
        if (fs.existsSync(qPath)) fp = qPath;
      }
      if (!fs.existsSync(fp)) {
        res.writeHead(404, corsHeaders(res));
        res.end('Not found');
        return;
      }
      const stat = fs.statSync(fp);
      const rng = parseRangeHeader(req.headers.range, stat.size);
      if (!rng.ok) {
        res.writeHead(416, corsHeaders(res, { 'content-range': `bytes */${stat.size}` }));
        res.end();
        return;
      }
      const videoRow = store.getVideo(id);
      const chunkBytes = rng.end - rng.start + 1;
      if (method === 'GET' && scope === 'stream') {
        const countAsView = !rng.partial || rng.start === 0;
        store.recordPlayback(id, { countView: countAsView, bytes: chunkBytes });
        if (countAsView) {
          store.addLog('info', 'stream', `Stream started: ${videoRow?.title || id} (${chunkBytes} B)`);
        }
      } else if (method === 'GET' && scope === 'pull') {
        store.recordPlayback(id, { countView: false, bytes: chunkBytes });
        store.addLog('info', 'transfer', `Served P2P pull for ${id} (${chunkBytes} B)`);
      }
      const headers = corsHeaders(res, {
        'content-type': scope === 'pull' ? 'application/octet-stream' : 'video/mp4',
        'accept-ranges': 'bytes',
        'cache-control': 'private, max-age=300',
        'content-length': String(chunkBytes),
        ...(videoRow?.sha256 ? { 'x-content-sha256': videoRow.sha256 } : {}),
        ...(rng.partial ? { 'content-range': `bytes ${rng.start}-${rng.end}/${stat.size}` } : {}),
      });
      res.writeHead(rng.partial ? 206 : 200, headers);
      if (method === 'HEAD') { res.end(); return; }
      fs.createReadStream(fp, { start: rng.start, end: rng.end }).pipe(res);
      return;
    }

    // Signed HLS Endpoint (/hls/:id/playlist.m3u8 or /hls/:id/:quality/index.m3u8 or /hls/:id/:quality/seg_0001.ts)
    const hlsMatch = /^\/hls\/([A-Za-z0-9_-]{8,64})\/((?:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+)$/.exec(pathname);
    if (hlsMatch && (method === 'GET' || method === 'HEAD')) {
      const [, id, relFile] = hlsMatch;
      const token = url.searchParams.get('token') || '';
      const expires = url.searchParams.get('expires') || '';
      if (!isAuthorizedPanelOrApi(req, url, config, store) && !verifyResourceToken(config.hmacSecret, 'stream', id, token, expires)) {
        res.writeHead(403, corsHeaders(res));
        res.end('Forbidden');
        return;
      }
      const hlsRoot = store.hlsDirPath(id);
      const fp = path.resolve(hlsRoot, relFile);
      if (!fp.startsWith(path.resolve(hlsRoot) + path.sep) || !fs.existsSync(fp)) {
        res.writeHead(404, corsHeaders(res));
        res.end('Not found');
        return;
      }
      if (relFile.endsWith('.m3u8')) {
        const raw = fs.readFileSync(fp, 'utf8');
        let rewritten = raw;
        if (token && expires) {
          const qs = `?token=${encodeURIComponent(token)}&expires=${encodeURIComponent(expires)}`;
          rewritten = raw
            .replace(/^((?:[A-Za-z0-9_-]+\/)?index\.m3u8)$/gm, `$1${qs}`)
            .replace(/^(seg_\d+\.ts)$/gm, `$1${qs}`);
        }
        res.writeHead(200, corsHeaders(res, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' }));
        res.end(method === 'HEAD' ? undefined : rewritten);
        return;
      }
      const stat = fs.statSync(fp);
      res.writeHead(200, corsHeaders(res, { 'content-type': 'video/mp2t', 'content-length': String(stat.size) }));
      if (method === 'HEAD') { res.end(); return; }
      fs.createReadStream(fp).pipe(res);
      return;
    }

    // Thumbnail Endpoint (/thumb/:id)
    const thumbMatch = /^\/thumb\/([A-Za-z0-9_-]{8,64})(?:\.jpg)?$/.exec(pathname);
    if (thumbMatch && (method === 'GET' || method === 'HEAD')) {
      const id = thumbMatch[1];
      const token = url.searchParams.get('token') || '';
      const expires = url.searchParams.get('expires') || '';
      if (!isAuthorizedPanelOrApi(req, url, config, store) && !verifyResourceToken(config.hmacSecret, 'thumb', id, token, expires)) {
        res.writeHead(403, corsHeaders(res));
        res.end('Forbidden');
        return;
      }
      const fp = store.thumbFilePath(id);
      if (!fs.existsSync(fp)) {
        res.writeHead(404, corsHeaders(res));
        res.end('Not found');
        return;
      }
      const stat = fs.statSync(fp);
      res.writeHead(200, corsHeaders(res, { 'content-type': 'image/jpeg', 'content-length': String(stat.size), 'cache-control': 'public, max-age=3600' }));
      if (method === 'HEAD') { res.end(); return; }
      fs.createReadStream(fp).pipe(res);
      return;
    }

    // Signed Embed Player (/play/:id?token=...&expires=...)
    const playMatch = /^\/play\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
    if (playMatch && method === 'GET') {
      const id = playMatch[1];
      const token = url.searchParams.get('token') || '';
      const expires = url.searchParams.get('expires') || '';
      if (!isAuthorizedPanelOrApi(req, url, config, store) && !verifyResourceToken(config.hmacSecret, 'stream', id, token, expires)) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      const video = store.getVideo(id);
      if (!video) {
        res.writeHead(404);
        res.end('Video not found');
        return;
      }
      const base = requestBaseUrl(req, config);
      const signed = buildSignedUrls({
        baseUrl: base,
        secret: config.hmacSecret,
        id,
        hasHls: video.hasHls,
        hasPoster: video.hasPoster,
        qualities: video.qualities || [],
        ttlSec: config.signTtlSec,
      });
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderPlayerHtml({ video, ...signed }));
      return;
    }

    // TUS Resumable Upload Protocol (Bunny-compatible)
    if (pathname === '/tus' && method === 'POST') {
      const meta = decodeTusMetadata(req.headers['upload-metadata'] || '');
      const videoId = String(req.headers.videoid || meta.videoId || generateVideoId()).trim();
      if (!VALID_ID.test(videoId)) return json(res, 400, { error: 'Invalid videoId' });
      if (!isAuthorizedPanelOrApi(req, url, config, store) && !verifyTusSignature(req, config, videoId)) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      const uploadLength = Number(req.headers['upload-length'] || 0);
      if (!Number.isSafeInteger(uploadLength) || uploadLength <= 0 || uploadLength > config.maxVideoSizeBytes) {
        return json(res, 400, { error: 'Invalid Upload-Length' });
      }
      const uploadId = crypto.randomBytes(12).toString('hex');
      const partPath = store.tusFilePath(uploadId);
      fs.writeFileSync(partPath, Buffer.alloc(0));
      store.upsertVideo(videoId, { title: meta.title || meta.filename || 'Uploaded Video', status: 'uploading' });
      store.setTusUpload(uploadId, {
        videoId,
        title: meta.title || meta.filename || 'Uploaded Video',
        uploadLength,
        offset: 0,
        generateHls: meta.hls === '1' || meta.hls === 'true',
        qualities: meta.qualities ? meta.qualities.split(/[\s,]+/).filter(Boolean) : [],
      });
      res.writeHead(201, corsHeaders(res, {
        location: `${requestBaseUrl(req, config)}/tus/${uploadId}`,
        'tus-resumable': '1.0.0',
        'upload-offset': '0',
      }));
      res.end();
      return;
    }

    const tusMatch = /^\/tus\/([a-f0-9]{16,40})$/.exec(pathname);
    if (tusMatch) {
      const uploadId = tusMatch[1];
      const rec = store.getTusUpload(uploadId);
      if (!rec) {
        res.writeHead(404, corsHeaders(res));
        res.end();
        return;
      }
      if (!isAuthorizedPanelOrApi(req, url, config, store) && !verifyTusSignature(req, config, rec.videoId)) {
        return json(res, 401, { error: 'Unauthorized' });
      }
      if (method === 'HEAD') {
        res.writeHead(200, corsHeaders(res, {
          'tus-resumable': '1.0.0',
          'upload-offset': String(rec.offset),
          'upload-length': String(rec.uploadLength),
          'cache-control': 'no-store',
        }));
        res.end();
        return;
      }
      if (method === 'PATCH') {
        const reqOffset = Number(req.headers['upload-offset']);
        if (reqOffset !== rec.offset) {
          res.writeHead(409, corsHeaders(res, { 'upload-offset': String(rec.offset) }));
          res.end();
          return;
        }
        const partPath = store.tusFilePath(uploadId);
        let written = 0;
        const ws = fs.createWriteStream(partPath, { flags: 'a' });
        req.on('data', (chunk) => {
          written += chunk.length;
          if (rec.offset + written > rec.uploadLength) req.destroy(new Error('Chunk exceeds Upload-Length'));
        });
        await pipeline(req, ws);
        const newOffset = rec.offset + written;
        store.setTusUpload(uploadId, { ...rec, offset: newOffset });

        if (newOffset >= rec.uploadLength) {
          const rawTmp = path.join(config.tmpDir, `tus-${rec.videoId}-${Date.now()}.mp4`);
          fs.renameSync(partPath, rawTmp);
          store.deleteTusUpload(uploadId);
          store.upsertVideo(rec.videoId, { status: 'processing' });
          const saved = await processVideoFile({
            rawFilePath: rawTmp,
            videoId: rec.videoId,
            store,
            config,
            generateHls: Boolean(rec.generateHls),
          });
          if (Array.isArray(rec.qualities) && rec.qualities.length) {
            const jobId = `enc_${crypto.randomBytes(8).toString('hex')}`;
            store.upsertVideo(rec.videoId, { encodingStatus: 'queued' });
            store.setJob(jobId, { status: 'queued', videoId: rec.videoId, stage: 'queued encoding', type: 'encode' });
            ingestQueue.push({ type: 'encode', jobId, videoId: rec.videoId, body: { qualities: rec.qualities, hls: Boolean(rec.generateHls) } });
            pumpIngestQueue();
          }
          store.addLog('info', 'upload', `TUS upload completed: ${saved.title} (${saved.size} B)`, { videoId: rec.videoId });
        }
        res.writeHead(204, corsHeaders(res, {
          'tus-resumable': '1.0.0',
          'upload-offset': String(newOffset),
        }));
        res.end();
        return;
      }
    }

    // All remaining /api/* endpoints require Admin API_KEY
    if (!pathname.startsWith('/api/')) {
      res.writeHead(404, corsHeaders(res, { 'content-type': 'text/plain; charset=utf-8' }));
      res.end('Not found');
      return;
    }
    if (!isAuthorizedPanelOrApi(req, url, config, store)) {
      return json(res, 401, { error: 'Unauthorized: invalid or missing API key' });
    }

    // API Keys & Altare /Napi Setup (/api/keys)
    if (pathname === '/api/keys' && method === 'GET') {
      const base = requestBaseUrl(req, config);
      const hostPort = base.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      const items = store.listApiKeys().map((k) => ({
        ...k,
        napiCommand: `/Napi ${hostPort} ${k.key}`,
      }));
      return json(res, 200, {
        ok: true,
        endpoint: base,
        hostPort,
        items,
      });
    }

    if (pathname === '/api/keys' && method === 'POST') {
      const body = await readJson(req);
      const created = store.createApiKey(body.label || 'Altare Key');
      const base = requestBaseUrl(req, config);
      const hostPort = base.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
      store.addLog('info', 'auth', `Generated new API key: ${created.label} (${created.id})`);
      return json(res, 201, {
        ok: true,
        key: { ...created, napiCommand: `/Napi ${hostPort} ${created.key}` },
      });
    }

    if (pathname === '/api/keys' && method === 'DELETE') {
      const id = String(url.searchParams.get('id') || '').trim();
      if (!id) return json(res, 400, { error: 'id is required' });
      const removed = store.revokeApiKey(id);
      if (!removed) return json(res, 400, { error: 'Cannot revoke primary key or key not found' });
      store.addLog('warn', 'auth', `Revoked API key: ${id}`);
      return json(res, 200, { ok: true, revoked: id });
    }

    // Node Stats & Analytics
    if (pathname === '/api/stats' && method === 'GET') {
      const all = [...store.videos.values()];
      const totalVideoBytes = all.reduce((s, r) => s + (r.size || 0), 0);
      const totalViews = all.reduce((s, r) => s + (r.views || 0), 0);
      const totalBytesServed = all.reduce((s, r) => s + (r.bytesServed || 0), 0);
      const topVideos = [...all]
        .filter((v) => v.status === 'ready')
        .sort((a, b) => (b.views || 0) - (a.views || 0) || (b.bytesServed || 0) - (a.bytesServed || 0))
        .slice(0, 15)
        .map((v) => ({
          id: v.id,
          title: v.title,
          views: v.views || 0,
          bytesServed: v.bytesServed || 0,
          size: v.size || 0,
          duration: v.duration || 0,
          lastViewedAt: v.lastViewedAt || 0,
        }));
      const memory = getMemoryReport();
      const disk = await getDiskReport({
        appDir: APP_ROOT,
        dataDir: config.dataDir,
        quotaGb: config.diskQuotaGb,
      });
      return json(res, 200, {
        ok: true,
        videos: {
          total: all.length,
          ready: all.filter((r) => r.status === 'ready').length,
          processing: all.filter((r) => r.status === 'downloading' || r.status === 'processing').length,
          failed: all.filter((r) => r.status === 'failed').length,
          totalBytes: totalVideoBytes,
        },
        views: {
          totalViews,
          totalBytesServed,
          daily: store.getDailyAnalytics(14),
          topVideos,
        },
        disk,
        system: {
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.arch()}`,
          uptimeSec: Math.round(process.uptime()),
          loadAvg: os.loadavg().map((n) => Number(n.toFixed(2))),
          memTotal: memory.total,
          memUsed: memory.used,
          memSource: memory.source,
          memHostTotal: memory.hostTotal,
          container: memory.container,
          rss: memory.rss,
        },
        queue: { active: activeIngestCount, pending: ingestQueue.length },
      });
    }

    // Live Logs Explorer (/api/logs)
    if (pathname === '/api/logs' && method === 'GET') {
      const level = String(url.searchParams.get('level') || '').trim();
      const category = String(url.searchParams.get('category') || '').trim();
      const q = String(url.searchParams.get('q') || '').trim();
      const limit = Number(url.searchParams.get('limit') || 200);
      return json(res, 200, {
        ok: true,
        items: store.getLogs({ level, category, q, limit }),
      });
    }

    if (pathname === '/api/logs' && method === 'DELETE') {
      store.clearLogs();
      store.addLog('info', 'server', 'Logs cleared by admin');
      return json(res, 200, { ok: true });
    }

    // Storage File Explorer (/api/files)
    if (pathname === '/api/files' && method === 'GET') {
      const folder = String(url.searchParams.get('folder') || '').trim();
      const items = store.listDiskFiles(folder);
      const totalBytes = items.reduce((s, f) => s + (f.size || 0), 0);
      return json(res, 200, { ok: true, total: items.length, totalBytes, items });
    }

    if (pathname === '/api/files' && method === 'DELETE') {
      const relPath = String(url.searchParams.get('relPath') || '').trim();
      if (!relPath) return json(res, 400, { error: 'relPath is required' });
      const removed = store.deleteDiskFile(relPath);
      if (!removed) return json(res, 404, { error: 'File not found' });
      store.addLog('warn', 'files', `Deleted storage file: ${relPath}`);
      return json(res, 200, { ok: true, deleted: relPath });
    }

    if (pathname === '/api/files/clean-tmp' && method === 'POST') {
      let deletedCount = 0;
      for (const f of store.listDiskFiles('tmp')) {
        if (store.deleteDiskFile(f.relPath)) deletedCount++;
      }
      store.addLog('info', 'files', `Cleaned ${deletedCount} temporary file(s)`);
      if (deletedCount) invalidateUsageCache(APP_ROOT);
      return json(res, 200, { ok: true, deletedCount });
    }

    // Jobs & Transfer Lists
    if (pathname === '/api/jobs' && method === 'GET') {
      return json(res, 200, { ok: true, items: store.listJobs(50) });
    }
    if (pathname === '/api/transfer' && method === 'GET') {
      return json(res, 200, { ok: true, items: store.listTransfers(30) });
    }

    // Create / List Videos
    if (pathname === '/api/videos' && method === 'POST') {
      const body = await readJson(req);
      const id = body.id ? String(body.id).trim() : generateVideoId();
      if (!VALID_ID.test(id)) return json(res, 400, { error: 'Invalid video id' });
      const row = store.upsertVideo(id, {
        title: String(body.title || 'Untitled Video').trim() || 'Untitled Video',
        metadata: body.metadata && typeof body.metadata === 'object' ? body.metadata : {},
      });
      const base = requestBaseUrl(req, config);
      return json(res, 201, {
        ok: true,
        video: row,
        tusEndpoint: `${base}/tus`,
        uploadUrl: `${base}/api/videos/${id}/upload`,
      });
    }

    if (pathname === '/api/videos' && method === 'GET') {
      const limit = Number(url.searchParams.get('limit') || 50);
      const offset = Number(url.searchParams.get('offset') || 0);
      const status = String(url.searchParams.get('status') || '').trim();
      const q = String(url.searchParams.get('q') || '').trim();
      const base = requestBaseUrl(req, config);
      const list = store.listVideos({ status, q, limit, offset });
      return json(res, 200, {
        ok: true,
        total: list.total,
        items: list.items.map((v) => ({
          ...v,
          ...(v.status === 'ready' ? {
            urls: buildSignedUrls({
              baseUrl: base,
              secret: config.hmacSecret,
              id: v.id,
              hasHls: v.hasHls,
              hasPoster: v.hasPoster,
              qualities: v.qualities || [],
              ttlSec: config.signTtlSec,
            }),
          } : {}),
        })),
      });
    }

    // Direct Binary PUT Upload (/api/videos/:id/upload)
    const uploadMatch = /^\/api\/videos\/([A-Za-z0-9_-]{8,64})\/(upload|thumb)$/.exec(pathname);
    if (uploadMatch && method === 'PUT') {
      const [, id, kind] = uploadMatch;
      const rawTmp = path.join(config.tmpDir, `put-${kind}-${id}-${Date.now()}.${kind === 'thumb' ? 'jpg' : 'mp4'}`);
      let written = 0;
      req.on('data', (chunk) => {
        written += chunk.length;
        if (written > config.maxVideoSizeBytes) req.destroy(new Error('File exceeds MAX_VIDEO_SIZE_MB'));
      });
      await pipeline(req, fs.createWriteStream(rawTmp));
      if (kind === 'thumb') {
        fs.renameSync(rawTmp, store.thumbFilePath(id));
        const updated = store.upsertVideo(id, { hasPoster: true });
        return json(res, 200, { ok: true, video: updated });
      }
      store.upsertVideo(id, { status: 'processing' });
      const saved = await processVideoFile({ rawFilePath: rawTmp, videoId: id, store, config });
      const urls = buildSignedUrls({
        baseUrl: requestBaseUrl(req, config),
        secret: config.hmacSecret,
        id,
        hasHls: saved.hasHls,
        hasPoster: saved.hasPoster,
        qualities: saved.qualities || [],
        ttlSec: config.signTtlSec,
      });
      return json(res, 200, { ok: true, video: saved, urls });
    }

    // Multi-Quality Transcoding (/api/videos/:id/encode)
    const encodeMatch = /^\/api\/videos\/([A-Za-z0-9_-]{8,64})\/encode$/.exec(pathname);
    if (encodeMatch && method === 'POST') {
      const id = encodeMatch[1];
      const video = store.getVideo(id);
      if (!video || video.status !== 'ready') return json(res, 404, { error: 'Ready video not found' });
      const body = await readJson(req);
      const qualities = Array.isArray(body.qualities) && body.qualities.length
        ? body.qualities
        : ['360p', '480p', '720p'];
      const jobId = `enc_${crypto.randomBytes(8).toString('hex')}`;
      store.upsertVideo(id, { encodingStatus: 'queued' });
      const job = store.setJob(jobId, { status: 'queued', videoId: id, stage: 'queued encoding', type: 'encode', percent: 0 });
      store.addLog('info', 'encode', `Queued multi-quality encode for ${id}: ${qualities.join(', ')}`);
      ingestQueue.push({ type: 'encode', jobId, videoId: id, body: { qualities, hls: body.hls !== false } });
      pumpIngestQueue();
      return json(res, 202, { ok: true, jobId, videoId: id, job });
    }

    // Sign URLs (/api/videos/:id/sign)
    const signMatch = /^\/api\/videos\/([A-Za-z0-9_-]{8,64})\/sign$/.exec(pathname);
    if (signMatch && method === 'GET') {
      const id = signMatch[1];
      const video = store.getVideo(id);
      if (!video || video.status !== 'ready') return json(res, 404, { error: 'Ready video not found' });
      const ttlSec = Math.max(60, Number(url.searchParams.get('ttl') || config.signTtlSec) || config.signTtlSec);
      const urls = buildSignedUrls({
        baseUrl: requestBaseUrl(req, config),
        secret: config.hmacSecret,
        id,
        hasHls: video.hasHls,
        hasPoster: video.hasPoster,
        qualities: video.qualities || [],
        ttlSec,
      });
      return json(res, 200, { ok: true, id, ...urls });
    }

    // Single Video GET / PATCH / DELETE
    const vidMatch = /^\/api\/videos\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
    if (vidMatch) {
      const id = vidMatch[1];
      if (method === 'GET') {
        const video = store.getVideo(id);
        if (!video) return json(res, 404, { error: 'Video not found' });
        const urls = video.status === 'ready'
          ? buildSignedUrls({
              baseUrl: requestBaseUrl(req, config),
              secret: config.hmacSecret,
              id,
              hasHls: video.hasHls,
              hasPoster: video.hasPoster,
              qualities: video.qualities || [],
              ttlSec: config.signTtlSec,
            })
          : null;
        return json(res, 200, { ok: true, video, ...(urls ? { urls } : {}) });
      }
      if (method === 'PATCH') {
        if (!store.getVideo(id)) return json(res, 404, { error: 'Video not found' });
        const body = await readJson(req);
        const patch = {};
        if (body.title !== undefined) patch.title = String(body.title).trim();
        if (body.archiveId !== undefined) patch.archiveId = String(body.archiveId).trim();
        if (Array.isArray(body.discordMessageIds)) patch.discordMessageIds = body.discordMessageIds;
        if (body.metadata && typeof body.metadata === 'object') patch.metadata = body.metadata;
        const updated = store.upsertVideo(id, patch);
        store.addLog('info', 'videos', `Updated video ${id}: ${updated.title}`);
        return json(res, 200, { ok: true, video: updated });
      }
      if (method === 'DELETE') {
        const prev = store.getVideo(id);
        const removed = store.deleteVideo(id);
        if (!removed) return json(res, 404, { error: 'Video not found' });
        store.addLog('warn', 'videos', `Deleted video ${id} (${prev?.title || ''})`);
        invalidateUsageCache(APP_ROOT); // free space changed; refresh the disk gauge
        return json(res, 200, { ok: true, deleted: id });
      }
    }

    // Smart 3-tier Ingestion (/api/ingest)
    if (pathname === '/api/ingest' && method === 'POST') {
      const body = await readJson(req);
      const srcUrl = String(body.url || body.pageUrl || '').trim();
      if (!/^https?:\/\//i.test(srcUrl)) return json(res, 400, { error: 'Valid http(s) url or pageUrl is required' });
      const videoId = body.id ? String(body.id).trim() : generateVideoId();
      if (!VALID_ID.test(videoId)) return json(res, 400, { error: 'Invalid video id' });
      const jobId = `job_${crypto.randomBytes(8).toString('hex')}`;
      store.upsertVideo(videoId, {
        title: String(body.title || 'Extracted Video').trim() || 'Extracted Video',
        status: 'queued',
        sourceUrl: srcUrl,
      });
      const job = store.setJob(jobId, { status: 'queued', videoId, stage: 'queued' });
      store.addLog('info', 'ingest', `Queued ingest job ${jobId} for ${videoId}`, { url: srcUrl });
      ingestQueue.push({ jobId, videoId, body: { ...body, url: srcUrl } });
      pumpIngestQueue();
      return json(res, 202, { ok: true, jobId, videoId, job });
    }

    const jobMatch = /^\/api\/jobs\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (jobMatch && method === 'GET') {
      const job = store.getJob(jobMatch[1]);
      if (!job) return json(res, 404, { error: 'Job not found' });
      return json(res, 200, { ok: true, job });
    }

    // Server-to-Server Pull Transfer (/api/transfer/pull)
    if (pathname === '/api/transfer/pull' && method === 'POST') {
      const body = await readJson(req, 4 * 1024 * 1024);
      const items = Array.isArray(body.items) ? body.items : [];
      if (!items.length) return json(res, 400, { error: 'items[] array is required' });
      const jobId = String(body.jobId || `xfer_${crypto.randomBytes(8).toString('hex')}`);
      store.addLog('info', 'transfer', `Started P2P pull transfer ${jobId} (${items.length} item(s))`);
      const job = startTransferPullJob({
        jobId,
        items,
        concurrency: body.concurrency || 2,
        webhookUrl: body.webhookUrl || '',
        store,
        config,
      });
      return json(res, 202, { ok: true, jobId, job });
    }

    const xferMatch = /^\/api\/transfer\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (xferMatch && method === 'GET') {
      const job = store.getTransfer(xferMatch[1]);
      if (!job) return json(res, 404, { error: 'Transfer job not found' });
      return json(res, 200, { ok: true, job });
    }

    // Direct VPS-to-Telegram / VPS-to-Discord Offload (/api/offload/:id)
    const offloadMatch = /^\/api\/offload\/([A-Za-z0-9_-]{8,64})$/.exec(pathname);
    if (offloadMatch && method === 'POST') {
      const id = offloadMatch[1];
      const video = store.getVideo(id);
      if (!video || video.status !== 'ready') return json(res, 404, { error: 'Ready video not found' });
      const body = await readJson(req);
      const result = {};
      if (body.tgBackup?.botToken && body.tgBackup?.chatId) {
        const tg = await uploadToTelegramBotApi({
          filePath: store.videoFilePath(id),
          thumbPath: video.hasPoster ? store.thumbFilePath(id) : '',
          botToken: body.tgBackup.botToken,
          chatId: body.tgBackup.chatId,
          caption: body.tgBackup.caption || video.title,
          tgBotApiOrigin: config.tgBotApiOrigin,
        });
        result.telegram = tg;
        store.upsertVideo(id, { archiveId: String(tg.messageId || '') });
      }
      if (body.discordPost && (body.discordPost.webhookUrl || (body.discordPost.botToken && body.discordPost.channelId))) {
        const dc = await uploadToDiscord({
          filePath: store.videoFilePath(id),
          webhookUrl: body.discordPost.webhookUrl || '',
          botToken: body.discordPost.botToken || '',
          channelId: body.discordPost.channelId || '',
          content: body.discordPost.content || video.title,
          maxPartBytes: config.discordMaxPartBytes,
          tmpDir: config.tmpDir,
          ffmpegBin: config.ffmpegBin,
        });
        result.discord = dc;
        store.upsertVideo(id, { discordMessageIds: dc.messageIds });
      }
      return json(res, 200, { ok: true, id, result });
    }

    return json(res, 404, { error: 'API route not found' });
  }

  handleRequest.stopAutoSync = stopAutoSync;
  return handleRequest;
}

module.exports = { createApp, parseRangeHeader };
