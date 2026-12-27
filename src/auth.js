'use strict';

const crypto = require('node:crypto');

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function extractApiKey(req, url) {
  const auth = String(req.headers.authorization || '').trim();
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const xKey = String(req.headers['x-api-key'] || '').trim();
  if (xKey) return xKey;
  const accessKey = String(req.headers.accesskey || '').trim();
  if (accessKey) return accessKey;
  const qKey = url?.searchParams?.get('apiKey') || url?.searchParams?.get('key') || '';
  return String(qKey).trim();
}

function createPanelSessionToken(secret, ttlSec = 86400 * 7) {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const sig = signResource(secret, 'panel', 'admin', exp);
  return `${exp}.${sig}`;
}

function verifyPanelSessionToken(secret, rawToken) {
  const parts = String(rawToken || '').split('.');
  if (parts.length !== 2) return false;
  return verifyResourceToken(secret, 'panel', 'admin', parts[1], parts[0]);
}

function isAuthorizedPanelCookie(req, config) {
  const headerTok = String(req.headers['x-panel-token'] || '').trim();
  if (headerTok && verifyPanelSessionToken(config.hmacSecret, headerTok)) return true;
  const cookies = parseCookies(req);
  return verifyPanelSessionToken(config.hmacSecret, cookies.ns_panel_session || '');
}

function isAuthorizedAdmin(req, url, config, store = null) {
  const candidate = extractApiKey(req, url);
  if (candidate) {
    if (safeEqual(candidate, config.apiKey)) return true;
    if (store && typeof store.hasValidApiKey === 'function' && store.hasValidApiKey(candidate)) return true;
  }
  return false;
}

function isAuthorizedPanelOrApi(req, url, config, store = null) {
  return isAuthorizedAdmin(req, url, config, store) || isAuthorizedPanelCookie(req, config);
}

function signResource(secret, scope, id, expSec) {
  return crypto
    .createHmac('sha256', String(secret))
    .update(`${scope}:${id}:${expSec}`)
    .digest('base64url')
    .slice(0, 24);
}

function verifyResourceToken(secret, scope, id, token, expRaw, nowMs = Date.now()) {
  const exp = Number(expRaw);
  const tok = String(token || '').trim();
  if (!Number.isSafeInteger(exp) || exp * 1000 <= nowMs) return false;
  if (!/^[A-Za-z0-9_-]{24}$/.test(tok)) return false;
  const expected = signResource(secret, scope, id, exp);
  return safeEqual(tok, expected);
}

function buildSignedUrls({ baseUrl, secret, id, hasHls = false, hasPoster = false, qualities = [], ttlSec = 14400, nowMs = Date.now() }) {
  const exp = Math.floor(nowMs / 1000) + Math.max(60, Number(ttlSec) || 14400);
  const streamTok = signResource(secret, 'stream', id, exp);
  const pullTok = signResource(secret, 'pull', id, exp);
  const thumbTok = signResource(secret, 'thumb', id, exp);
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const streamUrl = `${base}/stream/${id}?token=${streamTok}&expires=${exp}`;
  const playUrl = `${base}/play/${id}?token=${streamTok}&expires=${exp}`;
  const pullUrl = `${base}/pull/${id}?token=${pullTok}&expires=${exp}`;
  const thumbUrl = hasPoster ? `${base}/thumb/${id}?token=${thumbTok}&expires=${exp}` : '';
  const hlsUrl = hasHls ? `${base}/hls/${id}/playlist.m3u8?token=${streamTok}&expires=${exp}` : '';
  const qualityUrls = {};
  for (const q of Array.isArray(qualities) ? qualities : []) {
    const label = typeof q === 'string' ? q : q?.label;
    if (label) {
      qualityUrls[label] = `${base}/stream/${id}?quality=${encodeURIComponent(label)}&token=${streamTok}&expires=${exp}`;
    }
  }
  return {
    expiresAt: exp * 1000,
    streamUrl,
    playUrl,
    pullUrl,
    thumbUrl,
    hlsUrl,
    qualityUrls,
  };
}

function verifyTusSignature(req, config, videoId) {
  const sig = String(req.headers.authorizationsignature || '').trim();
  const exp = String(req.headers.authorizationexpire || '').trim();
  if (sig && exp) {
    const numExp = Number(exp);
    if (!Number.isSafeInteger(numExp) || numExp * 1000 <= Date.now()) return false;
    const expectedHmac = signResource(config.hmacSecret, 'tus', videoId, numExp);
    if (safeEqual(sig, expectedHmac)) return true;
    const expectedSha = crypto.createHash('sha256').update(`${config.apiKey}:${numExp}:${videoId}`).digest('hex');
    if (safeEqual(sig, expectedSha)) return true;
  }
  return false;
}

module.exports = {
  safeEqual,
  extractApiKey,
  createPanelSessionToken,
  verifyPanelSessionToken,
  isAuthorizedPanelCookie,
  isAuthorizedAdmin,
  isAuthorizedPanelOrApi,
  signResource,
  verifyResourceToken,
  buildSignedUrls,
  verifyTusSignature,
};
