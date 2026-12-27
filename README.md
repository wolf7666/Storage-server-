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

## Management Commands

```bash
nsnode status   # check server liveness
nsnode logs     # tail server logs
nsnode restart  # restart node
nsnode tunnel   # start instant trycloudflare.com HTTPS URL for testing
nsnode key      # show PORT and API_KEY
```
