'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { startServer } = require('../server');
const { selectQualityLadder } = require('../src/processor');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nsnode-test-'));
}

// Keep the suite hermetic. loadConfig() reads the repo's .env and only fills
// process.env keys that are still unset, so a developer's local .env (an
// ALLOW_OPEN_PANEL=1 preview toggle, a stray PANEL_PASSWORD, a different
// DATA_DIR) would otherwise silently change test outcomes. Pinning the knobs
// here makes the .env loader skip them; per-test startServer() overrides still
// win because they are applied after process.env.
for (const key of [
  'ALLOW_OPEN_PANEL', 'PANEL_PASSWORD', 'API_KEY', 'HMAC_SECRET',
  'DATA_DIR', 'ENABLE_HLS', 'SIGN_TTL_SEC', 'MAX_CONCURRENT_JOBS', 'FFMPEG_BIN', 'FFPROBE_BIN',
  'DISK_QUOTA_GB',
]) {
  if (!(key in process.env)) process.env[key] = '';
}

test('Bunny-like REST, TUS upload, signed Range 206 streaming, and embed player work end-to-end', async () => {
  const dataDir = makeTempDir();
  const apiKey = 'test-api-key-123';
  const hmacSecret = 'test-hmac-secret-456';
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: apiKey,
    HMAC_SECRET: hmacSecret,
    DATA_DIR: dataDir,
    FFMPEG_BIN: 'nonexistent-ffmpeg-binary',
    FFPROBE_BIN: 'nonexistent-ffprobe-binary',
  });

  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. Auth required for /api/videos
    const unauth = await fetch(`${base}/api/videos`);
    assert.equal(unauth.status, 401);

    // 2. Health & Stats
    const health = await (await fetch(`${base}/api/health`, { headers: { 'X-Api-Key': apiKey } })).json();
    assert.equal(health.ok, true);
    assert.ok(health.disk.totalBytes > 0);

    // 3. TUS 2-chunk resumable upload
    const payload = crypto.randomBytes(16 * 1024);
    const titleB64 = Buffer.from('Test Bunny Clip').toString('base64');
    const createTus = await fetch(`${base}/tus`, {
      method: 'POST',
      headers: {
        AccessKey: apiKey,
        'Tus-Resumable': '1.0.0',
        'Upload-Length': String(payload.length),
        'Upload-Metadata': `title ${titleB64}`,
      },
    });
    assert.equal(createTus.status, 201);
    const tusLoc = new URL(createTus.headers.get('location')).pathname;

    // Chunk 1
    const p1 = await fetch(`${base}${tusLoc}`, {
      method: 'PATCH',
      headers: {
        AccessKey: apiKey,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '0',
        'Content-Type': 'application/offset+octet-stream',
      },
      body: payload.subarray(0, 8192),
    });
    assert.equal(p1.status, 204);
    assert.equal(p1.headers.get('upload-offset'), '8192');

    // HEAD resume check
    const headRes = await fetch(`${base}${tusLoc}`, {
      method: 'HEAD',
      headers: { AccessKey: apiKey, 'Tus-Resumable': '1.0.0' },
    });
    assert.equal(headRes.headers.get('upload-offset'), '8192');

    // Chunk 2
    const p2 = await fetch(`${base}${tusLoc}`, {
      method: 'PATCH',
      headers: {
        AccessKey: apiKey,
        'Tus-Resumable': '1.0.0',
        'Upload-Offset': '8192',
        'Content-Type': 'application/offset+octet-stream',
      },
      body: payload.subarray(8192),
    });
    assert.equal(p2.status, 204);

    // List videos & fetch signed URLs
    const list = await (await fetch(`${base}/api/videos`, { headers: { Authorization: `Bearer ${apiKey}` } })).json();
    assert.equal(list.total, 1);
    const vid = list.items[0];
    assert.equal(vid.title, 'Test Bunny Clip');
    assert.equal(vid.status, 'ready');
    assert.equal(vid.size, payload.length);
    assert.ok(vid.urls.streamUrl && vid.urls.playUrl && vid.urls.pullUrl);

    // 4. Hotlink protection: unsigned /stream/:id -> 403
    const unsigned = await fetch(`${base}/stream/${vid.id}`);
    assert.equal(unsigned.status, 403);

    // Tampered token -> 403
    const tampered = await fetch(vid.urls.streamUrl.replace(/token=[^&]+/, 'token=aaaaaaaaaaaaaaaaaaaaaaaa'));
    assert.equal(tampered.status, 403);

    // 5. Valid signed Range 206 partial content
    const rangeRes = await fetch(vid.urls.streamUrl, { headers: { Range: 'bytes=0-1023' } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-1023/${payload.length}`);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(rangeBuf, payload.subarray(0, 1024));

    // 5b. Views, bandwidth stats, file explorer, and live logs
    const statsRes = await (await fetch(`${base}/api/stats`, { headers: { 'X-Api-Key': apiKey } })).json();
    assert.equal(statsRes.views.totalViews, 1);
    assert.equal(statsRes.views.totalBytesServed, 1024);
    assert.equal(statsRes.views.daily.length, 14);

    const filesRes = await (await fetch(`${base}/api/files`, { headers: { 'X-Api-Key': apiKey } })).json();
    assert.ok(filesRes.items.some((f) => f.folder === 'videos' && f.videoId === vid.id));

    const logsRes = await (await fetch(`${base}/api/logs`, { headers: { 'X-Api-Key': apiKey } })).json();
    assert.ok(logsRes.items.some((l) => l.category === 'stream'));
    assert.ok(logsRes.items.some((l) => l.category === 'auth'));

    // 6. Embed player (/play/:id)
    const playRes = await fetch(vid.urls.playUrl);
    assert.equal(playRes.status, 200);
    const playHtml = await playRes.text();
    assert.match(playHtml, /Test Bunny Clip/);
    assert.match(playHtml, /controlsList="nodownload"/);

    // 7. Delete video removes files
    const delRes = await fetch(`${base}/api/videos/${vid.id}`, {
      method: 'DELETE',
      headers: { 'X-Api-Key': apiKey },
    });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${base}/api/videos/${vid.id}`, { headers: { 'X-Api-Key': apiKey } });
    assert.equal(afterDel.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('POST /api/ingest downloads direct media with headers, and /api/transfer/pull migrates with SHA-256 verification', async () => {
  const dirA = makeTempDir();
  const dirB = makeTempDir();
  const mockMedia = crypto.randomBytes(32 * 1024);

  // Mock origin media host checking Referer header
  const originSrv = http.createServer((req, res) => {
    if (req.url === '/clip.mp4') {
      if (req.headers.referer !== 'https://player.example/') {
        res.writeHead(403);
        return res.end('Bad referer');
      }
      res.writeHead(200, { 'content-type': 'video/mp4', 'content-length': String(mockMedia.length) });
      return res.end(mockMedia);
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => originSrv.listen(0, '127.0.0.1', r));
  const originPort = originSrv.address().port;

  const nodeA = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'key-a',
    HMAC_SECRET: 'sec-a',
    DATA_DIR: dirA,
    FFMPEG_BIN: 'nonexistent-ffmpeg',
    FFPROBE_BIN: 'nonexistent-ffprobe',
  });
  const nodeB = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'key-b',
    HMAC_SECRET: 'sec-b',
    DATA_DIR: dirB,
    FFMPEG_BIN: 'nonexistent-ffmpeg',
    FFPROBE_BIN: 'nonexistent-ffprobe',
  });
  await Promise.all([
    new Promise((r) => nodeA.server.once('listening', r)),
    new Promise((r) => nodeB.server.once('listening', r)),
  ]);

  const baseA = `http://127.0.0.1:${nodeA.server.address().port}`;
  const baseB = `http://127.0.0.1:${nodeB.server.address().port}`;

  try {
    // 1. Ingest into Node A
    const ing = await (await fetch(`${baseA}/api/ingest`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'key-a', 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'vid_ingest_001',
        title: 'Referer Protected Clip',
        url: `http://127.0.0.1:${originPort}/clip.mp4`,
        headers: { referer: 'https://player.example/' },
      }),
    })).json();
    assert.equal(ing.ok, true);

    let job;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const jr = await (await fetch(`${baseA}/api/jobs/${ing.jobId}`, { headers: { 'X-Api-Key': 'key-a' } })).json();
      job = jr.job;
      if (job.status === 'completed' || job.status === 'failed') break;
    }
    assert.equal(job.status, 'completed', job.error || '');

    const signA = await (await fetch(`${baseA}/api/videos/vid_ingest_001/sign`, { headers: { 'X-Api-Key': 'key-a' } })).json();

    // 2. Pull transfer from Node A -> Node B with SHA-256 verification
    const xfer = await (await fetch(`${baseB}/api/transfer/pull`, {
      method: 'POST',
      headers: { 'X-Api-Key': 'key-b', 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [{
          id: 'vid_ingest_001',
          title: 'Referer Protected Clip',
          pullUrl: signA.pullUrl,
          expectedSize: job.video.size,
          expectedSha256: job.video.sha256,
        }],
      }),
    })).json();
    assert.equal(xfer.ok, true);

    let xJob;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const xr = await (await fetch(`${baseB}/api/transfer/${xfer.jobId}`, { headers: { 'X-Api-Key': 'key-b' } })).json();
      xJob = xr.job;
      if (xJob.status === 'completed') break;
    }
    assert.equal(xJob.completed, 1);
    assert.equal(xJob.failed, 0);

    // Node B streams the exact copied bytes
    const signB = await (await fetch(`${baseB}/api/videos/vid_ingest_001/sign`, { headers: { 'X-Api-Key': 'key-b' } })).json();
    const got = Buffer.from(await (await fetch(signB.streamUrl)).arrayBuffer());
    assert.deepEqual(got, mockMedia);
  } finally {
    originSrv.closeAllConnections?.();
    nodeA.server.closeAllConnections?.();
    nodeB.server.closeAllConnections?.();
    await Promise.all([
      new Promise((r) => originSrv.close(r)),
      new Promise((r) => nodeA.server.close(r)),
      new Promise((r) => nodeB.server.close(r)),
    ]);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('Panel session & API Key generator (/api/keys) create, authenticate, and revoke keys for /Napi', async () => {
  const dataDir = makeTempDir();
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'primary-key-000',
    HMAC_SECRET: 'hmac-sec-000',
    PANEL_PASSWORD: 'admin-pass-xyz',
    DATA_DIR: dataDir,
  });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Panel session requires login when PANEL_PASSWORD is set
    const s1 = await (await fetch(`${base}/api/panel/session`)).json();
    assert.equal(s1.needsLogin, true);
    assert.equal(s1.authenticated, false);

    // 2. Wrong password rejected
    const badLogin = await fetch(`${base}/api/panel/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    assert.equal(badLogin.status, 401);

    // 3. Valid password issues ns_panel_session cookie
    const okLogin = await fetch(`${base}/api/panel/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'admin-pass-xyz' }),
    });
    assert.equal(okLogin.status, 200);
    const cookie = okLogin.headers.get('set-cookie').split(';')[0];

    // 4. Panel cookie can list & generate API keys without manually supplying API_KEY
    const list1 = await (await fetch(`${base}/api/keys`, { headers: { cookie } })).json();
    assert.equal(list1.items.length, 1);
    assert.match(list1.items[0].napiCommand, /^\/Napi 127\.0\.0\.1:\d+ primary-key-000$/);

    const created = await (await fetch(`${base}/api/keys`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Altare Bot' }),
    })).json();
    assert.equal(created.ok, true);
    assert.ok(created.key.key.length >= 32);

    // 5. Generated key works as X-Api-Key
    const healthWithNewKey = await fetch(`${base}/api/stats`, { headers: { 'X-Api-Key': created.key.key } });
    assert.equal(healthWithNewKey.status, 200);

    // 6. Revoke generated key -> 401 afterwards
    const rev = await fetch(`${base}/api/keys?id=${created.key.id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal(rev.status, 200);
    const afterRevoke = await fetch(`${base}/api/stats`, { headers: { 'X-Api-Key': created.key.key } });
    assert.equal(afterRevoke.status, 401);
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Multi-quality ladder, ?quality= MP4 streaming, nested signed ABR HLS, and /play quality selector work', async () => {
  // 1. Ladder caps above sourceHeight without upscaling
  const ladder = selectQualityLadder(['1080p', '720p', '480p', '360p'], 720);
  assert.deepEqual(ladder.map((l) => l.label), ['360p', '480p', '720p']);

  const dataDir = makeTempDir();
  const apiKey = 'mq-key-123';
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: apiKey,
    HMAC_SECRET: 'mq-hmac-456',
    DATA_DIR: dataDir,
    FFMPEG_BIN: 'nonexistent-ffmpeg',
    FFPROBE_BIN: 'nonexistent-ffprobe',
  });
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // Upload original clip
    const origBytes = Buffer.from('original-mp4-data-123456');
    const cr = await (await fetch(`${base}/api/videos`, {
      method: 'POST',
      headers: { 'X-Api-Key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'vid_multiqual_1', title: 'Multi Quality Demo' }),
    })).json();
    assert.equal(cr.ok, true);

    await fetch(`${base}/api/videos/vid_multiqual_1/upload`, {
      method: 'PUT',
      headers: { 'X-Api-Key': apiKey },
      body: origBytes,
    });

    // Simulate transcoded quality MP4s + nested ABR HLS playlists on disk
    const bytes360 = Buffer.from('360p-encoded-mp4-bytes');
    const bytes720 = Buffer.from('720p-encoded-mp4-bytes');
    fs.writeFileSync(path.join(dataDir, 'videos', 'vid_multiqual_1_360p.mp4'), bytes360);
    fs.writeFileSync(path.join(dataDir, 'videos', 'vid_multiqual_1_720p.mp4'), bytes720);
    fs.mkdirSync(path.join(dataDir, 'hls', 'vid_multiqual_1', '360p'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'hls', 'vid_multiqual_1', 'playlist.m3u8'), '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=850000,RESOLUTION=640x360\n360p/index.m3u8\n');
    fs.writeFileSync(path.join(dataDir, 'hls', 'vid_multiqual_1', '360p', 'index.m3u8'), '#EXTM3U\n#EXTINF:6.0,\nseg_0000.ts\n');
    fs.writeFileSync(path.join(dataDir, 'hls', 'vid_multiqual_1', '360p', 'seg_0000.ts'), Buffer.from('ts-packet'));

    // Trigger POST /api/videos/:id/encode (returns 202 and fails gracefully when ffmpeg is missing)
    const encRes = await fetch(`${base}/api/videos/vid_multiqual_1/encode`, {
      method: 'POST',
      headers: { 'X-Api-Key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ qualities: ['360p', '720p'], hls: true }),
    });
    assert.equal(encRes.status, 202);
    const encJson = await encRes.json();
    let encJob;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 30));
      encJob = (await (await fetch(`${base}/api/jobs/${encJson.jobId}`, { headers: { 'X-Api-Key': apiKey } })).json()).job;
      if (encJob.status === 'failed' || encJob.status === 'completed') break;
    }
    assert.equal(encJob.status, 'failed');
    assert.match(encJob.error, /ffmpeg binary not found/);

    // Signed ?quality=360p & ?quality=720p stream endpoints serve exact quality files
    const sign = await (await fetch(`${base}/api/videos/vid_multiqual_1/sign`, { headers: { 'X-Api-Key': apiKey } })).json();
    const u360 = new URL(sign.streamUrl);
    u360.searchParams.set('quality', '360p');
    const got360 = Buffer.from(await (await fetch(u360.toString())).arrayBuffer());
    assert.deepEqual(got360, bytes360);

    const u720 = new URL(sign.streamUrl);
    u720.searchParams.set('quality', '720p');
    const got720 = Buffer.from(await (await fetch(u720.toString())).arrayBuffer());
    assert.deepEqual(got720, bytes720);

    // Nested signed ABR HLS playlist rewrites variant & segment tokens
    const token = u360.searchParams.get('token');
    const expires = u360.searchParams.get('expires');
    const masterText = await (await fetch(`${base}/hls/vid_multiqual_1/playlist.m3u8?token=${token}&expires=${expires}`)).text();
    assert.match(masterText, /360p\/index\.m3u8\?token=/);
    const varText = await (await fetch(`${base}/hls/vid_multiqual_1/360p/index.m3u8?token=${token}&expires=${expires}`)).text();
    assert.match(varText, /seg_0000\.ts\?token=/);
    const tsBuf = Buffer.from(await (await fetch(`${base}/hls/vid_multiqual_1/360p/seg_0000.ts?token=${token}&expires=${expires}`)).arrayBuffer());
    assert.deepEqual(tsBuf, Buffer.from('ts-packet'));
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ── Panel security: fail-closed default, no secret leak, brute-force throttle ──

function externalIpv4() {
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('127.')) return a.address;
    }
  }
  return null;
}

async function listen(server) {
  await new Promise((r) => server.once('listening', r));
  return server.address().port;
}

test('Panel with no PANEL_PASSWORD is refused to remote clients but still auto-unlocks on loopback', async (t) => {
  const ext = externalIpv4();
  const dataDir = makeTempDir();
  const { server } = startServer({
    HOST: '0.0.0.0',
    PORT: '0',
    API_KEY: 'sec-primary-key',
    HMAC_SECRET: 'sec-hmac-never-leaks',
    PANEL_PASSWORD: '',
    ALLOW_OPEN_PANEL: '0',
    DATA_DIR: dataDir,
  });
  const port = await listen(server);
  const remote = `http://${ext || '169.254.0.1'}:${port}`;
  const local = `http://127.0.0.1:${port}`;

  try {
    if (!ext) {
      t.skip('no non-loopback interface available to simulate a remote client');
    } else {
      // 1. A remote caller must not be treated as an authenticated panel operator.
      const sess = await (await fetch(`${remote}/api/panel/session`)).json();
      assert.equal(sess.authenticated, false, 'remote must not be auto-authenticated');
      assert.equal(sess.needsLogin, true, 'remote must be told to log in');

      // 2. Logging in is refused outright — there is no password to guess.
      for (const guess of ['', 'admin', 'password', 'nsnode', 'test', 'sec-primary-key']) {
        const r = await fetch(`${remote}/api/panel/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: guess }),
        });
        assert.equal(r.status, 403, `remote login with "${guess}" must be 403, got ${r.status}`);
      }

      // 3. The public dashboard shell must not hand out a usable session cookie.
      const home = await fetch(`${remote}/`);
      assert.equal(home.status, 200, 'shell is still served so the operator sees the lock message');
      assert.equal(home.headers.get('set-cookie'), null, 'shell must not set ns_panel_session for remote clients');

      // 4. That cookie-free shell cannot then read admin data.
      const videos = await fetch(`${remote}/api/videos`);
      assert.equal(videos.status, 401);
    }

    // 5. Loopback ergonomics are preserved (local dev / preview still work).
    const localSess = await (await fetch(`${local}/api/panel/session`)).json();
    assert.equal(localSess.authenticated, true, 'loopback stays unlocked with no password set');
    assert.equal(localSess.needsLogin, false);
    // Node's fetch has no cookie jar, so replay the session token the way the panel does.
    assert.ok(localSess.panelToken, 'loopback session should issue a panel token');
    const localKeys = await fetch(`${local}/api/keys`, { headers: { 'X-Panel-Token': localSess.panelToken } });
    assert.equal(localKeys.status, 200, 'loopback panel can still list keys');
  } finally {
    server.close();
  }
});

test('ALLOW_OPEN_PANEL=1 opts back into an unauthenticated remote panel', async (t) => {
  const ext = externalIpv4();
  if (!ext) return t.skip('no non-loopback interface available');
  const { server } = startServer({
    HOST: '0.0.0.0',
    PORT: '0',
    API_KEY: 'open-panel-key',
    HMAC_SECRET: 'open-hmac',
    PANEL_PASSWORD: '',
    ALLOW_OPEN_PANEL: '1',
    DATA_DIR: makeTempDir(),
  });
  const port = await listen(server);
  try {
    const sess = await (await fetch(`http://${ext}:${port}/api/panel/session`)).json();
    assert.equal(sess.authenticated, true, 'explicit opt-in must allow remote panel access');
    const keys = await fetch(`http://${ext}:${port}/api/keys`, { headers: { 'X-Panel-Token': sess.panelToken } });
    assert.equal(keys.status, 200);
  } finally {
    server.close();
  }
});

// statfs() and os.totalmem() describe the HOST when the process runs in a container,
// which made the panel advertise 254 GB free on a 30 GB VPS plan. These lock in the
// accounting fix: a declared quota must win, and the host numbers must stay labelled.
test('disk and memory reports use the declared plan quota instead of the host filesystem', async () => {
  const apiKey = 'quota-test-key';
  const dataDir = makeTempDir();
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: apiKey,
    HMAC_SECRET: 'quota-test-hmac',
    DISK_QUOTA_GB: '30',
    DATA_DIR: dataDir,
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await (await fetch(`${base}/api/health`, { headers: { 'x-api-key': apiKey } })).json();
    assert.equal(health.disk.source, 'quota', 'declared quota must be authoritative');
    assert.equal(health.disk.totalBytes, 30 * 1024 ** 3);
    assert.ok(health.disk.measuredBytes > 0, 'must measure this install\'s real footprint');
    assert.ok(health.disk.usedBytes <= health.disk.totalBytes);
    assert.ok(health.disk.freeBytes >= 0 && health.disk.freeBytes <= health.disk.totalBytes);
    assert.ok(health.disk.hostTotalBytes >= 0, 'raw host size is still reported, separately');
    assert.ok(['quota', 'host-filesystem', 'statfs'].includes(health.disk.source));

    assert.ok(health.memory.total > 0 && health.memory.rss > 0);
    assert.ok(['cgroup-v1', 'cgroup-v2', 'host'].includes(health.memory.source));
    if (health.memory.source.startsWith('cgroup')) {
      assert.ok(health.memory.total <= health.memory.hostTotal, 'cgroup limit must not exceed host RAM');
    }

    const stats = await (await fetch(`${base}/api/stats`, { headers: { 'x-api-key': apiKey } })).json();
    assert.equal(stats.disk.source, 'quota');
    assert.equal(stats.system.memTotal, health.memory.total, 'overview and stats must agree');
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('an undeclared quota is labelled host-filesystem rather than passed off as the plan', async () => {
  const apiKey = 'unlabelled-key';
  const dataDir = makeTempDir();
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: apiKey,
    HMAC_SECRET: 'unlabelled-hmac',
    DISK_QUOTA_GB: '0',
    DATA_DIR: dataDir,
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    const health = await (await fetch(`${base}/api/health`, { headers: { 'x-api-key': apiKey } })).json();
    const { container } = health.disk;
    assert.equal(
      health.disk.source,
      container ? 'host-filesystem' : 'statfs',
      'a container without DISK_QUOTA_GB must not claim the host disk as its allowance',
    );
    assert.ok(health.disk.measuredBytes > 0, 'real usage is always measured');
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('usage measurement sums files once and honours the cache invalidation', async () => {
  const sys = require('../src/system');
  const dir = makeTempDir();
  const sub = path.join(dir, 'nested', 'deeper');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.bin'), Buffer.alloc(4096));
  fs.writeFileSync(path.join(sub, 'b.bin'), Buffer.alloc(8192));
  fs.symlinkSync(path.join(dir, 'a.bin'), path.join(sub, 'link.bin'));

  try {
    const first = await sys.measureBytes(dir);
    assert.equal(first.bytes, 4096 + 8192, 'symlinks must not be counted or followed');

    fs.writeFileSync(path.join(dir, 'c.bin'), Buffer.alloc(1024));
    const cached = await sys.measureBytes(dir);
    assert.equal(cached.bytes, first.bytes, 'a fresh cache must not re-scan');
    assert.equal(cached.cached, true);

    sys.invalidateUsageCache(dir);
    const fresh = await sys.measureBytes(dir);
    assert.equal(fresh.bytes, first.bytes + 1024, 'invalidation must force a re-scan');

    const missing = await sys.measureBytes(path.join(dir, 'does-not-exist'));
    assert.equal(missing.bytes, 0, 'unreadable directories must not throw');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GET /api/keys never exposes the HMAC signing secret', async () => {
  const secret = 'hmac-secret-must-stay-server-side';
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'leak-check-key',
    HMAC_SECRET: secret,
    PANEL_PASSWORD: 'panel-pass-123',
    DATA_DIR: makeTempDir(),
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const login = await fetch(`${base}/api/panel/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'panel-pass-123' }),
    });
    const cookie = login.headers.get('set-cookie');
    assert.ok(cookie, 'login should issue a panel session cookie');
    const body = await (await fetch(`${base}/api/keys`, { headers: { cookie } })).text();
    assert.ok(!body.includes(secret), 'response body must not contain the HMAC secret');
    const parsed = JSON.parse(body);
    assert.equal(parsed.hmacSecret, undefined, 'hmacSecret field must be absent');
    // the panel still gets what it actually needs
    assert.ok(Array.isArray(parsed.items) && parsed.items.length >= 1);
    assert.ok(parsed.items[0].napiCommand.startsWith('/Napi '));
  } finally {
    server.close();
  }
});

test('Panel password login is rate-limited against brute force', async () => {
  const { server } = startServer({
    HOST: '127.0.0.1',
    PORT: '0',
    API_KEY: 'throttle-key',
    HMAC_SECRET: 'throttle-hmac',
    PANEL_PASSWORD: 'correct-horse-battery',
    DATA_DIR: makeTempDir(),
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const attempt = (password) => fetch(`${base}/api/panel/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  try {
    let saw429 = false;
    for (let i = 0; i < 14; i++) {
      const r = await attempt('wrong-guess-' + i);
      if (r.status === 429) {
        saw429 = true;
        assert.ok(Number(r.headers.get('retry-after')) > 0, '429 must carry Retry-After');
        assert.match((await r.json()).error, /Too many failed attempts/);
        break;
      }
      assert.equal(r.status, 401, `attempt ${i} should be 401 before the limit bites`);
    }
    assert.ok(saw429, 'repeated failures must eventually return 429');

    // While blocked, even the correct password is refused (that is the point of a throttle).
    const locked = await attempt('correct-horse-battery');
    assert.equal(locked.status, 429);
  } finally {
    server.close();
  }
});
