# Night Storage Node (`wolf7666/Storage-server-`) — Handoff & Context Guide

This folder contains the complete, tested **Night Storage Node** codebase prepared for `https://github.com/wolf7666/Storage-server-` (`main` branch).

## Quick Restore for the Next Arena Session (on `wolf7666/Storage-server-`)

1. Download **`storage-server-main.tar.gz`** (or **`storage-server-main.bundle`**) from this Google Drive folder (`Storage-server-`, ID `1_7iN0Oj7XgCKJIo7TEKLsWNv8wHCgT-N`).
2. Extract into the `Storage-server-` repository root:
   ```bash
   tar -xzf storage-server-main.tar.gz
   npm test
   git add -A
   git commit -m "Add Night Storage Node (full Bunny-like server, panel, multi-quality ABR, Skyrex installer)"
   git push origin main
   ```
   *(Or restore full git history with `git fetch storage-server-main.bundle main:main && git checkout main && git push -u origin main --force`.)*

---

## Target Infrastructure & Constraints

- **Hosting**: Skyrex Cloud-VPS isolated **Ubuntu 24.04 Docker containers** (no `systemd` — `install.sh` uses a `nohup` supervisor loop + `/usr/local/bin/nsnode` CLI).
- **Networking**: Dropbear SSH on primary allocation port (e.g., `25572`), HTTP/API/panel on extra allocation port (e.g., `25573`, bound to `0.0.0.0`). Optional `cloudflared` quick-tunnel for instant HTTPS testing.
- **Resources**: Small container (`1024MB–2048MB` RAM); `MAX_CONCURRENT_JOBS=1` and sequential `-threads 2 -preset veryfast` `ffmpeg` transcoding keep memory safe.
- **Future Integration with `wolf7666/story-bot`**:
  - Night Storage Node exposes **generated API keys** and ready **`/Napi <host:port> <API_KEY>`** commands in its Web Control Panel so Altare (`story-bot`) can register one or more VPS storage nodes.
  - Supports **zero-Altare-bandwidth P2P pull migration** (`POST /api/transfer/pull` + signed `GET /pull/:id`) with exact byte-size + SHA-256 verification.
  - Supports **direct VPS-to-Telegram Bot API** and **VPS-to-Discord** offload (`POST /api/offload/:id` with auto-splitting via `ffmpeg`).

---

## Included Files (Commit `53e7038`, 4/4 Tests Passing)

- `server.js` — HTTP/HTTPS entrypoint (`startServer`)
- `package.json` — Zero required runtime deps; optional `playwright` & `telegram`
- `.env.example`, `.gitignore`, `README.md`
- `install.sh` — 1-command Ubuntu 24.04 Docker VPS installer (`Node 22`, `ffmpeg`, `yt-dlp`, Playwright Chromium, `cloudflared`, `nsnode` CLI, auto-generated `API_KEY`, `HMAC_SECRET`, `PANEL_PASSWORD`)
- `public/index.html` — **Full Web Control Panel**:
  - Password login (`PANEL_PASSWORD` in `.env`, auto-unlocked when unset) + `X-Panel-Token` / `ns_panel_session` cookie
  - **Overview** (ready `/Napi` command banner, Disk & RAM meters, Tools status, Smart URL Ingest with `360p/480p/720p/1080p`, TUS 4 MB resumable upload, Recent Jobs, P2P Pull Transfer)
  - **Videos Library** (search/filter, Play modal, Encode modal, Stream URL copy, Rename, Direct Telegram/Discord Offload, Delete)
  - **File List** (`videos/`, `thumbs/`, `hls/`, `tus/`, `tmp/`, orphan detection, `Clean tmp/`)
  - **Views & Bandwidth** (14-day views bar chart, bandwidth served, Top Videos table)
  - **Live Logs** (2s auto-refresh, level & category filters, search, clear)
  - **API Keys & `/Napi`** (view, generate, copy, revoke API keys + `/Napi` command)
- `src/config.js`, `src/auth.js`, `src/store.js`
- `src/processor.js` — `ffprobe`, `-movflags +faststart`, auto `poster.jpg`, sequential multi-quality transcoding (`360p`, `480p`, `720p`, `1080p` without upscaling), nested ABR HLS master `playlist.m3u8`
- `src/extractor.js` — 3-tier ingest (Direct HTTP with headers -> `yt-dlp` -> Playwright Chromium network/DOM sniffer)
- `src/transfer.js`, `src/offload.js`, `src/webhooks.js`
- `src/app.js` — Complete router + Bunny-style `/play/:id` player with quality selector (`Auto`, `1080p`, `720p`, `480p`, `360p`, `Original`)
- `test/server.test.js` — 4 end-to-end automated tests (`npm test`)
