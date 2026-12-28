'use strict';

/**
 * Resource accounting that tells the truth inside a container.
 *
 * Why this exists: `fs.statfs()` and `os.totalmem()` report the **host** machine's
 * filesystem and RAM when the process runs inside Docker (Skyrex/Pterodactyl, etc.),
 * because the container's overlayfs is backed by the host disk. A 30 GB VPS plan
 * happily reports "254 GB free" — and the operator fills it up until writes start
 * failing with ENOSPC, with no warning anywhere the operator could see.
 *
 * So we separate three different numbers and never silently conflate them:
 *   • quota   — the plan limit the operator declares via DISK_QUOTA_GB
 *   • measured — bytes this app actually occupies (du of the app directory)
 *   • host    — raw statfs numbers, labelled as shared/host so nobody mistakes
 *               them for the plan allowance
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const KB = 1024;
const MB = 1024 * KB;
const GB = 1024 * MB;

/** cgroup values that mean "no limit" (v2 writes the string "max"; v1 writes a huge sentinel). */
const NO_LIMIT = 2 ** 62;

let containerCache = null;

/** True when we are not running on a bare host. Cached; cheap and stable for process life. */
function isContainer() {
  if (containerCache !== null) return containerCache;
  const probes = [
    () => fs.existsSync('/.dockerenv'),
    () => fs.existsSync('/run/.containerenv'),
    () => /docker|kubepods|containerd|lxc|libpod|burstable/i.test(fs.readFileSync('/proc/1/cgroup', 'utf8')),
    () => /ContainerImage|kubepods|docker/i.test(fs.readFileSync('/proc/1/environ', 'utf8')),
  ];
  for (const probe of probes) {
    try {
      if (probe()) return (containerCache = true);
    } catch {
      /* probe unavailable */
    }
  }
  return (containerCache = false);
}

function readInt(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8').trim();
    if (!raw || raw === 'max') return 0;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * Memory limit as the container sees it. cgroup files are namespaced, so inside
 * Docker these reflect the plan's allowance — unlike os.totalmem().
 */
function cgroupMemory() {
  const limitV2 = readInt('/sys/fs/cgroup/memory.max');
  const currentV2 = readInt('/sys/fs/cgroup/memory.current');
  if (limitV2 && limitV2 < NO_LIMIT) {
    return { limit: limitV2, used: currentV2 || 0, source: 'cgroup-v2' };
  }
  const limitV1 = readInt('/sys/fs/cgroup/memory/memory.limit_in_bytes');
  const currentV1 = readInt('/sys/fs/cgroup/memory/memory.usage_in_bytes');
  if (limitV1 && limitV1 < NO_LIMIT && limitV1 <= os.totalmem()) {
    return { limit: limitV1, used: currentV1 || 0, source: 'cgroup-v1' };
  }
  return { limit: 0, used: 0, source: 'host' };
}

/** statfs numbers for a path. In a container these describe the HOST filesystem. */
function statfsBytes(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bavail) * Number(s.bsize);
    return { totalBytes: total, freeBytes: free, usedBytes: Math.max(0, total - free) };
  } catch {
    return { totalBytes: 0, freeBytes: 0, usedBytes: 0 };
  }
}

// ---------------------------------------------------------------- usage scan

const usageCache = new Map(); // dir -> { at, bytes, files, pending }

/**
 * Sum the real bytes a directory tree occupies (apparent file sizes; one physical
 * file counted once). Symlinks are never followed. Results are cached because the
 * gateway reports this on every status call and node_modules alone holds tens of thousands of
 * inodes — 60 s of staleness is the right trade for a disk gauge.
 */
function measureBytes(dir, opts = {}) {
  const staleAfterMs = opts.staleAfterMs ?? 60 * 1000;
  const maxFiles = opts.maxFiles ?? 2_000_000;
  const now = Date.now();
  const hit = usageCache.get(dir);
  if (hit && hit.bytes >= 0 && now - hit.at < staleAfterMs) {
    return Promise.resolve({ bytes: hit.bytes, files: hit.files, cached: true });
  }
  if (hit?.pending) return hit.pending;

  const job = (async () => {
    let bytes = 0;
    let files = 0;
    const seen = new Set();
    const stack = [dir];
    while (stack.length && files < maxFiles) {
      const current = stack.pop();
      let handle;
      try {
        handle = await fs.promises.opendir(current);
      } catch {
        continue; // unreadable / vanished mid-walk
      }
      for await (const entry of handle) {
        const full = path.join(current, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        try {
          const st = await fs.promises.lstat(full);
          const key = `${st.dev}:${st.ino}`;
          if (seen.has(key)) continue; // hardlinks counted once
          seen.add(key);
          bytes += st.size;
          files += 1;
        } catch {
          /* raced deletion */
        }
      }
    }
    usageCache.set(dir, { at: Date.now(), bytes, files, pending: null });
    return { bytes, files, cached: false };
  })().catch((err) => {
    usageCache.set(dir, { at: 0, bytes: -1, files: 0, pending: null });
    throw err;
  });

  usageCache.set(dir, { at: hit?.at ?? 0, bytes: hit?.bytes ?? -1, files: hit?.files ?? 0, pending: job });
  return job;
}

/** Force the next measurement to re-scan (call after deleting or writing a lot). */
function invalidateUsageCache(dir) {
  if (dir) usageCache.delete(dir);
  else usageCache.clear();
}

// ------------------------------------------------------------------ reports

/**
 * Disk report. `totalBytes/usedBytes/freeBytes` stay compatible with the old
 * statfs shape so existing UI keeps rendering; `source` says whether they are the
 * plan quota or just the host filesystem, and the raw numbers are kept alongside.
 */
async function getDiskReport(opts = {}) {
  const appDir = opts.appDir || opts.dataDir || process.cwd();
  const host = statfsBytes(opts.dataDir || appDir);
  const quotaGb = Number(opts.quotaGb) || 0;
  const quotaBytes = quotaGb > 0 ? Math.round(quotaGb * GB) : 0;

  let measured = { bytes: -1, files: 0 };
  try {
    measured = await measureBytes(appDir, opts.measure || {});
  } catch {
    /* unreadable app dir — fall back to statfs only */
  }
  const measuredBytes = Math.max(0, measured.bytes);

  if (quotaBytes) {
    const usedBytes = Math.min(measuredBytes, quotaBytes);
    return {
      totalBytes: quotaBytes,
      usedBytes,
      freeBytes: Math.max(0, quotaBytes - measuredBytes),
      source: 'quota',
      measuredBytes,
      measuredFiles: measured.files,
      hostTotalBytes: host.totalBytes,
      hostFreeBytes: host.freeBytes,
      container: isContainer(),
    };
  }

  return {
    ...host,
    source: isContainer() ? 'host-filesystem' : 'statfs',
    measuredBytes,
    measuredFiles: measured.files,
    hostTotalBytes: host.totalBytes,
    hostFreeBytes: host.freeBytes,
    container: isContainer(),
  };
}

/** Memory report, container-limit aware. Same compatibility shape as before. */
function getMemoryReport() {
  const hostTotal = os.totalmem();
  const hostFree = os.freemem();
  const rss = process.memoryUsage().rss;
  const cg = cgroupMemory();
  if (cg.limit) {
    return {
      total: cg.limit,
      used: Math.max(cg.used, rss),
      free: Math.max(0, cg.limit - cg.used),
      rss,
      source: cg.source,
      hostTotal,
      hostFree,
      container: true,
    };
  }
  return {
    total: hostTotal,
    used: hostTotal - hostFree,
    free: hostFree,
    rss,
    source: 'host',
    hostTotal,
    hostFree,
    container: isContainer(),
  };
}

module.exports = {
  GB,
  MB,
  isContainer,
  cgroupMemory,
  statfsBytes,
  measureBytes,
  invalidateUsageCache,
  getDiskReport,
  getMemoryReport,
};
