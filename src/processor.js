'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const QUALITY_PROFILES = {
  '360p': { label: '360p', height: 360, vBitrate: '750k', maxrate: '900k', bufsize: '1500k', aBitrate: '96k', bandwidth: 850000 },
  '480p': { label: '480p', height: 480, vBitrate: '1400k', maxrate: '1650k', bufsize: '2800k', aBitrate: '128k', bandwidth: 1550000 },
  '720p': { label: '720p', height: 720, vBitrate: '2800k', maxrate: '3200k', bufsize: '5600k', aBitrate: '128k', bandwidth: 2950000 },
  '1080p': { label: '1080p', height: 1080, vBitrate: '5000k', maxrate: '5600k', bufsize: '9000k', aBitrate: '192k', bandwidth: 5200000 },
};

function selectQualityLadder(requested = [], sourceHeight = 0) {
  const clean = [...new Set((Array.isArray(requested) ? requested : String(requested || '').split(','))
    .map((q) => String(q || '').trim().toLowerCase())
    .filter((q) => Boolean(QUALITY_PROFILES[q])))];
  if (!clean.length) return [];
  clean.sort((a, b) => QUALITY_PROFILES[a].height - QUALITY_PROFILES[b].height);
  if (sourceHeight > 0) {
    const capped = clean.filter((q) => QUALITY_PROFILES[q].height <= sourceHeight);
    return capped.length ? capped.map((q) => QUALITY_PROFILES[q]) : [QUALITY_PROFILES[clean[0]]];
  }
  return clean.map((q) => QUALITY_PROFILES[q]);
}

function runCmd(bin, args, { timeoutMs = 10 * 60 * 1000, onStderr = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          if (settled) return;
          settled = true;
          try { child.kill('SIGKILL'); } catch {}
          reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
        }, timeoutMs)
      : null;

    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => {
      err.push(c);
      if (onStderr) onStderr(c.toString('utf8'));
    });
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${bin} exited ${code}: ${stderr.slice(-400) || stdout.slice(-400)}`));
    });
  });
}

async function detectBin(bin, flag = '-version') {
  try {
    const res = await runCmd(bin, [flag], { timeoutMs: 5000 });
    return (res.stdout || res.stderr).split(/\r?\n/)[0].trim() || 'ok';
  } catch {
    return null;
  }
}

async function computeSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('data', (chunk) => hash.update(chunk));
    rs.on('error', reject);
    rs.on('end', () => resolve(hash.digest('hex')));
  });
}

async function probeMedia(filePath, ffprobeBin = 'ffprobe') {
  try {
    const { stdout } = await runCmd(ffprobeBin, [
      '-v', 'error',
      '-print_format', 'json',
      '-show_format',
      '-show_streams',
      filePath,
    ], { timeoutMs: 20000 });
    const data = JSON.parse(stdout || '{}');
    const vStream = (data.streams || []).find((s) => s.codec_type === 'video');
    const aStream = (data.streams || []).find((s) => s.codec_type === 'audio');
    const duration = Math.round(Number(data.format?.duration || vStream?.duration || 0));
    return {
      duration: Number.isFinite(duration) ? duration : 0,
      width: Number(vStream?.width || 0),
      height: Number(vStream?.height || 0),
      videoCodec: String(vStream?.codec_name || ''),
      audioCodec: String(aStream?.codec_name || ''),
    };
  } catch {
    return { duration: 0, width: 0, height: 0, videoCodec: '', audioCodec: '' };
  }
}

async function remuxFaststart(inputPath, outputPath, ffmpegBin = 'ffmpeg') {
  await runCmd(ffmpegBin, [
    '-y',
    '-i', inputPath,
    '-c', 'copy',
    '-movflags', '+faststart',
    outputPath,
  ], { timeoutMs: 10 * 60 * 1000 });
}

async function extractThumbnail(videoPath, thumbPath, { duration = 0, ffmpegBin = 'ffmpeg' } = {}) {
  const seek = duration > 4 ? Math.min(Math.max(1, Math.floor(duration * 0.15)), 30) : 1;
  try {
    await runCmd(ffmpegBin, [
      '-y',
      '-ss', String(seek),
      '-i', videoPath,
      '-frames:v', '1',
      '-q:v', '3',
      '-vf', 'scale=640:-2',
      thumbPath,
    ], { timeoutMs: 30000 });
    return fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0;
  } catch {
    try {
      await runCmd(ffmpegBin, [
        '-y',
        '-i', videoPath,
        '-frames:v', '1',
        '-q:v', '3',
        thumbPath,
      ], { timeoutMs: 20000 });
      return fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0;
    } catch {
      return false;
    }
  }
}

async function buildHlsPackage(videoPath, hlsDir, { ffmpegBin = 'ffmpeg', playlistName = 'playlist.m3u8' } = {}) {
  fs.mkdirSync(hlsDir, { recursive: true });
  const playlist = path.join(hlsDir, playlistName);
  const segPattern = path.join(hlsDir, 'seg_%04d.ts');
  await runCmd(ffmpegBin, [
    '-y',
    '-i', videoPath,
    '-c', 'copy',
    '-hls_time', '6',
    '-hls_playlist_type', 'vod',
    '-hls_segment_filename', segPattern,
    playlist,
  ], { timeoutMs: 15 * 60 * 1000 });
  return fs.existsSync(playlist);
}

async function encodeSingleQuality(srcPath, outMp4, profile, { ffmpegBin = 'ffmpeg', ffprobeBin = 'ffprobe' } = {}) {
  const tmpOut = `${outMp4}.tmp.mp4`;
  await runCmd(ffmpegBin, [
    '-y',
    '-i', srcPath,
    '-vf', `scale=-2:'min(ih,${profile.height})'`,
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-profile:v', 'main',
    '-pix_fmt', 'yuv420p',
    '-b:v', profile.vBitrate,
    '-maxrate', profile.maxrate,
    '-bufsize', profile.bufsize,
    '-g', '48',
    '-keyint_min', '48',
    '-sc_threshold', '0',
    '-threads', '2',
    '-c:a', 'aac',
    '-b:a', profile.aBitrate,
    '-ar', '44100',
    '-movflags', '+faststart',
    tmpOut,
  ], { timeoutMs: 30 * 60 * 1000 });
  fs.renameSync(tmpOut, outMp4);
  const stat = fs.statSync(outMp4);
  const meta = await probeMedia(outMp4, ffprobeBin);
  return {
    label: profile.label,
    width: meta.width,
    height: meta.height || profile.height,
    size: stat.size,
    bitrate: profile.bandwidth,
  };
}

async function encodeVideoQualities({
  videoId,
  store,
  config,
  qualities = ['360p', '480p', '720p'],
  generateHls = true,
  onProgress = null,
}) {
  const ffmpegOk = await detectBin(config.ffmpegBin, '-version');
  if (!ffmpegOk) {
    throw new Error(`ffmpeg binary not found (${config.ffmpegBin}); install ffmpeg on VPS to transcode qualities`);
  }
  const srcPath = store.videoFilePath(videoId);
  if (!fs.existsSync(srcPath)) {
    throw new Error('Source video file not found');
  }
  const srcMeta = await probeMedia(srcPath, config.ffprobeBin);
  const ladder = selectQualityLadder(qualities, srcMeta.height);
  if (!ladder.length) {
    throw new Error('No valid target qualities selected');
  }

  store.upsertVideo(videoId, { encodingStatus: 'encoding' });
  const existing = new Map((store.getVideo(videoId)?.qualities || []).map((q) => [q.label, q]));
  const hlsRoot = store.hlsDirPath(videoId);
  if (generateHls) fs.mkdirSync(hlsRoot, { recursive: true });

  for (let i = 0; i < ladder.length; i++) {
    const prof = ladder[i];
    if (onProgress) {
      onProgress({
        stage: `encoding ${prof.label} (${i + 1}/${ladder.length})`,
        percent: Math.round((i / ladder.length) * 100),
      });
    }
    const qPath = store.videoQualityFilePath(videoId, prof.label);
    const info = await encodeSingleQuality(srcPath, qPath, prof, {
      ffmpegBin: config.ffmpegBin,
      ffprobeBin: config.ffprobeBin,
    });
    if (generateHls) {
      await buildHlsPackage(qPath, path.join(hlsRoot, prof.label), {
        ffmpegBin: config.ffmpegBin,
        playlistName: 'index.m3u8',
      });
    }
    existing.set(prof.label, info);
  }

  const finalQualities = [...existing.values()].sort(
    (a, b) => (QUALITY_PROFILES[a.label]?.height || a.height) - (QUALITY_PROFILES[b.label]?.height || b.height)
  );

  let hasHls = Boolean(store.getVideo(videoId)?.hasHls);
  if (generateHls) {
    const masterLines = ['#EXTM3U', '#EXT-X-VERSION:3'];
    for (const q of finalQualities) {
      const variantIndex = path.join(hlsRoot, q.label, 'index.m3u8');
      if (!fs.existsSync(variantIndex)) continue;
      const bw = q.bitrate || QUALITY_PROFILES[q.label]?.bandwidth || 1500000;
      const res = q.width && q.height ? `,RESOLUTION=${q.width}x${q.height}` : '';
      masterLines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw}${res}`);
      masterLines.push(`${q.label}/index.m3u8`);
    }
    if (masterLines.length > 2) {
      fs.writeFileSync(path.join(hlsRoot, 'playlist.m3u8'), `${masterLines.join('\n')}\n`, 'utf8');
      hasHls = true;
    }
  }

  if (onProgress) onProgress({ stage: 'encoded', percent: 100 });
  return store.upsertVideo(videoId, {
    qualities: finalQualities,
    hasHls,
    encodingStatus: 'completed',
    error: '',
  });
}

async function processVideoFile({
  rawFilePath,
  videoId,
  store,
  config,
  generateHls = false,
  qualities = [],
  customThumbPath = '',
  onProgress = null,
}) {
  const finalVideoPath = store.videoFilePath(videoId);
  const finalThumbPath = store.thumbFilePath(videoId);
  const fastTmp = path.join(config.tmpDir, `${videoId}.fast.mp4`);

  let usedRemux = false;
  if (rawFilePath !== finalVideoPath) {
    try {
      await remuxFaststart(rawFilePath, fastTmp, config.ffmpegBin);
      if (fs.existsSync(fastTmp) && fs.statSync(fastTmp).size > 0) {
        fs.renameSync(fastTmp, finalVideoPath);
        try { fs.unlinkSync(rawFilePath); } catch {}
        usedRemux = true;
      }
    } catch {
      try { if (fs.existsSync(fastTmp)) fs.unlinkSync(fastTmp); } catch {}
    }
    if (!usedRemux) {
      fs.renameSync(rawFilePath, finalVideoPath);
    }
  }

  const stat = fs.statSync(finalVideoPath);
  const [sha256, meta] = await Promise.all([
    computeSha256(finalVideoPath),
    probeMedia(finalVideoPath, config.ffprobeBin),
  ]);

  let hasPoster = false;
  if (customThumbPath && fs.existsSync(customThumbPath) && fs.statSync(customThumbPath).size > 0) {
    if (customThumbPath !== finalThumbPath) fs.renameSync(customThumbPath, finalThumbPath);
    hasPoster = true;
  } else if (!fs.existsSync(finalThumbPath)) {
    hasPoster = await extractThumbnail(finalVideoPath, finalThumbPath, {
      duration: meta.duration,
      ffmpegBin: config.ffmpegBin,
    });
  } else {
    hasPoster = true;
  }

  const reqQualities = selectQualityLadder(qualities, meta.height).map((p) => p.label);
  let hasHls = false;

  const saved = store.upsertVideo(videoId, {
    status: 'ready',
    size: stat.size,
    sha256,
    duration: meta.duration,
    width: meta.width,
    height: meta.height,
    videoCodec: meta.videoCodec,
    audioCodec: meta.audioCodec,
    hasPoster,
    hasHls,
    error: '',
  });

  if (reqQualities.length > 0) {
    try {
      return await encodeVideoQualities({
        videoId,
        store,
        config,
        qualities: reqQualities,
        generateHls: Boolean(generateHls || config.enableHls),
        onProgress,
      });
    } catch {
      // Keep original video ready even if transcode wasn't possible
    }
  } else if (generateHls || config.enableHls) {
    try {
      hasHls = await buildHlsPackage(finalVideoPath, store.hlsDirPath(videoId), { ffmpegBin: config.ffmpegBin });
      return store.upsertVideo(videoId, { hasHls });
    } catch {
      hasHls = false;
    }
  }

  return saved;
}

function getDiskStats(targetDir) {
  try {
    const s = fs.statfsSync(targetDir);
    const totalBytes = Number(s.blocks) * Number(s.bsize);
    const freeBytes = Number(s.bavail) * Number(s.bsize);
    return {
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
    };
  } catch {
    return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
  }
}

module.exports = {
  QUALITY_PROFILES,
  selectQualityLadder,
  runCmd,
  detectBin,
  computeSha256,
  probeMedia,
  extractThumbnail,
  buildHlsPackage,
  encodeVideoQualities,
  processVideoFile,
  getDiskStats,
};
