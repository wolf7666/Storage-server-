'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { runCmd } = require('./processor');

function sanitizeHeaders(raw = {}) {
  const out = {};
  if (raw.referer) out.Referer = String(raw.referer).trim();
  if (raw.origin) out.Origin = String(raw.origin).trim();
  if (raw.userAgent) out['User-Agent'] = String(raw.userAgent).trim();
  if (raw.cookie) out.Cookie = String(raw.cookie).trim();
  return out;
}

function looksDirectMediaUrl(url) {
  return /\.(mp4|m4v|webm|mov)(?:$|[?#])/i.test(String(url || ''));
}

async function downloadDirectStream(url, outFile, { headers = {}, maxBytes = 2048 * 1024 * 1024, onProgress = null } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15 * 60 * 1000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': headers['User-Agent'] || 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/120.0.0.0 Mobile Safari/537.36',
        ...headers,
      },
      redirect: 'follow',
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} fetching media`);
    }
    const ctype = String(res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('text/html') || ctype.includes('application/json') || ctype.includes('mpegurl')) {
      throw new Error(`Non-direct content-type: ${ctype}`);
    }
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen && contentLen > maxBytes) {
      throw new Error(`File exceeds MAX_VIDEO_SIZE_MB (${contentLen} bytes)`);
    }

    let downloaded = 0;
    const nodeStream = Readable.fromWeb(res.body);
    nodeStream.on('data', (chunk) => {
      downloaded += chunk.length;
      if (downloaded > maxBytes) {
        nodeStream.destroy(new Error('File exceeded MAX_VIDEO_SIZE_MB'));
        return;
      }
      if (onProgress) onProgress({ bytesDownloaded: downloaded, totalBytes: contentLen || 0 });
    });

    await pipeline(nodeStream, fs.createWriteStream(outFile));
    const stat = fs.statSync(outFile);
    if (stat.size < 4096) throw new Error(`Downloaded file too small (${stat.size} bytes)`);
    return { method: 'direct', size: stat.size };
  } finally {
    clearTimeout(timer);
  }
}

async function downloadWithYtDlp(url, outFile, { headers = {}, ytdlpBin = 'yt-dlp', ffmpegBin = 'ffmpeg', onProgress = null } = {}) {
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--concurrent-fragments', '4',
    '--merge-output-format', 'mp4',
    '--ffmpeg-location', ffmpegBin,
    '-f', 'bv*+ba/b',
    '-o', outFile,
  ];
  if (headers.Referer) args.push('--referer', headers.Referer);
  if (headers['User-Agent']) args.push('--user-agent', headers['User-Agent']);
  for (const [k, v] of Object.entries(headers)) {
    if (k === 'Referer' || k === 'User-Agent') continue;
    args.push('--add-header', `${k}:${v}`);
  }
  args.push(url);

  await runCmd(ytdlpBin, args, {
    timeoutMs: 20 * 60 * 1000,
    onStderr: (line) => {
      const m = /(\d+(?:\.\d+)?)%/.exec(line);
      if (m && onProgress) onProgress({ percent: Number(m[1]) });
    },
  });
  if (!fs.existsSync(outFile) || fs.statSync(outFile).size < 4096) {
    throw new Error('yt-dlp produced no valid output file');
  }
  return { method: 'yt-dlp', size: fs.statSync(outFile).size };
}

async function sniffWithHeadlessBrowser(pageUrl, { headers = {}, timeoutMs = 30000 } = {}) {
  let playwright;
  try {
    playwright = require('playwright');
  } catch {
    throw new Error('Playwright not installed on node for browser extraction');
  }

  const browser = await playwright.chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
  });
  try {
    const context = await browser.newContext({
      userAgent: headers['User-Agent'] || 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36',
      extraHTTPHeaders: headers.Referer ? { Referer: headers.Referer } : undefined,
    });
    const page = await context.newPage();
    const candidates = [];

    page.on('response', (res) => {
      const u = res.url();
      const ct = String(res.headers()['content-type'] || '').toLowerCase();
      if (/\.(m3u8|mpd|mp4|webm|mov)(?:$|[?#])/i.test(u) || ct.includes('mpegurl') || ct.startsWith('video/')) {
        candidates.push({ url: u, contentType: ct, score: /\.m3u8/i.test(u) ? 3 : /\.mp4/i.test(u) ? 2 : 1 });
      }
    });

    await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForTimeout(3500);
    // Try clicking common play buttons to trigger lazy stream requests
    await page.evaluate(() => {
      const btn = document.querySelector('video, .play, .vjs-big-play-button, [aria-label*="play" i], button[class*="play" i]');
      if (btn && typeof btn.click === 'function') btn.click();
    }).catch(() => {});
    await page.waitForTimeout(4500);

    const domUrls = await page.evaluate(() => {
      const out = [];
      for (const el of document.querySelectorAll('video, video source')) {
        const src = el.currentSrc || el.getAttribute('src') || '';
        if (/^https?:\/\//i.test(src)) out.push(src);
      }
      return out;
    }).catch(() => []);
    for (const u of domUrls) candidates.push({ url: u, contentType: '', score: 2 });

    const cookies = await context.cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    candidates.sort((a, b) => b.score - a.score);
    if (!candidates.length) throw new Error('Headless browser found no playable video URL');

    return {
      mediaUrl: candidates[0].url,
      headers: {
        ...headers,
        Referer: page.url(),
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
    };
  } finally {
    await browser.close();
  }
}

async function ingestVideoSource({ url, pageUrl = '', headers = {}, outFile, config, onProgress = null }) {
  const cleanHeaders = sanitizeHeaders(headers);
  const errors = [];

  // Tier 1: Direct binary download when URL looks like direct MP4/WebM
  if (looksDirectMediaUrl(url)) {
    try {
      return await downloadDirectStream(url, outFile, {
        headers: cleanHeaders,
        maxBytes: config.maxVideoSizeBytes,
        onProgress,
      });
    } catch (e) {
      errors.push(`direct:${e.message}`);
    }
  }

  // Tier 2: yt-dlp + ffmpeg (handles HLS, DASH, embeds, headers)
  try {
    return await downloadWithYtDlp(url, outFile, {
      headers: cleanHeaders,
      ytdlpBin: config.ytdlpBin,
      ffmpegBin: config.ffmpegBin,
      onProgress,
    });
  } catch (e) {
    errors.push(`yt-dlp:${e.message}`);
  }

  // Tier 3: Headless Chromium sniffer on pageUrl || url -> retry yt-dlp / direct
  const targetPage = pageUrl || url;
  try {
    if (onProgress) onProgress({ stage: 'browser-sniff' });
    const sniffed = await sniffWithHeadlessBrowser(targetPage, { headers: cleanHeaders });
    try {
      return await downloadWithYtDlp(sniffed.mediaUrl, outFile, {
        headers: sniffed.headers,
        ytdlpBin: config.ytdlpBin,
        ffmpegBin: config.ffmpegBin,
        onProgress,
      });
    } catch (e2) {
      if (looksDirectMediaUrl(sniffed.mediaUrl)) {
        return await downloadDirectStream(sniffed.mediaUrl, outFile, {
          headers: sniffed.headers,
          maxBytes: config.maxVideoSizeBytes,
          onProgress,
        });
      }
      throw e2;
    }
  } catch (e) {
    errors.push(`browser:${e.message}`);
  }

  throw new Error(`All extraction tiers failed (${errors.join(' | ')})`);
}

module.exports = {
  sanitizeHeaders,
  downloadDirectStream,
  downloadWithYtDlp,
  sniffWithHeadlessBrowser,
  ingestVideoSource,
};
