#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/wolf7666/Storage-server-.git}"
APP_DIR="${APP_DIR:-/opt/night-storage-node}"
DATA_DIR="${DATA_DIR:-$APP_DIR/data}"
PORT="${PORT:-25573}"
ENABLE_TUNNEL="${ENABLE_TUNNEL:-0}"

echo "==> Installing Night Storage Node (Ubuntu 24.04 Docker VPS)"

export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y curl ca-certificates git ffmpeg python3 gnupg unzip xz-utils

# Install Node.js 22 if missing or < 20
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
  if [ "${NODE_MAJOR:-0}" -ge 20 ]; then NEED_NODE=0; fi
fi
if [ "$NEED_NODE" -eq 1 ]; then
  echo "==> Installing Node.js 22.x"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi

# Install latest yt-dlp static binary
echo "==> Installing yt-dlp"
curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
chmod a+rx /usr/local/bin/yt-dlp

# Clone or update repo
if [ -d "$APP_DIR/.git" ]; then
  echo "==> Updating $APP_DIR"
  git -C "$APP_DIR" pull --ff-only
else
  echo "==> Cloning $REPO_URL -> $APP_DIR"
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi

cd "$APP_DIR"
echo "==> Installing Node dependencies + Playwright Chromium"
npm install --omit=dev
npx playwright install chromium --with-deps || npx playwright install chromium

# Optional cloudflared for instant HTTPS quick-tunnel testing
if ! command -v cloudflared >/dev/null 2>&1; then
  ARCH="$(dpkg --print-architecture || echo amd64)"
  curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}" -o /usr/local/bin/cloudflared || true
  chmod +x /usr/local/bin/cloudflared 2>/dev/null || true
fi

# Generate .env once if absent
if [ ! -f "$APP_DIR/.env" ]; then
  API_KEY="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  HMAC_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  PANEL_PASSWORD="$(node -e "console.log(require('crypto').randomBytes(10).toString('hex'))")"
  CONNECTOR_TOKEN="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"
  cat > "$APP_DIR/.env" <<EOF
PORT=$PORT
HOST=0.0.0.0
PUBLIC_BASE_URL=
API_KEY=$API_KEY
HMAC_SECRET=$HMAC_SECRET
PANEL_PASSWORD=$PANEL_PASSWORD
# Blank PANEL_PASSWORD only unlocks the panel on loopback; keep this 0 on a public VPS.
ALLOW_OPEN_PANEL=0
# ---- AI connector: lets Claude / Copilot / Codex read+edit this install remotely ----
# Whoever holds CONNECTOR_TOKEN can administer this server. Serve over HTTPS only,
# and keep shell access and writes OFF until you actually need them.
CONNECTOR_TOKEN=$CONNECTOR_TOKEN
CONNECTOR_ALLOW_EXEC=0
CONNECTOR_READONLY=0
CONNECTOR_ROOT=.
CONNECTOR_RATE_PER_MIN=240
CONNECTOR_ALLOW_RESTART=1
AUTO_SYNC_SEC=0
# 1 = API + connector only, no web dashboard.
HEADLESS=0
DATA_DIR=$DATA_DIR
MAX_CONCURRENT_JOBS=1
DISK_QUOTA_GB=${DISK_QUOTA_GB:-0}
MAX_VIDEO_SIZE_MB=2048
ENABLE_HLS=0
SIGN_TTL_SEC=14400
FFMPEG_BIN=ffmpeg
FFPROBE_BIN=ffprobe
YTDLP_BIN=/usr/local/bin/yt-dlp
EOF
fi

# Install nsnode management CLI (works cleanly inside Docker without systemd)
cat > /usr/local/bin/nsnode <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
APP_DIR="/opt/night-storage-node"
PID_FILE="$APP_DIR/node.pid"
LOG_FILE="$APP_DIR/node.log"
TUNNEL_PID="$APP_DIR/tunnel.pid"
TUNNEL_LOG="$APP_DIR/tunnel.log"

start_node() {
  if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
    echo "Night Storage Node already running (PID $(cat "$PID_FILE"))"
    return
  fi
  cd "$APP_DIR"
  nohup bash -c 'while true; do node server.js >> "'"$LOG_FILE"'" 2>&1; sleep 2; done' >/dev/null 2>&1 &
  echo $! > "$PID_FILE"
  sleep 2
  echo "Night Storage Node started (supervisor PID $(cat "$PID_FILE"))"
}

stop_node() {
  if [ -f "$PID_FILE" ]; then
    pkill -P "$(cat "$PID_FILE")" 2>/dev/null || true
    kill "$(cat "$PID_FILE")" 2>/dev/null || true
    rm -f "$PID_FILE"
  fi
  pkill -f "$APP_DIR/server.js" 2>/dev/null || true
  echo "Night Storage Node stopped"
}

print_napi() {
  PORT_VAL="$(grep '^PORT=' "$APP_DIR/.env" | cut -d= -f2 || echo 25573)"
  API_KEY_VAL="$(grep '^API_KEY=' "$APP_DIR/.env" | cut -d= -f2)"
  HOST_VAL="$(tunnel_or_ip "$PORT_VAL")"
  echo "/Napi ${HOST_VAL} ${API_KEY_VAL}"
}

print_connector() {
  PORT_VAL="$(grep '^PORT=' "$APP_DIR/.env" | cut -d= -f2 || echo 25573)"
  CONN_TOK="$(grep '^CONNECTOR_TOKEN=' "$APP_DIR/.env" | cut -d= -f2 || true)"
  HOST_VAL="$(tunnel_or_ip "$PORT_VAL")"
  echo "VPS_CONNECTOR_URL=${HOST_VAL}"
  echo "VPS_CONNECTOR_TOKEN=${CONN_TOK}"
  echo "MCP endpoint     =${HOST_VAL}/mcp   (Authorization: Bearer <token>)"
}

# The tunnel URL is the only address that actually answers from outside on a
# NATted container, so prefer it over the allocation IP.
tunnel_or_ip() {
  _port="$1"
  _url="$(grep -Eo 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" 2>/dev/null | tail -1 || true)"
  if [ -n "$_url" ]; then echo "$_url"; return; fi
  _ip="$(curl -fsSL https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
  echo "http://${_ip}:${_port}"
}

start_tunnel() {
  if [ -f "$TUNNEL_PID" ] && kill -0 "$(cat "$TUNNEL_PID")" 2>/dev/null; then
    grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | tail -n1 || true
    return
  fi
  PORT_VAL="$(grep '^PORT=' "$APP_DIR/.env" | cut -d= -f2 || echo 25573)"
  nohup cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:${PORT_VAL}" > "$TUNNEL_LOG" 2>&1 &
  echo $! > "$TUNNEL_PID"
  for _ in $(seq 1 20); do
    URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | tail -n1 || true)"
    if [ -n "$URL" ]; then
      echo "$URL"
      return
    fi
    sleep 1
  done
  echo "Tunnel starting, check $TUNNEL_LOG"
}

case "${1:-status}" in
  start) start_node ;;
  stop) stop_node ;;
  restart) stop_node; start_node ;;
  sync)
    BRANCH_VAL="$(git -C "$APP_DIR" rev-parse --abbrev-ref HEAD)"
    git -C "$APP_DIR" fetch --depth 1 origin "$BRANCH_VAL"
    git -C "$APP_DIR" reset --hard FETCH_HEAD
    stop_node
    start_node
    echo "Synced $BRANCH_VAL and restarted (data/ and .env are untracked, so untouched)"
    ;;
  logs) tail -n "${2:-80}" -f "$LOG_FILE" ;;
  tunnel) start_tunnel ;;
  key) grep -E '^(PORT|API_KEY|PANEL_PASSWORD|CONNECTOR_TOKEN|PUBLIC_BASE_URL)=' "$APP_DIR/.env" ;;
  napi) print_napi ;;
  connector) print_connector ;;
  status)
    if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
      echo "Running (PID $(cat "$PID_FILE"))"
    else
      echo "Stopped"
    fi
    ;;
  *) echo "Usage: nsnode {start|stop|restart|sync|status|logs|tunnel|napi|connector|key}" ;;
esac
EOF
chmod +x /usr/local/bin/nsnode

nsnode restart

PUBLIC_IP="$(curl -fsSL https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
API_KEY_VAL="$(grep '^API_KEY=' "$APP_DIR/.env" | cut -d= -f2)"
PANEL_PASS_VAL="$(grep '^PANEL_PASSWORD=' "$APP_DIR/.env" | cut -d= -f2 || true)"
PORT_VAL="$(grep '^PORT=' "$APP_DIR/.env" | cut -d= -f2)"

TUNNEL_URL=""
if [ "$ENABLE_TUNNEL" = "1" ] && command -v cloudflared >/dev/null 2>&1; then
  TUNNEL_URL="$(nsnode tunnel || true)"
fi

echo ""
echo "============================================================"
echo " Night Storage Node Installed & Running!"
echo "============================================================"
echo " Local/Direct URL : http://${PUBLIC_IP}:${PORT_VAL}"
if [ -n "$TUNNEL_URL" ]; then
echo " Instant HTTPS    : ${TUNNEL_URL}"
fi
echo " Dashboard        : http://${PUBLIC_IP}:${PORT_VAL}/"
echo " Panel Password   : ${PANEL_PASS_VAL:-<none>}"
echo " API Key          : ${API_KEY_VAL}"
echo "------------------------------------------------------------"
echo " Ready /Napi cmd  : /Napi ${PUBLIC_IP}:${PORT_VAL} ${API_KEY_VAL}"
echo " CLI Helpers      : nsnode status | nsnode logs | nsnode tunnel | nsnode key"
echo "============================================================"
