# Night Storage Node (`Storage-server-`)

Self-hosted Bunny Stream-like video storage, smart extractor (`yt-dlp` + `FFmpeg` + headless Chromium), resumable TUS uploader, signed HMAC streaming server, direct VPS-to-VPS transfer worker, and Telegram/Discord offload node.

## Features (Bunny Stream Parity + Full Automation)

1. **Bunny-Compatible REST & TUS Resumable Upload**
   - `POST /api/videos`, `GET /api/videos`, `GET/PATCH/DELETE /api/videos/:id`
   - `POST /tus`, `HEAD /tus/:id`, `PATCH /tus/:id` (TUS 1.0.0 resumable chunked upload)
   - `PUT /api/videos/:id/upload` & `PUT /api/videos/:id/thumb`
2. **Smart 3-Tier Link Extractor (`POST /api/ingest`)**
   - **Tier 1**: Direct HTTP stream with custom `Referer`, `Cookie`, `User-Agent`
   - **Tier 2**: `yt-dlp` + `ffmpeg` (HLS `.m3u8`, DASH, embeds, `-movflags +faststart`)
   - **Tier 3**: Headless Chromium (Playwright) stream sniffer for JS/Cloudflare-protected hosts
3. **FFmpeg Auto-Processing**
   - `ffprobe` metadata (`duration`, `width`, `height`, `videoCodec`, `audioCodec`)
   - Auto cover thumbnail (`poster.jpg`) & optional HLS (`.m3u8` + `.ts`)
   - SHA-256 verification hash
4. **Signed Token Auth (Hotlink Protection)**
   - `GET /stream/:id?token=...&expires=...` (`Range 206` seekable MP4)
   - `GET /hls/:id/playlist.m3u8?token=...&expires=...`
   - `GET /play/:id?token=...&expires=...` (responsive HTML5 embed player)
   - `GET /thumb/:id?token=...&expires=...`
5. **Server-to-Server Pull Migration (`POST /api/transfer/pull`)**
   - New VPS pulls directly from old VPS (`GET /pull/:id`) with exact byte-size & SHA-256 verification.
6. **Direct Telegram & Discord Offload (`POST /api/offload/:id`)**
   - Uploads directly from VPS to Telegram DB & Discord (auto-splits via `ffmpeg` when needed).
7. **Built-in Dashboard (`/`)**
   - Paste `API_KEY` to test URL extraction, TUS file upload, video playback, signed URLs, and deletion.

## One-Command Install (Ubuntu 24.04 Container / Skyrex VPS)

```bash
curl -fsSL https://raw.githubusercontent.com/wolf7666/Storage-server-/main/install.sh | PORT=25573 bash
```

Optional instant HTTPS quick tunnel during testing (`ENABLE_TUNNEL=1`):

```bash
curl -fsSL https://raw.githubusercontent.com/wolf7666/Storage-server-/main/install.sh | PORT=25573 ENABLE_TUNNEL=1 bash
```

## API Reference

Full endpoint documentation — auth styles, both upload paths, signed media delivery, the 3-tier
ingest, encode ladder, P2P migration, offload, keys and outbound webhooks — lives in
**[`docs/API.md`](docs/API.md)**. Every endpoint in it was exercised against a live node.

## AI Connector (Claude / Copilot / Codex)

Set a `CONNECTOR_TOKEN` and the node exposes itself as an **MCP server** at `POST /mcp`
(plus a REST mirror under `/connector/*`): an external coding agent can read and edit the
install, run `git status`, deploy a branch with `deploy_pull` (tests + auto-rollback) and
restart the service. Shell access is opt-in (`CONNECTOR_ALLOW_EXEC=1`), and
`CONNECTOR_READONLY=1` makes a session read-only.

```bash
echo "CONNECTOR_TOKEN=$(openssl rand -hex 24)" >> .env && nsnode restart && nsnode connector
```

The token is a bearer credential that grants file control of your server — HTTPS only,
never committed, blank it to switch the whole feature off (endpoints then 404).
Full reference: **[docs/CONNECTOR.md](docs/CONNECTOR.md)**, including client configs for
Claude Desktop/Code, VS Code Copilot and Codex CLI, and the `vps-control.yml` Action relay.

## Storage Reporting (set this on a VPS!)

`DISK_QUOTA_GB` must be set to your plan's disk size. Inside a container the operating
system reports the **host** machine's free disk, not your quota — Skyrex/Pterodactyl
enforce limits out-of-band, so an unset value means the panel can only show the shared
host filesystem (it is labelled as such) and cannot warn you before you hit the wall.

```bash
echo "DISK_QUOTA_GB=30" >> .env && nsnode restart
```

## Security Model

| Surface | Behaviour |
| --- | --- |
| Web control panel | Requires `PANEL_PASSWORD` (or any valid API key). With `PANEL_PASSWORD` unset the panel auto-unlocks **only for loopback** (`127.0.0.1`/`::1`); remote clients get `403`. Opt into an unauthenticated public panel explicitly with `ALLOW_OPEN_PANEL=1`. |
| Login attempts | Rate-limited per client IP — 10 failures / 10 min, then `429` with `Retry-After`. Failures are logged to the Live Logs tab. |
| Stream / play / thumb / HLS / pull URLs | HMAC-SHA256 signed with a bounded `expires`; hotlink protection returns `403` for missing, forged or expired tokens. |
| `HMAC_SECRET` | Server-side only. Never returned by any API endpoint — signing tokens require a server restart to rotate, so it is deliberately not exposed to the panel. |
| Panel session | `HttpOnly` `ns_panel_session` cookie (`SameSite=Lax`, `Secure`+`SameSite=None` behind TLS), 7-day TTL, plus `X-Panel-Token` header support. |
| CORS | `ALLOWED_ORIGINS` (default `*`); tighten this once Altare talks to the node. |

Run `npm test` for the automated suite (8 tests), which covers upload, signed Range streaming, the ABR ladder, P2P pull migration, key lifecycle and all of the panel security behaviour above.

## Management Commands

```bash
nsnode status   # check server liveness
nsnode logs     # tail server logs
nsnode restart  # restart node
nsnode tunnel   # start instant trycloudflare.com HTTPS URL for testing
nsnode key      # show PORT and API_KEY
```
