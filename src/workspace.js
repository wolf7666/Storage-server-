'use strict';

/**
 * Confined filesystem layer — the only way an agent touches disk.
 *
 * Three rules, enforced in one place:
 *   1. every path resolves inside `workspaceRoot` (realpath-checked, so symlinks
 *      cannot be used as an escape hatch);
 *   2. secrets and git internals are invisible, whatever the configured root is;
 *   3. writes are atomic and text-only, so an agent can never leave a half-saved
 *      file or silently corrupt a binary asset.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** Never readable or writable, matched against the path or its basename. */
const HARD_DENY = [
  '.env', '.env.*', '*_rsa', '*_ed25519', '*.pem', '*.key', '*.p12', '*.pfx',
  'id_dsa', '.netrc', '.npmrc', '.yarnrc.yml', '*.kdbx', 'shadow', 'gateway-credentials.json',
];
const HARD_DENY_DIRS = ['.git', '.ssh', 'node_modules', '.venv', '__pycache__'];

function globToRegex(glob) {
  return new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '\u0001')
        .replace(/\*\*/g, '\u0002')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\u0001/g, '(?:.*/)?')
        .replace(/\u0002/g, '.*') +
      '$',
    'i',
  );
}

/** 'src/*.ts' matches a path, '*.ts' matches a basename — what an agent expects. */
function matchGlob(rel, glob) {
  const rx = globToRegex(glob);
  if (glob.includes('/')) return rx.test(rel);
  return rx.test(rel.split('/').pop() || rel);
}

function matchesDeny(rel, extraPatterns) {
  const segments = rel.split('/');
  if (segments.some((seg) => HARD_DENY_DIRS.includes(seg))) return `protected directory: ${segments.find((s) => HARD_DENY_DIRS.includes(s))}/`;
  const patterns = [...HARD_DENY, ...extraPatterns];
  for (const g of patterns) {
    if (g.includes('/')) {
      if (globToRegex(g).test(rel)) return g;
      continue;
    }
    if (segments.some((seg) => globToRegex(g).test(seg))) return g;
  }
  return null;
}

class Workspace {
  constructor({ root, denyGlobs = [], maxFileBytes = 16 * 1024 * 1024 }) {
    this.root = path.resolve(root);
    this.realRoot = (() => {
      try {
        return fs.realpathSync(this.root);
      } catch {
        return this.root;
      }
    })();
    this.denyGlobs = denyGlobs;
    this.maxFileBytes = maxFileBytes;
  }

  /**
   * Map an agent path to a real one. Accepts '/', './x', 'src/x.js' and an absolute
   * path only if it already lives inside the workspace.
   * @returns {{rel:string, abs:string}|{error:string}}
   */
  resolve(rawPath = '/') {
    const given = String(rawPath ?? '').trim();
    if (!given) return { error: 'path is required' };
    if (given.includes('\u0000')) return { error: 'path contains NUL' };

    let cleaned = given;
    if (given === '/' || given === '//') cleaned = ''; // the workspace root itself
    else if (given.startsWith('/')) {
      // An absolute path is fine only if it already lives inside the workspace;
      // silently re-basing it would let an agent write to a different file than it asked for.
      const wanted = path.resolve(given);
      const relWanted = path.relative(this.realRoot, wanted);
      if (relWanted !== '' && !relWanted.startsWith('..') && !path.isAbsolute(relWanted)) cleaned = relWanted;
      else if (wanted !== this.realRoot) return { error: `absolute path ${given} is outside the workspace root ${this.root}` };
      else cleaned = '';
    } else {
      cleaned = given;
    }
    const abs = path.resolve(this.root, cleaned || '.');
    const rel = path.relative(this.root, abs).split(path.sep).join('/') || '.';

    if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return { error: `path escapes the workspace root (allowed: ${this.relativeHint(given)})` };
    }
    const hit = matchesDeny(rel, this.denyGlobs);
    if (hit) return { error: `path is protected (${hit})` };

    // A link inside the workspace may point outside it — check the target too.
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) return { error: 'symlinks are not followed' };
    } catch {
      /* not created yet */
    }
    try {
      const real = fs.realpathSync(abs);
      const relReal = path.relative(this.realRoot, real);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) return { error: 'path resolves outside the workspace root' };
    } catch {
      /* does not exist yet: the write will create it under abs, which is inside */
    }
    return { rel, abs };
  }

  relativeHint(given) {
    try {
      const real = fs.realpathSync(path.dirname(path.resolve(this.root, given.replace(/^\/+/, ''))));
      return path.relative(this.realRoot, real) || '.';
    } catch {
      return '.';
    }
  }

  #deny(rel) {
    return matchesDeny(rel, this.denyGlobs);
  }

  list(rawPath = '/', { recursive = false, depth = 3, limit = 800, glob = '' } = {}) {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    let st;
    try {
      st = fs.statSync(target.abs);
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    if (!st.isDirectory()) return { error: `not a directory: ${target.rel}` };
    const matcher = glob ? globToRegex(glob) : null;
    const items = [];
    const walk = (dir, prefix, remaining) => {
      if (items.length >= limit) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (items.length >= limit) return;
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (matchesDeny(rel, this.denyGlobs)) continue;
        const full = path.join(dir, entry.name);
        const isDir = entry.isDirectory();
        let stat = null;
        try {
          if (!entry.isSymbolicLink()) stat = fs.statSync(full);
        } catch {
          /* raced */
        }
        if (!isDir && matcher && !matchGlob(rel, glob)) continue;
        items.push({
          path: rel,
          kind: isDir ? 'dir' : entry.isSymbolicLink() ? 'link' : 'file',
          size: stat ? stat.size : 0,
          mtime: stat ? new Date(stat.mtimeMs).toISOString() : null,
        });
        if (recursive && isDir && remaining > 1) walk(full, rel, remaining - 1);
      }
    };
    walk(target.abs, target.rel === '.' ? '' : target.rel, Math.max(1, Math.min(9, Number(depth) || 3)));
    return { path: target.rel, count: items.length, truncated: items.length >= limit, items };
  }

  read(rawPath = '/', { offset = 0, limit = 400, encoding = 'utf8' } = {}) {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    let st;
    try {
      st = fs.statSync(target.abs);
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    if (st.isDirectory()) return { error: `${target.rel} is a directory — use fs_list` };
    if (st.size > this.maxFileBytes) {
      return { error: `file too large to read (${st.size} bytes > ${this.maxFileBytes})` };
    }
    const buf = fs.readFileSync(target.abs);
    if (looksBinary(buf)) {
      return { binary: true, path: target.rel, size: st.size, sha256: sha(buf), note: 'binary content; use exec (base64) or file_link' };
    }
    const text = buf.toString(encoding === 'base64' ? 'base64' : 'utf8');
    if (encoding === 'base64') return { path: target.rel, size: st.size, encoding: 'base64', content: text };
    const lines = text.split('\n');
    const from = Math.max(0, Number(offset) || 0);
    const take = Math.min(Math.max(1, Number(limit) || 400), 20000);
    const slice = lines.slice(from, from + take);
    return {
      path: target.rel,
      size: st.size,
      mtime: new Date(st.mtimeMs).toISOString(),
      sha256: sha(buf),
      totalLines: lines.length,
      fromLine: from + 1,
      toLine: Math.min(lines.length, from + take),
      truncated: from + take < lines.length,
      content: slice.join('\n'),
    };
  }

  stat(rawPath = '/') {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    try {
      const st = fs.statSync(target.abs);
      return {
        path: target.rel,
        kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other',
        size: st.size,
        mode: (st.mode & 0o777).toString(8),
        mtime: new Date(st.mtimeMs).toISOString(),
      };
    } catch {
      return { error: `not found: ${target.rel}` };
    }
  }

  /** Create/replace/append. `ifSha256` gives optimistic concurrency for agents. */
  write(rawPath = '/', content = '', { mode = 'overwrite', ifSha256 = '' } = {}) {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    if (typeof content !== 'string') return { error: 'content must be a string' };
    const buf = Buffer.from(content, 'utf8');
    if (buf.length > this.maxFileBytes) {
      return { error: `payload too large (${buf.length} bytes > ${this.maxFileBytes})` };
    }

    let existing = null;
    try {
      existing = fs.readFileSync(target.abs);
    } catch {
      /* new file */
    }
    if (existing && looksBinary(existing)) return { error: `${target.rel} is binary; refusing to write text over it` };
    if (existing && ifSha256 && sha(existing) !== ifSha256) {
      return { error: `file changed since you read it (sha ${sha(existing).slice(0, 12)} != ${String(ifSha256).slice(0, 12)}); re-read and retry` };
    }

    fs.mkdirSync(path.dirname(target.abs), { recursive: true });
    const next = mode === 'append' && existing ? Buffer.concat([existing, buf]) : buf;
    const tmp = `${target.abs}.gw-${process.pid}-${Date.now()}.tmp`;
    fs.writeFileSync(tmp, next, { mode: existing ? undefined : 0o644 });
    fs.renameSync(tmp, target.abs);
    return { path: target.rel, bytes: next.length, created: !existing, mode, sha256: sha(next) };
  }

  /** Exact-substring edit; refuses ambiguous matches so renames cannot half-apply. */
  edit(rawPath = '/', { find = '', replace = '', all = false } = {}) {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    if (!find) return { error: 'find must not be empty' };
    if (find.length > this.maxFileBytes || replace.length > this.maxFileBytes) return { error: 'find/replace too large' };
    let before;
    try {
      before = fs.readFileSync(target.abs, 'utf8');
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    const count = before.split(find).length - 1;
    if (count === 0) return { error: `no match in ${target.rel}` };
    if (count > 1 && !all) return { error: `find matched ${count} places in ${target.rel}; make it unique or pass all=true` };
    const after = all ? before.split(find).join(replace) : before.replace(find, () => replace);
    const buf = Buffer.from(after, 'utf8');
    if (buf.length > this.maxFileBytes) return { error: 'result too large' };
    const tmp = `${target.abs}.gw-edit.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target.abs);
    return { path: target.rel, replacements: all ? count : 1, bytesBefore: Buffer.byteLength(before), bytesAfter: buf.length, sha256: sha(buf) };
  }

  mkdir(rawPath = '/') {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    fs.mkdirSync(target.abs, { recursive: true });
    return { path: target.rel, created: true };
  }

  remove(rawPath = '/', { recursive = false } = {}) {
    const target = this.resolve(rawPath);
    if (target.error) return { error: target.error };
    if (target.rel === '.' || target.rel === '') return { error: 'refusing to delete the workspace root' };
    let st;
    try {
      st = fs.lstatSync(target.abs);
    } catch {
      return { error: `not found: ${target.rel}` };
    }
    if (st.isDirectory() && !recursive) return { error: `${target.rel} is a directory; pass recursive=true` };
    if (st.isDirectory() && recursive) {
      const inside = fs.readdirSync(target.abs);
      if (inside.length > 5000) return { error: `${target.rel} holds ${inside.length} entries; delete in smaller batches` };
      fs.rmSync(target.abs, { recursive: true, force: true });
      return { path: target.rel, deleted: true, recursive: true };
    }
    fs.unlinkSync(target.abs);
    return { path: target.rel, deleted: true };
  }

  move(from = '/', to = '/') {
    const a = this.resolve(from);
    if (a.error) return { error: `source: ${a.error}` };
    const b = this.resolve(to);
    if (b.error) return { error: `destination: ${b.error}` };
    if (!fs.existsSync(a.abs)) return { error: `not found: ${a.rel}` };
    fs.mkdirSync(path.dirname(b.abs), { recursive: true });
    fs.renameSync(a.abs, b.abs);
    return { from: a.rel, to: b.rel, moved: true };
  }

  /** Line-oriented search, so an agent can grep without a shell. */
  search({ glob = '', pattern = '', path: rawPath = '/', ignoreCase = false, maxResults = 120 } = {}) {
    if (!pattern) return { error: 'pattern is required' };
    let re;
    try {
      re = new RegExp(pattern, ignoreCase ? 'i' : '');
    } catch (err) {
      return { error: `invalid regex: ${err.message}` };
    }
    const start = this.resolve(rawPath || '/');
    if (start.error) return { error: start.error };
    const matcher = glob ? globToRegex(glob) : null;
    const results = [];
    const queue = [start.abs];
    const base = start.rel === '.' ? '' : `${start.rel}/`;
    let scanned = 0;
    while (queue.length && results.length < maxResults && scanned < 6000) {
      const dir = queue.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const rel = `${base}${path.relative(start.abs, full).split(path.sep).join('/')}`.replace(/^\/+/, '');
        if (matchesDeny(rel, this.denyGlobs)) continue;
        if (entry.isDirectory()) {
          queue.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        if (matcher && !matchGlob(rel, glob)) continue;
        scanned += 1;
        let buf;
        try {
          buf = fs.readFileSync(full);
        } catch {
          continue;
        }
        if (buf.length > 2 * 1024 * 1024 || looksBinary(buf)) continue;
        const lines = buf.toString('utf8').split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          if (re.test(lines[i])) {
            results.push({ path: rel, line: i + 1, text: lines[i].slice(0, 400) });
            if (results.length >= maxResults) break;
          }
        }
        if (results.length >= maxResults) break;
      }
    }
    return { pattern, scanned, count: results.length, truncated: results.length >= maxResults, results };
  }
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function looksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i += 1) if (buf[i] === 0) return true;
  return false;
}

module.exports = { Workspace, HARD_DENY, HARD_DENY_DIRS, matchesDeny, globToRegex, sha, looksBinary };
