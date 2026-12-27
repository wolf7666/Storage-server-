'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { runCmd } = require('./processor');

async function uploadToTelegramBotApi({ filePath, thumbPath = '', botToken, chatId, caption = '', tgBotApiOrigin = 'https://api.telegram.org' }) {
  const stat = fs.statSync(filePath);
  const blob = await fs.openAsBlob(filePath, { type: 'video/mp4' });
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', String(caption));
  form.append('supports_streaming', 'true');
  const useDoc = stat.size > 49 * 1024 * 1024;
  form.append(useDoc ? 'document' : 'video', blob, path.basename(filePath));
  if (!useDoc && thumbPath && fs.existsSync(thumbPath)) {
    const tBlob = await fs.openAsBlob(thumbPath, { type: 'image/jpeg' });
    form.append('thumbnail', tBlob, 'poster.jpg');
  }

  const endpoint = `${tgBotApiOrigin}/bot${botToken}/${useDoc ? 'sendDocument' : 'sendVideo'}`;
  const res = await fetch(endpoint, { method: 'POST', body: form });
  const json = await res.json();
  if (!json.ok) throw new Error(`Telegram API error: ${json.description || res.status}`);
  return {
    messageId: json.result?.message_id,
    fileId: json.result?.video?.file_id || json.result?.document?.file_id || '',
    size: stat.size,
  };
}

async function splitForDiscord(filePath, outDir, maxPartBytes, ffmpegBin = 'ffmpeg') {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxPartBytes) return [filePath];

  fs.mkdirSync(outDir, { recursive: true });
  const parts = Math.ceil(stat.size / maxPartBytes);
  // Probe duration to calculate segment duration
  const estPartDuration = Math.max(4, Math.floor(600 / parts));
  const pattern = path.join(outDir, 'part_%03d.mp4');
  await runCmd(ffmpegBin, [
    '-y',
    '-i', filePath,
    '-c', 'copy',
    '-map', '0',
    '-segment_time', String(estPartDuration),
    '-f', 'segment',
    '-reset_timestamps', '1',
    pattern,
  ], { timeoutMs: 10 * 60 * 1000 });

  return fs.readdirSync(outDir)
    .filter((f) => f.endsWith('.mp4'))
    .sort()
    .map((f) => path.join(outDir, f));
}

async function uploadToDiscord({ filePath, webhookUrl = '', botToken = '', channelId = '', content = '', maxPartBytes = 9.5 * 1024 * 1024, tmpDir, ffmpegBin = 'ffmpeg' }) {
  const partDir = path.join(tmpDir, `dc-${Date.now()}`);
  let files = [filePath];
  try {
    const stat = fs.statSync(filePath);
    if (stat.size > maxPartBytes) {
      files = await splitForDiscord(filePath, partDir, maxPartBytes, ffmpegBin);
    }
    const messageIds = [];
    for (let i = 0; i < files.length; i++) {
      const fp = files[i];
      const blob = await fs.openAsBlob(fp, { type: 'video/mp4' });
      const form = new FormData();
      const label = files.length > 1 ? `${content ? `${content} ` : ''}(Part ${i + 1}/${files.length})` : content;
      if (label) form.append('payload_json', JSON.stringify({ content: label }));
      form.append('files[0]', blob, path.basename(fp));

      const url = webhookUrl
        ? `${webhookUrl}${webhookUrl.includes('?') ? '&' : '?'}wait=true`
        : `https://discord.com/api/v10/channels/${encodeURIComponent(channelId)}/messages`;
      const headers = webhookUrl ? {} : { Authorization: `Bot ${botToken}` };
      const res = await fetch(url, { method: 'POST', headers, body: form });
      const data = await res.json();
      if (!res.ok) throw new Error(`Discord upload failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
      if (data?.id) messageIds.push(data.id);
    }
    return { messageIds, parts: files.length };
  } finally {
    try { if (fs.existsSync(partDir)) fs.rmSync(partDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = {
  uploadToTelegramBotApi,
  splitForDiscord,
  uploadToDiscord,
};
