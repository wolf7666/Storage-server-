'use strict';

/**
 * Agent credentials.
 *
 * A credential is a bearer token plus a scope set. Tokens are stored **hashed**
 * (SHA-256) so reading gateway-credentials.json off a compromised box does not hand
 * over a working key; the plaintext exists only in the response that created it.
 * Losing a token is not a dead end — `nsnode token add` mints another over SSH.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const TOKEN_BYTES = 32;
const SCHEME = 'sha256';

function newToken() {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash(SCHEME).update(String(token), 'utf8').digest('hex');
}

function preview(token) {
  const s = String(token);
  return `${s.slice(0, 6)}…${s.slice(-4)}`;
}

function sameHex(a, b) {
  const bufA = Buffer.from(String(a || ''), 'hex');
  const bufB = Buffer.from(String(b || ''), 'hex');
  if (bufA.length !== bufB.length || !bufA.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function emptyDoc() {
  return { version: 1, scheme: SCHEME, credentials: [] };
}

class CredentialStore {
  constructor(config, { log } = {}) {
    this.file = config.credentialsFile;
    this.config = config;
    this.log = log || (() => {});
    this.doc = emptyDoc();
    this.dirty = false;
    this.envCredential = null;
    this.load();
    this.#fromEnv();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw.credentials)) {
        this.doc = { version: raw.version || 1, scheme: raw.scheme || SCHEME, credentials: raw.credentials };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') this.log('warn', `credentials file unreadable (${err.message}); starting empty`);
      this.doc = emptyDoc();
    }
    // Drop anything structurally invalid instead of trusting it later.
    this.doc.credentials = this.doc.credentials.filter(
      (c) => c && typeof c.hash === 'string' && /^[0-9a-f]{64}$/.test(c.hash) && Array.isArray(c.scopes),
    );
  }

  /** GATEWAY_TOKEN is a persisted-free credential for containers that inject secrets. */
  #fromEnv() {
    const token = String(process.env.GATEWAY_TOKEN || this.config.gatewayToken || '').trim();
    if (!token) return;
    const { parseScopes, DEFAULT_SCOPES } = require('./config');
    this.envCredential = {
      id: 'env',
      label: 'env:GATEWAY_TOKEN',
      scopes: parseScopes(process.env.GATEWAY_SCOPES, DEFAULT_SCOPES),
      hash: hashToken(token),
      env: true,
    };
  }

  save() {
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.doc, null, 2) + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(tmp, 0o600);
    } catch {
      /* platform without chmod */
    }
    fs.renameSync(tmp, this.file); // atomic: a crash cannot truncate the credential store
    this.dirty = false;
  }

  /** Create a token on first run so install can print it once. */
  bootstrap() {
    if (this.doc.credentials.length || this.envCredential) return { created: false };
    if (this.config.bootstrapDisabled) return { created: false, skipped: 'GATEWAY_NO_BOOTSTRAP=1' };
    const issued = this.create({ label: 'bootstrap', scopes: this.config.bootstrapScopes });
    return { created: true, token: issued.token, credential: issued.credential };
  }

  /**
   * Notice edits made by `nsnode token ...` in another process, so minting or revoking
   * a token over SSH takes effect on the next request instead of after a restart.
   */
  refreshIfChanged(force = false) {
    const now = Date.now();
    if (!force && now - (this._checkedAt || 0) < 1000) return false;
    this._checkedAt = now;
    let mtime = 0;
    try {
      mtime = fs.statSync(this.file).mtimeMs;
    } catch {
      mtime = 0;
    }
    if (mtime === this._mtime) return false;
    this._mtime = mtime;
    if (this.dirty && !force) return false; // our own pending counters win over a reload
    const before = JSON.stringify(this.doc);
    this.load();
    return before !== JSON.stringify(this.doc);
  }

  create({ label = 'agent', scopes = this.config.bootstrapScopes, note = '' } = {}) {
    const { parseScopes } = require('./config');
    const list = Array.isArray(scopes) ? scopes : parseScopes(scopes, null);
    const token = newToken();
    const record = {
      id: crypto.randomBytes(6).toString('hex'),
      label: String(label).slice(0, 60) || 'agent',
      note: String(note).slice(0, 160),
      scopes: [...new Set(list.filter((sc) => this.config.scopes.includes(sc)))],
      hash: hashToken(token),
      preview: preview(token),
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
      uses: 0,
    };
    if (!record.scopes.length) record.scopes = ['read'];
    this.doc.credentials.push(record);
    this.save();
    return { token, credential: record };
  }

  revoke(id) {
    const before = this.doc.credentials.length;
    this.doc.credentials = this.doc.credentials.filter((c) => c.id !== id);
    if (this.doc.credentials.length === before) return false;
    this.save();
    return true;
  }

  /** Replace a credential's token in place (same id/label/scopes, new secret). */
  rotate(id) {
    const rec = this.doc.credentials.find((c) => c.id === id);
    if (!rec) return null;
    const token = newToken();
    rec.hash = hashToken(token);
    rec.preview = preview(token);
    rec.createdAt = new Date().toISOString();
    rec.uses = 0;
    rec.lastUsedAt = null;
    this.save();
    return { token, credential: rec };
  }

  rename(id, label) {
    const rec = this.doc.credentials.find((c) => c.id === id);
    if (!rec) return false;
    rec.label = String(label).slice(0, 60);
    this.save();
    return true;
  }

  list() {
    return [
      ...(this.envCredential
        ? [{ ...this.envCredential, preview: preview(this.envCredential.hash), source: 'env' }]
        : []),
      ...this.doc.credentials,
    ].map(({ hash, ...safe }) => safe);
  }

  /** Resolve a bearer token to its credential record, or null. */
  verify(token) {
    const candidate = String(token || '').trim();
    if (!candidate || candidate.length < 16) return null;
    this.refreshIfChanged();
    const hash = hashToken(candidate);
    if (this.envCredential && sameHex(hash, this.envCredential.hash)) return this.envCredential;
    for (const record of this.doc.credentials) {
      if (sameHex(hash, record.hash)) {
        record.lastUsedAt = new Date().toISOString();
        record.uses = (record.uses || 0) + 1;
        this.dirty = true;
        return record;
      }
    }
    return null;
  }

  /** Persist lastUsed/uses counters at most once a minute. */
  flushIfDirty() {
    if (!this.dirty) return false;
    this.save();
    return true;
  }
}

module.exports = { CredentialStore, newToken, hashToken, preview, SCHEME };
