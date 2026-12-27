'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { computeSha256, probeMedia, extractThumbnail } = require('./processor');
const { sendSignedWebhook } = require('./webhooks');
const { VALID_ID } = require('./store');

async function pullSingleItem(item, { store, config }) {
  const id = String(item.id || '').trim();
  if (!VALID_ID.test(id)) throw new Error(`Invalid video id: ${id}`);
  const pullUrl = String(item.pullUrl || '').trim();
  if (!/^https?:\/\//i.test(pullUrl)) throw new Error(`Invalid pullUrl for ${id}`);

  const tmpVideo = path.join(config.tmpDir, `pull-${id}-${Date.now()}.mp4`);
  const finalVideo = store.videoFilePath(id);

  try {
    const res = await fetch(pullUrl, { redirect: 'follow' });
    if (!res.ok || !res.body) throw new Error(`Pull HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmpVideo));

    const stat = fs.statSync(tmpVideo);
    if (item.expectedSize && Number(item.expectedSize) > 0 && stat.size !== Number(item.expectedSize)) {
      throw new Error(`Size mismatch (got ${stat.size}, expected ${item.expectedSize})`);
    }
    const sha256 = await computeSha256(tmpVideo);
    if (item.expectedSha256 && sha256 !== String(item.expectedSha256).toLowerCase()) {
      throw new Error(`SHA-256 mismatch (got ${sha256}, expected ${item.expectedSha256})`);
    }

    fs.renameSync(tmpVideo, finalVideo);

    let hasPoster = false;
    const finalThumb = store.thumbFilePath(id);
    if (item.thumbUrl && /^https?:\/\//i.test(item.thumbUrl)) {
      try {
        const tRes = await fetch(item.thumbUrl, { redirect: 'follow' });
        if (tRes.ok && tRes.body) {
          const tmpThumb = path.join(config.tmpDir, `pull-thumb-${id}.jpg`);
          await pipeline(Readable.fromWeb(tRes.body), fs.createWriteStream(tmpThumb));
          if (fs.statSync(tmpThumb).size > 0) {
            fs.renameSync(tmpThumb, finalThumb);
            hasPoster = true;
          }
        }
      } catch {}
    }

    const meta = await probeMedia(finalVideo, config.ffprobeBin);
    if (!hasPoster) {
      hasPoster = await extractThumbnail(finalVideo, finalThumb, {
        duration: meta.duration,
        ffmpegBin: config.ffmpegBin,
      });
    }

    return store.upsertVideo(id, {
      title: item.title || 'Transferred Video',
      status: 'ready',
      size: stat.size,
      sha256,
      duration: Number(item.duration || meta.duration || 0),
      width: Number(item.width || meta.width || 0),
      height: Number(item.height || meta.height || 0),
      videoCodec: meta.videoCodec,
      audioCodec: meta.audioCodec,
      hasPoster,
      archiveId: item.archiveId || '',
      discordMessageIds: Array.isArray(item.discordMessageIds) ? item.discordMessageIds : [],
      metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : {},
      error: '',
    });
  } catch (err) {
    try { if (fs.existsSync(tmpVideo)) fs.unlinkSync(tmpVideo); } catch {}
    throw err;
  }
}

function startTransferPullJob({ jobId, items = [], concurrency = 2, webhookUrl = '', store, config }) {
  const total = items.length;
  const state = store.setTransfer(jobId, {
    status: 'running',
    total,
    completed: 0,
    failed: 0,
    bytesCopied: 0,
    results: [],
    errors: [],
  });

  (async () => {
    const workers = Math.max(1, Math.min(4, Number(concurrency) || 2));
    let idx = 0;
    const runNext = async () => {
      while (idx < items.length) {
        const current = items[idx++];
        try {
          const saved = await pullSingleItem(current, { store, config });
          const cur = store.getTransfer(jobId);
          store.setTransfer(jobId, {
            completed: (cur.completed || 0) + 1,
            bytesCopied: (cur.bytesCopied || 0) + (saved.size || 0),
            results: [...cur.results, { id: saved.id, size: saved.size, sha256: saved.sha256 }],
          });
        } catch (err) {
          const cur = store.getTransfer(jobId);
          store.setTransfer(jobId, {
            failed: (cur.failed || 0) + 1,
            errors: [...cur.errors, { id: current?.id || '', error: err.message }],
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(workers, Math.max(1, items.length)) }, runNext));
    const finalJob = store.setTransfer(jobId, { status: 'completed' });
    if (webhookUrl) {
      await sendSignedWebhook(webhookUrl, { event: 'transfer.completed', job: finalJob }, config.hmacSecret).catch(() => {});
    }
  })();

  return state;
}

module.exports = { pullSingleItem, startTransferPullJob };
