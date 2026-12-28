# Night Storage Node — HTTP API Reference

Every endpoint below was exercised against a live node (`55/55` checks passing) on Node 22.
Base URL: `http://<host>:<PORT>` — default port `25573`.

---

## 1. Authentication

All `/api/*` routes except the panel login/session trio require a key. Any of these four styles work:

```bash
curl -H "X-API-Key: $API_KEY"               $BASE/api/videos   # preferred
curl -H "Authorization: Bearer $API_KEY"    $BASE/api/videos
curl -H "AccessKey: $API_KEY"               $BASE/api/videos   # Bunny-compatible
curl    "$BASE/api/videos?apiKey=$API_KEY"                     # query (avoid: lands in logs)
```

Keys come from `API_KEY` in `.env` (the "primary" key) or from generated keys (§9). Generated
keys are revocable; the primary key is not. Wrong key → `401`. Missing CORS preflight is
handled: `OPTIONS` returns `204` with `access-control-allow-origin: *` (set `ALLOWED_ORIGINS`
to tighten).

## 2. Health & stats

| | |
| --- | --- |
| `POST /mcp` | MCP over Streamable HTTP (`initialize`, `tools/list`, `tools/call`, `ping`) — Bearer `CONNECTOR_TOKEN`. §14 |
| `GET /api/health` | Liveness, `node`, `binaries.{ffmpeg,ytdlp,playwright}`, `disk`, `memory`, `queue`. Cheap readiness probe. |
| `GET /api/stats` | `videos{total,ready,processing,failed,totalBytes}`, `views{totalViews,totalBytesServed,daily[14],topVideos[]}`, `disk`, `system{hostname,loadAvg,memUsed,rss}`, `queue{active,pending}`. |


### Disk & memory numbers inside a container

`statfs()` and `os.totalmem()` describe the **host** machine when the process runs in
Docker (Skyrex/Pterodactyl), so an untouched panel can advertise 254 GB free on a 30 GB
plan. `disk.source` tells you which reality you are looking at:

| `disk.source` | Meaning | `totalBytes` / `freeBytes` are… |
| --- | --- | --- |
| `quota` | `DISK_QUOTA_GB` is set | the plan allowance, minus this install's measured footprint |
| `host-filesystem` | in a container, no quota declared | **host** numbers — informational only; the panel shows measured usage instead |
| `statfs` | bare metal / VM | genuinely this machine's disk |

Always-present companion fields: `measuredBytes` (real bytes this app occupies, from a
60 s-cached walk of the install directory — symlinks skipped, hardlinks counted once),
`hostTotalBytes`, `hostFreeBytes`, `container` (bool). `memory.source` is `cgroup-v1`,
`cgroup-v2` or `host`; when a cgroup limit exists `memory.total` is the container limit,
not the host RAM. Set `DISK_QUOTA_GB` to your plan size to make the gauge truthful.
`DELETE /api/videos/:id` and `POST /api/files/clean-tmp` invalidate the usage cache
immediately, so freed space shows up on the next refresh.

## 3. Video CRUD

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/videos` | `{title?, id?, metadata?}` → `201` with `video`, `uploadUrl`, `tusEndpoint`. Omit `id` to auto-generate. |
| `GET` | `/api/videos` | `?limit=&offset=&status=&q=`. `q` searches title, id and source URL. Ready items include a nested `urls{}` object. |
| `GET` | `/api/videos/:id` | Full record; adds `urls` when `status=ready`. |
| `PATCH` | `/api/videos/:id` | `{title?, archiveId?, discordMessageIds?, metadata?}` |
| `DELETE` | `/api/videos/:id` | Removes the record **and** its files. `200` / `404`. |

`status` lifecycle: `queued → downloading → processing → ready`, or `uploading` (TUS) and `failed`.

## 4. Upload — two ways

### 4a. Single-shot binary PUT

Best for small files or server-side pulls. Synchronous: the response already contains the
processed record and signed URLs.

```bash
ID=$(curl -s -X POST $BASE/api/videos -H "$AUTH" -H 'content-type: application/json' \
     -d '{"title":"Clip"}' | jq -r .video.id)
curl -X PUT "$BASE/api/videos/$ID/upload" -H "$AUTH" --data-binary @clip.mp4
```

`PUT /api/videos/:id/thumb` accepts a JPEG poster override the same way.

### 4b. TUS 1.0.0 resumable (chunked)

For large or unreliable links. The panel uploads in 4 MB chunks.

```
POST  /tus            Upload-Length, Upload-Metadata: "title <b64>,hls 1,qualities 360p 720p"  → 201 + Location
HEAD  /tus/:uploadId                                                                            → 200 + Upload-Offset
PATCH /tus/:uploadId    Upload-Offset, content-type: application/offset+octet-stream            → 204 + new offset
```

- A `PATCH` whose `Upload-Offset` doesn't match the server returns **`409`** with the true
  offset — that is how a client resumes after a dropped connection.
- The final chunk triggers processing; the tus record and its `.part` file are then deleted.
- Alternative auth for untrusted clients: sign with `Authorization-Signature` +
  `Authorization-Expire` headers instead of sending the API key (`verifyTusSignature`).

## 5. Signed media delivery (hotlink protection)

Fetch URLs from `GET /api/videos/:id/sign?ttl=<seconds>` (min 60, default `SIGN_TTL_SEC`).

> ⚠️ Shape quirk: `/sign` returns the URLs **flat** on the response body
> (`streamUrl`, `playUrl`, …), while `GET /api/videos[/:id]` nests them under `urls`.

| Method | Path | Returns |
| --- | --- | --- |
| `GET`/`HEAD` | `/stream/:id?token=&expires=&quality=` | MP4 with `Accept-Ranges`; `Range` → **`206`** + `Content-Range`. `quality=` picks a ladder rendition, silently falling back to the original if that rung is missing. |
| `GET`/`HEAD` | `/hls/:id/playlist.m3u8` | Signed ABR master; nested `/hls/:id/:quality/{index.m3u8,seg_*.ts}` also signed. |
| `GET`/`HEAD` | `/thumb/:id` | JPEG poster (`/thumb/:id.jpg` accepted). |
| `GET` | `/play/:id` | Standalone responsive HTML5 player with a quality selector (Auto + each rung). |
| `GET`/`HEAD` | `/pull/:id` | Raw bytes for node-to-node migration. |

Missing, forged or expired tokens → **`403`**. Views and bytes-served are recorded here
(a view counts on a request that starts at byte 0, so Range seeks don't inflate it).

## 6. Smart URL ingest — `POST /api/ingest`

Queue-side extraction from a URL instead of an upload. Returns `202` with `jobId`, `videoId`.

```json
{ "url": "https://…", "pageUrl": "…", "title": "…", "id": "…",
  "referer": "https://…", "cookie": "…", "userAgent": "…",
  "qualities": ["360p","480p","720p","1080p"], "hls": true,
  "tgBackup":  { "botToken": "123:ABC", "chatId": "-100…", "caption": "…" },
  "discordPost": { "webhookUrl": "…", "botToken": "…", "channelId": "…", "content": "…" },
  "webhookUrl": "https://…", "webhookSecret": "…" }
```

`tgBackup` / `discordPost` run **inline after extraction**, so one call can pull a URL, build the
ladder and archive it to Telegram/Discord — and the completion webhook carries the `offload`
result. `archiveId` (Telegram message id) and `discordMessageIds` are saved onto the video.

Three tiers, tried in order:

1. **Direct HTTP** — follows the stream with your `Referer` / `Cookie` / `User-Agent`.
2. **`yt-dlp` + `ffmpeg`** — HLS `.m3u8`, DASH, and page embeds; remuxed with `-movflags +faststart`.
3. **Headless Chromium (Playwright)** — sniffs network/DOM for JS- or Cloudflare-wrapped hosts.

Non-`http(s)` URLs → `400`.

## 7. Transcode — `POST /api/videos/:id/encode`

Builds the ABR ladder for an existing ready video. `202` with `jobId`.

```json
{ "qualities": ["360p","480p","720p","1080p"], "hls": true, "webhookUrl": "https://…" }
```

- Defaults to `["360p","480p","720p"]` if `qualities` is omitted.
- Rungs **taller than the source are dropped** (a 720p upload never gets a 1080p rung).
- Runs sequentially through the job queue (`MAX_CONCURRENT_JOBS`, default `1`) with
  `-threads 2 -preset veryfast` to stay inside a 1 GB container.
- Bitrate ladder: 360p/750k · 480p/1.4M · 720p/2.8M · 1080p/5M.

## 8. Job & transfer tracking

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/jobs` | Last 50 jobs. |
| `GET` | `/api/jobs/:jobId` | Poll one: `{status, stage, percent, error}`. |
| `POST` | `/api/transfer/pull` | `{items:[{videoId,url,title?,expectedSha256?}], concurrency?, jobId?, webhookUrl?}` → `202`. New node pulls bytes straight from an old node's `/pull/:id`, verifying exact size + SHA-256. Zero bandwidth through the controller. |
| `GET` | `/api/transfer` | Recent transfer jobs. |
| `GET` | `/api/transfer/:jobId` | One transfer's progress. |

## 9. API keys & Altare `/Napi`

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/keys` | `{endpoint, hostPort, items[]}`. Each item carries a ready `napiCommand`. |
| `POST` | `/api/keys` | `{label}` → `201` with `key` + `napiCommand`. |
| `DELETE` | `/api/keys?id=` | Revoke; the key stops authenticating immediately. |

```
/Napi 203.0.113.7:25573 0ed9442849b83204f8ee331c04bc78e613a0ba142fb0548c
```

`GET /api/keys` deliberately does **not** return `HMAC_SECRET` — that secret signs every media
token and can only be rotated by restarting the node, so it never crosses the wire.

## 10. Offload — `POST /api/offload/:id`

Pushes a ready video straight from the VPS to chat platforms, no local download. Returns a
per-target result object.

```json
{ "tgBackup":  { "botToken": "123:ABC", "chatId": "-100…", "caption": "…" },
  "discord":   { "webhookUrl": "https://discord.com/api/webhooks/…" },
  "webhookUrl": "https://…" }
```

Files over the platform cap are split with `ffmpeg` and sent as parts (`DISCORD_MAX_PART_MB`,
default 9.5). `404` unless the video is `ready`.

## 11. Filesystem & logs (ops)

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/files?folder=videos\|thumbs\|hls\|tus\|tmp` | Entries carry `size`, `mtime`, `isDir`, `fileCount`, `videoId`, `videoTitle`, and `orphan: true` when nothing references the file. |
| `DELETE` | `/api/files?relPath=…` | One file. Missing `relPath` → `400`. |
| `POST` | `/api/files/clean-tmp` | Empties `tmp/`. |
| `GET` | `/api/logs?level=&category=&q=&limit=` | `category` ∈ server, ingest, encode, upload, stream, transfer, offload, files, videos, auth. |
| `DELETE` | `/api/logs` | Clear. |

## 12. Outbound webhooks

`/api/ingest`, `/api/videos/:id/encode` and `/api/transfer/pull` accept `webhookUrl`. The node
POSTs JSON on completion:

```json
{ "event": "video.ready",  "jobId": "…", "video": { …full record… }, "offload": { … } }
{ "event": "video.failed", "jobId": "…", "videoId": "…", "error": "…" }
```

Verification headers (present only when a secret is configured):

```
x-node-timestamp: <unix seconds>
x-node-signature: hex( HMAC_SHA256(secret, `${timestamp}.${rawBody}`) )
```

`secret` = per-request `webhookSecret`, else the node's `HMAC_SECRET`. Recompute the HMAC over
the exact raw body and compare in constant time; reject stale timestamps yourself. Delivery is
fire-and-forget — a failing webhook never fails the job.

## 13. Panel session

| Method | Path | Notes |
| --- | --- | --- |
| `GET` | `/api/panel/session` | `{authenticated, needsLogin, passwordProtected, panelToken?}` |
| `POST` | `/api/panel/login` | `{password}` → `HttpOnly` `ns_panel_session` cookie (7 d) or a `panelToken` for the `X-Panel-Token` header. |
| `POST` | `/api/panel/logout` | Clears the cookie. |

Blank `PANEL_PASSWORD` unlocks the panel **for loopback only**; remote callers get `403`
unless `ALLOW_OPEN_PANEL=1`. Logins are throttled per IP at 10 failures / 10 min → `429`.

---

## 14. AI connector — `/mcp` and `/connector/*`

Authenticated by **`CONNECTOR_TOKEN`** (`Authorization: Bearer <token>` or
`X-Connector-Token`), which is separate from the storage `API_KEY`. A blank token makes
every connector route answer `404`, so an unconfigured node advertises nothing.

| Route | Method | Purpose |
| --- | --- | --- |
| `/mcp` | POST | JSON-RPC 2.0 MCP transport (stateless, no session id) |
| `/connector/status` | GET | identity, git HEAD, honest disk/RAM, video counts, advertised tools |
| `/connector/logs` | GET | ring buffer (`limit`, `level`, `category`, `q`) |
| `/connector/tools` | GET | MCP tool schemas as JSON |
| `/connector/files` | GET | read (`path`, `offset`, `limit`) or list (`list=1`) |
| `/connector/files` | POST/PUT | `{path, content, mode}` write |
| `/connector/files` | PATCH | `{path, find, replace, all}` exact-string edit |
| `/connector/call` | POST | `{name, arguments}` invoke any MCP tool |
| `/connector/sync` | POST | `{branch, runTests, restart}` deploy; rolls back if tests fail |
| `/connector/exec` | POST | `{command, timeoutMs}` — only with `CONNECTOR_ALLOW_EXEC=1` |
| `/connector/env` | POST | `{action:'get'\|'set', updates, restart}`; secret values masked on read |
| `/connector/restart` | POST | hand off to the supervisor |

Guards: paths confined to `CONNECTOR_ROOT` (symlinks and traversal refused), `.env`,
`.env.*`, `*.pem`, `*.key`, `id_rsa`, `.npmrc`, `.netrc`, `.git/**`, `node_modules/**`
never exposed, per-IP rate limit, and an audit log entry (`category=connector`) for every
write, edit, exec and env change. Client setup and the full tool list: [CONNECTOR.md](CONNECTOR.md).

## Recipes

**Ingest a URL and wait for the ladder**

```bash
J=$(curl -s -X POST $BASE/api/ingest -H "$AUTH" -H 'content-type: application/json' \
    -d '{"url":"https://example.com/v.mp4","qualities":["480p","720p"],"hls":true}' | jq -r .jobId)
until [ "$(curl -s -H "$AUTH" $BASE/api/jobs/$J | jq -r .job.status)" = "completed" ]; do sleep 3; done
```

**Embed a private player anywhere** — mint a short-lived signed link, no key in the page:

```bash
curl -s -H "$AUTH" "$BASE/api/videos/$ID/sign?ttl=3600" | jq -r .playUrl
```

**Register this node with Altare / story-bot**

```bash
curl -s -X POST $BASE/api/keys -H "$AUTH" -H 'content-type: application/json' \
     -d '{"label":"altare-prod"}' | jq -r .key.napiCommand
```

**Migrate off an old VPS** — on the *old* node `GET /api/videos/:id/sign`, then on the new one:

```bash
curl -s -X POST $BASE/api/transfer/pull -H "$AUTH" -H 'content-type: application/json' \
  -d "{\"items\":[{\"videoId\":\"$ID\",\"url\":\"https://old-vps/pull/$ID?token=…&expires=…\"}]}"
```

## Limits & gotchas

- `MAX_VIDEO_SIZE_MB` (default 2048) is enforced mid-stream — the request is destroyed, not buffered.
- `MAX_CONCURRENT_JOBS` clamps ffmpeg parallelism between 1 and 4. Keep `1` on 1 GB containers.
- `QUALITY` rungs are only servable once encoded; `/stream/:id?quality=` quietly serves the
  original instead of erroring, so check `video.qualities` before assuming a rung exists.
- `id` must match `[A-Za-z0-9_-]{8,64}`.
- Uploads larger than memory are streamed to disk; never base64 a file into a JSON body.
- **Known issue**: an abandoned TUS upload leaves an `uploading` video row and a stale
  `data/tus/*.part` that no sweeper collects. `POST /api/files/clean-tmp` clears `tmp/` only —
  delete the row with `DELETE /api/videos/:id` until a TTL sweep exists.
