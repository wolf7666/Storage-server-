'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { safeEqual } = require('./auth');
const VALID_ID = /^[A-Za-z0-9_-]{8,64}$/;

function generateVideoId() {
  return crypto.randomBytes(18).toString('base64url');
}

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

class NodeStore {
  constructor(config) {
    this.config = config;
    this.videos = new Map();
    this.jobs = new Map();
    this.transfers = new Map();
    this.tusUploads = new Map();
    this.dailyStats = new Map();
    this.apiKeys = new Map();
    this.logs = [];
    this.maxLogs = 400;
    this._saveTimer = null;
    this._writeChain = Promise.resolve();
    this.ensureDirs();
    this.load();
    this.ensurePrimaryKey();
  }

  ensureDirs() {
    for (const dir of [
      this.config.dataDir,
      this.config.videosDir,
      this.config.thumbsDir,
      this.config.hlsDir,
      this.config.tmpDir,
      this.config.tusDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  load() {
    if (!fs.existsSync(this.config.dbFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.config.dbFile, 'utf8'));
      for (const row of raw.videos || []) {
        if (row && VALID_ID.test(row.id || '')) {
          this.videos.set(row.id, {
            views: 0,
            bytesServed: 0,
            lastViewedAt: 0,
            ...row,
          });
        }
      }
      for (const row of raw.tusUploads || []) {
        if (row && row.id) this.tusUploads.set(row.id, row);
      }
      for (const row of raw.dailyStats || []) {
        if (row && row.date) this.dailyStats.set(row.date, row);
      }
      for (const row of raw.apiKeys || []) {
        if (row && row.id && row.key) this.apiKeys.set(row.id, row);
      }
    } catch {
      // Corrupt db backup shouldn't crash boot
    }
  }

  ensurePrimaryKey() {
    if (this.apiKeys.size === 0 && this.config.apiKey) {
      this.apiKeys.set('primary', {
        id: 'primary',
        label: 'Primary Node Key (.env)',
        key: this.config.apiKey,
        createdAt: Date.now(),
        lastUsedAt: 0,
      });
      this.scheduleSave();
    }
  }

  hasValidApiKey(candidate) {
    for (const row of this.apiKeys.values()) {
      if (safeEqual(candidate, row.key)) {
        row.lastUsedAt = Date.now();
        return true;
      }
    }
    return false;
  }

  listApiKeys() {
    return [...this.apiKeys.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  }

  createApiKey(label = 'Altare Key') {
    const id = `key_${crypto.randomBytes(6).toString('hex')}`;
    const key = crypto.randomBytes(24).toString('hex');
    const row = {
      id,
      label: String(label || 'Altare Key').trim() || 'Altare Key',
      key,
      createdAt: Date.now(),
      lastUsedAt: 0,
    };
    this.apiKeys.set(id, row);
    this.scheduleSave();
    return row;
  }

  revokeApiKey(id) {
    if (id === 'primary') return false;
    const ok = this.apiKeys.delete(id);
    if (ok) this.scheduleSave();
    return ok;
  }

  saveSync() {
    const payload = JSON.stringify({
      version: 2,
      updatedAt: Date.now(),
      videos: [...this.videos.values()],
      tusUploads: [...this.tusUploads.values()],
      dailyStats: [...this.dailyStats.values()].slice(-30),
      apiKeys: [...this.apiKeys.values()],
    }, null, 2);
    const tmp = `${this.config.dbFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, this.config.dbFile);
  }

  scheduleSave() {
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this._writeChain = this._writeChain.then(() => this.saveSync()).catch(() => {});
    }, 80);
  }

  addLog(level = 'info', category = 'server', message = '', meta = null) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ts: Date.now(),
      level: ['info', 'warn', 'error'].includes(level) ? level : 'info',
      category: String(category || 'server'),
      message: String(message || ''),
      ...(meta ? { meta } : {}),
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.splice(0, this.logs.length - this.maxLogs);
    }
    return entry;
  }

  getLogs({ level = '', category = '', q = '', limit = 200 } = {}) {
    let rows = this.logs;
    if (level) rows = rows.filter((r) => r.level === level);
    if (category) rows = rows.filter((r) => r.category === category);
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter((r) =>
        r.message.toLowerCase().includes(needle)
        || r.category.toLowerCase().includes(needle)
        || (r.meta && JSON.stringify(r.meta).toLowerCase().includes(needle)));
    }
    const max = Math.max(1, Math.min(400, Number(limit) || 200));
    return rows.slice(-max).reverse();
  }

  clearLogs() {
    this.logs = [];
  }

  recordPlayback(id, { countView = false, bytes = 0 } = {}) {
    const key = String(id || '').trim();
    const vid = this.videos.get(key);
    const addBytes = Math.max(0, Number(bytes) || 0);
    if (vid) {
      if (countView) {
        vid.views = (vid.views || 0) + 1;
        vid.lastViewedAt = Date.now();
      }
      if (addBytes > 0) {
        vid.bytesServed = (vid.bytesServed || 0) + addBytes;
      }
      this.scheduleSave();
    }
    if (countView || addBytes > 0) {
      const day = todayKey();
      const prev = this.dailyStats.get(day) || { date: day, views: 0, bytesServed: 0 };
      if (countView) prev.views += 1;
      if (addBytes > 0) prev.bytesServed += addBytes;
      this.dailyStats.set(day, prev);
      this.scheduleSave();
    }
  }

  getDailyAnalytics(days = 14) {
    const out = [];
    const now = new Date();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10);
      const row = this.dailyStats.get(d);
      out.push({ date: d, views: row?.views || 0, bytesServed: row?.bytesServed || 0 });
    }
    return out;
  }

  getVideo(id) {
    return this.videos.get(String(id || '')) || null;
  }

  upsertVideo(id, patch = {}) {
    const key = String(id || '').trim();
    if (!VALID_ID.test(key)) throw new Error('Invalid video id');
    const prev = this.videos.get(key) || {
      id: key,
      guid: key,
      title: 'Untitled Video',
      status: 'created',
      size: 0,
      sha256: '',
      duration: 0,
      width: 0,
      height: 0,
      videoCodec: '',
      audioCodec: '',
      mimeType: 'video/mp4',
      hasPoster: false,
      hasHls: false,
      qualities: [],
      encodingStatus: '',
      views: 0,
      bytesServed: 0,
      lastViewedAt: 0,
      sourceUrl: '',
      archiveId: '',
      discordMessageIds: [],
      metadata: {},
      error: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const next = {
      ...prev,
      ...patch,
      id: key,
      guid: key,
      updatedAt: Date.now(),
    };
    this.videos.set(key, next);
    this.scheduleSave();
    return next;
  }

  deleteVideo(id) {
    const key = String(id || '').trim();
    const row = this.videos.get(key);
    if (!row) return false;
    this.videos.delete(key);
    this.scheduleSave();
    for (const fp of [this.videoFilePath(key), this.thumbFilePath(key)]) {
      try { if (fs.existsSync(fp)) fs.unlinkSync(fp); } catch {}
    }
    try {
      for (const name of fs.readdirSync(this.config.videosDir)) {
        if (name.startsWith(`${key}_`) && name.endsWith('.mp4')) {
          fs.unlinkSync(path.join(this.config.videosDir, name));
        }
      }
    } catch {}
    const hlsPath = this.hlsDirPath(key);
    try { if (fs.existsSync(hlsPath)) fs.rmSync(hlsPath, { recursive: true, force: true }); } catch {}
    return true;
  }

  listVideos({ status = '', q = '', limit = 50, offset = 0 } = {}) {
    let rows = [...this.videos.values()];
    if (status) rows = rows.filter((r) => r.status === status);
    if (q) {
      const needle = q.toLowerCase();
      rows = rows.filter((r) =>
        (r.title || '').toLowerCase().includes(needle)
        || (r.id || '').toLowerCase().includes(needle)
        || (r.sourceUrl || '').toLowerCase().includes(needle));
    }
    rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const total = rows.length;
    const slice = rows.slice(Math.max(0, offset), Math.max(0, offset) + Math.max(1, Math.min(200, limit)));
    return { total, items: slice };
  }

  listDiskFiles(folderFilter = '') {
    const dirs = [
      { folder: 'videos', base: this.config.videosDir },
      { folder: 'thumbs', base: this.config.thumbsDir },
      { folder: 'hls', base: this.config.hlsDir },
      { folder: 'tus', base: this.config.tusDir },
      { folder: 'tmp', base: this.config.tmpDir },
    ];
    const items = [];
    for (const { folder, base } of dirs) {
      if (folderFilter && folderFilter !== folder) continue;
      if (!fs.existsSync(base)) continue;
      for (const name of fs.readdirSync(base)) {
        const full = path.join(base, name);
        let st;
        try { st = fs.statSync(full); } catch { continue; }
        let size = st.size;
        let isDir = st.isDirectory();
        let fileCount = 1;
        if (isDir) {
          size = 0;
          fileCount = 0;
          try {
            for (const sub of fs.readdirSync(full)) {
              const sst = fs.statSync(path.join(full, sub));
              size += sst.size;
              fileCount += 1;
            }
          } catch {}
        }
        const rawId = name.replace(/(?:_(?:360p|480p|720p|1080p))?\.(mp4|jpg|part)$/i, '');
        const linked = this.videos.get(rawId) || null;
        items.push({
          folder,
          name,
          relPath: `${folder}/${name}`,
          isDir,
          fileCount,
          size,
          mtime: st.mtimeMs,
          videoId: linked ? linked.id : null,
          videoTitle: linked ? linked.title : null,
          orphan: (folder === 'videos' || folder === 'thumbs' || folder === 'hls') ? !linked : false,
        });
      }
    }
    items.sort((a, b) => b.mtime - a.mtime);
    return items;
  }

  deleteDiskFile(relPath) {
    const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = clean.split('/');
    if (parts.length !== 2) return false;
    const [folder, name] = parts;
    if (!name || name === '.' || name === '..' || name.includes('/')) return false;
    const map = {
      videos: this.config.videosDir,
      thumbs: this.config.thumbsDir,
      hls: this.config.hlsDir,
      tus: this.config.tusDir,
      tmp: this.config.tmpDir,
    };
    const base = map[folder];
    if (!base) return false;
    const target = path.join(base, name);
    if (!fs.existsSync(target)) return false;
    fs.rmSync(target, { recursive: true, force: true });
    return true;
  }

  videoFilePath(id) {
    return path.join(this.config.videosDir, `${id}.mp4`);
  }

  videoQualityFilePath(id, quality) {
    return path.join(this.config.videosDir, `${id}_${quality}.mp4`);
  }

  thumbFilePath(id) {
    return path.join(this.config.thumbsDir, `${id}.jpg`);
  }

  hlsDirPath(id) {
    return path.join(this.config.hlsDir, id);
  }

  tusFilePath(uploadId) {
    return path.join(this.config.tusDir, `${uploadId}.part`);
  }

  setTusUpload(uploadId, data) {
    this.tusUploads.set(uploadId, { ...data, id: uploadId, updatedAt: Date.now() });
    this.scheduleSave();
    return this.tusUploads.get(uploadId);
  }

  getTusUpload(uploadId) {
    return this.tusUploads.get(uploadId) || null;
  }

  deleteTusUpload(uploadId) {
    this.tusUploads.delete(uploadId);
    this.scheduleSave();
    try {
      const fp = this.tusFilePath(uploadId);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {}
  }

  setJob(jobId, data) {
    const prev = this.jobs.get(jobId) || {};
    const next = { ...prev, ...data, id: jobId, updatedAt: Date.now() };
    this.jobs.set(jobId, next);
    return next;
  }

  getJob(jobId) {
    return this.jobs.get(jobId) || null;
  }

  listJobs(limit = 50) {
    return [...this.jobs.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit);
  }

  setTransfer(jobId, data) {
    const prev = this.transfers.get(jobId) || {};
    const next = { ...prev, ...data, id: jobId, updatedAt: Date.now() };
    this.transfers.set(jobId, next);
    return next;
  }

  getTransfer(jobId) {
    return this.transfers.get(jobId) || null;
  }

  listTransfers(limit = 30) {
    return [...this.transfers.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, limit);
  }
}

module.exports = { NodeStore, generateVideoId, VALID_ID };
