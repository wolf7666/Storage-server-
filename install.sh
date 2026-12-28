#!/usr/bin/env bash
# ============================================================================
#  Agent Gateway installer — one command on a fresh VPS.
#
#    curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/install.sh | bash
#
#  Installs Node + git, clones the repo to /opt/night-storage-node, writes .env,
#  starts the gateway under systemd, MINTS YOUR FIRST TOKEN AND PRINTS IT ONCE,
#  and optionally opens a tunnel so an agent anywhere can reach it over HTTPS.
# ============================================================================
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/wolf7666/Storage-server-.git}"
APP_DIR="${APP_DIR:-/opt/night-storage-node}"
PORT="${PORT:-8790}"
ENABLE_TUNNEL="${ENABLE_TUNNEL:-1}"
TOKEN_LABEL="${TOKEN_LABEL:-owner}"
TOKEN_SCOPES="${TOKEN_SCOPES:-read,write,exec,deploy,admin}"

log() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m!! %s\033[0m\n' "$*" >&2; exit 1; }

# ------------------------------------------------------------------ packages
if [ "$(id -u)" != "0" ]; then die "run as root (or: sudo bash install.sh)"; fi
export DEBIAN_FRONTEND=noninteractive
if command -v apt-get >/dev/null 2>&1; then
  log "Updating apt and installing git + curl"
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git xz-utils >/dev/null
fi

# ------------------------------------------------------------------- node 22
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
  [ "${NODE_MAJOR:-0}" -ge 20 ] && NEED_NODE=0
fi
if [ "$NEED_NODE" -eq 1 ]; then
  log "Installing Node.js 22.x"
  if command -v apt-get >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
    apt-get install -y -qq nodejs >/dev/null
  else
    ARCH="$(uname -m)"; case "$ARCH" in x86_64) A=x64;; aarch64) A=arm64;; *) A=$ARCH;; esac
    curl -fsSL "https://nodejs.org/dist/v22.14.0/node-v22.14.0-linux-${A}.tar.xz" -o /tmp/node.tar.xz
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1
    rm -f /tmp/node.tar.xz
  fi
fi
log "Using node $(node -v) / npm $(npm -v)"

# -------------------------------------------------------- clone (never wipe)
if [ -d "$APP_DIR/.git" ]; then
  log "Updating existing checkout in $APP_DIR (your .env and gateway-credentials.json are left alone)"
  git -C "$APP_DIR" fetch --depth 1 origin >/dev/null
  CUR="$(git -C "$APP_DIR" rev-parse HEAD)"
  git -C "$APP_DIR" reset --hard FETCH_HEAD
  NEW="$(git -C "$APP_DIR" rev-parse HEAD)"
  [ "$CUR" != "$NEW" ] && log "Code moved $CUR -> $NEW" || log "Code already current at $CUR"
else
  log "Cloning $REPO_URL -> $APP_DIR"
  git clone --depth 1 "$REPO_URL" "$APP_DIR"
fi
cd "$APP_DIR"

# ---------------------------------------------------------------- generate .env
if [ ! -f .env ]; then
  log "Writing .env"
  SIGNING_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  cat > .env <<EOF
# Agent Gateway — generated $(date -u +%FT%TZ)
PORT=${PORT}
HOST=0.0.0.0
GATEWAY_ROOT=${APP_DIR}
GATEWAY_SIGNING_SECRET=${SIGNING_SECRET}
GATEWAY_ALLOW_EXEC=1
GATEWAY_EXEC_TIMEOUT_SEC=120
GATEWAY_MAX_FILE_MB=16
GATEWAY_RATE_PER_MIN=300
GATEWAY_BOOTSTRAP_SCOPES=${TOKEN_SCOPES}
DEPLOY_BRANCH=main
AUTO_SYNC_SEC=0
TRUST_PROXY=1
PUBLIC_URL=
EOF
  chmod 600 .env
else
  log "Keeping the existing .env (only PORT is guaranteed set)"
  grep -q '^GATEWAY_SIGNING_SECRET=' .env || echo "GATEWAY_SIGNING_SECRET=$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")" >> .env
fi

log "Installing dependencies (zero runtime deps — this is a fast no-op)"
npm install --omit=dev --no-audit --no-fund >/dev/null 2>&1 || true

# ------------------------------------------------------- first credential
log "Minting the first agent credential"
set +e
TOKEN_OUT="$(node tools/token-cli.js add --label "$TOKEN_LABEL" --scopes "$TOKEN_SCOPES" --print-token --quiet 2>/tmp/token-cli.err)"
RC=$?
set -e
if [ "$RC" -eq 0 ] && [ -n "$TOKEN_OUT" ]; then
  TOKEN="$TOKEN_OUT"
else
  TOKEN=""
  log "token-cli did not return a token; the service will bootstrap one on first start (see /tmp/token-cli.err)"
fi
chmod 600 gateway-credentials.json 2>/dev/null || true

# ------------------------------------------------------------------ systemd
if command -v systemctl >/dev/null 2>&1; then
  log "Installing the systemd unit"
  cat > /etc/systemd/system/night-storage.service <<EOF
[Unit]
Description=Agent Gateway (AI file/exec gateway for this VPS)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${APP_DIR}
ExecStart=$(command -v node) ${APP_DIR}/server.js
Restart=always
RestartSec=2
Environment=NODE_ENV=production
Environment=PORT=${PORT}
User=root
NoNewPrivileges=no
LimitNOFILE=65536
StandardOutput=append:/var/log/night-storage.log
StandardError=inherit

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable night-storage.service >/dev/null 2>&1 || true
  systemctl restart night-storage.service
  sleep 2
  systemctl --no-pager status night-storage.service | head -6 || true
else
  log "no systemd here — starting in the background instead"
  nohup node server.js >> /var/log/night-storage.log 2>&1 &
fi

# ---------------------------------------------------------------- nsnode CLI
cat > /usr/local/bin/nsnode <<'EOF'
#!/usr/bin/env bash
# Operator control for the Agent Gateway: service, credentials, logs, tunnel.
set -uo pipefail
APP_DIR="${APP_DIR:-/opt/night-storage-node}"
CRED() { (cd "$APP_DIR" && node tools/token-cli.js "$@"); }
tunnel_or_ip() {
  local ip; ip="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I 2>/dev/null | awk '{print $1}')"
  if command -v cloudflared >/dev/null 2>&1 && [ -f /etc/cloudflared/config.yml ]; then
    grep -m1 -oE 'hostname: .*' /etc/cloudflared/config.yml | sed 's/hostname: */https:\/\//'
  elif command -v cloudflared >/dev/null 2>&1 && [ -f /var/lib/nsnode/tunnel.url ]; then
    cat /var/lib/nsnode/tunnel.url
  else
    echo "http://${ip}:${PORT:-8790}"
  fi
}
case "${1:-}" in
  start|stop|restart|status|logs)
    if command -v systemctl >/dev/null 2>&1; then
      [ "$1" = logs ] && exec tail -n "${2:-120}" -f /var/log/night-storage.log
      exec systemctl "$1" night-storage.service
    fi
    exec tail -n 80 /var/log/night-storage.log ;;
  token)
    shift; CRED "$@" ;;
  endpoint)
    tunnel_or_ip ;;
  connect)
    URL="$(tunnel_or_ip)"
    echo "Endpoint   ${URL}/mcp"
    echo "Token      (shown once at creation; hashes are stored, the plaintext is unrecoverable)"
    [ -f /root/agent-gateway-token.txt ] && echo "           first token copy: /root/agent-gateway-token.txt"
    echo "Mint one:  nsnode token add --label me --print-token"
    echo
    echo "Claude Code / Claude Desktop:"
    echo "  claude mcp add --transport http vps ${URL}/mcp \\"
    echo "    --header \"Authorization: Bearer <TOKEN>\""
    echo
    echo "curl smoke test:"
    echo "  curl -s ${URL}/api/tools -H 'Authorization: Bearer <TOKEN>' | head -c 300" ;;
  *)
    echo "Usage: nsnode {start|stop|restart|status|logs|token|endpoint|connect}"
    echo "       nsnode token {add|list|revoke|rotate} [--label x] [--scopes a,b]" ;;
esac
EOF
chmod +x /usr/local/bin/nsnode

# ------------------------------------------------------------------- tunnel
if command -v cloudflared >/dev/null 2>&1 || [ "$ENABLE_TUNNEL" = "1" ]; then
  ARCH="$(dpkg --print-architecture 2>/dev/null || echo amd64)"
  if ! command -v cloudflared >/dev/null 2>&1; then
    log "Installing cloudflared (outbound-only tunnel, no open ports)"
    curl -fsSL "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-${ARCH}" -o /usr/local/bin/cloudflared \
      && chmod +x /usr/local/bin/cloudflared || log "cloudflared download failed — use the LAN URL below"
  fi
  if command -v cloudflared >/dev/null 2>&1 && ! pgrep -f 'cloudflared.*tunnel' >/dev/null; then
    log "Starting a quick HTTPS tunnel"
    mkdir -p /var/lib/nsnode
    nohup cloudflared tunnel --no-autoupdate --url "http://localhost:${PORT}" >/var/log/cloudflared.log 2>&1 &
    for _ in $(seq 1 20); do
      URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' /var/log/cloudflared.log | head -1 || true)"
      [ -n "$URL" ] && break
      sleep 1
    done
    if [ -n "$URL" ]; then
      echo "$URL" > /var/lib/nsnode/tunnel.url
      grep -q '^PUBLIC_URL=' .env || echo 'PUBLIC_URL=' >> .env
      sed -i "s#^PUBLIC_URL=.*#PUBLIC_URL=${URL}#" .env
      log "Tunnel: $URL"
    fi
  fi
fi

# ------------------------------------------------------------------- report
URL="$(nsnode endpoint)"
PUBLIC_IP="$(curl -fsS --max-time 4 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')"
cat <<EOF

════════════════════════════════════════════════════════════════════════
  AGENT GATEWAY IS LIVE
════════════════════════════════════════════════════════════════════════
  Endpoint     ${URL}
  MCP          ${URL}/mcp        (POST JSON-RPC 2.0)
  REST         ${URL}/api/tools/call
  Direct IP    http://${PUBLIC_IP}:${PORT}   (only if your provider opens it)
  Workspace    ${APP_DIR}
  Shell tool   ${TOKEN_SCOPES}  → GATEWAY_ALLOW_EXEC=1

  ── YOUR TOKEN (shown once — store it in your password manager) ──────
EOF
if [ -n "$TOKEN" ]; then
  echo "  ${TOKEN}"
else
  echo "  (not minted here — run:  nsnode token add --label me --print-token)"
fi
cat <<EOF

  ── Hand it to your AI agent ──────────────────────────────────────────
  Claude Code / Claude Desktop:
    claude mcp add --transport http vps ${URL}/mcp \\
      --header "Authorization: Bearer <TOKEN>"

  Anything else (curl):
    curl -s ${URL}/api/fs/list -H "Authorization: Bearer <TOKEN>"
    curl -s -X POST ${URL}/api/exec -H "Authorization: Bearer <TOKEN>" \\
      -H 'content-type: application/json' -d '{"command":"npm test"}'

  Then say:  "list the files on my VPS and fix app.js"

  Ops:   nsnode status | nsnode logs | nsnode token list | nsnode connect
  Docs:  ${APP_DIR}/docs/GATEWAY.md
════════════════════════════════════════════════════════════════════════
EOF
[ -n "$TOKEN" ] && printf '%s\n' "$TOKEN" > /root/agent-gateway-token.txt && chmod 600 /root/agent-gateway-token.txt \
  && echo "Saved a copy to /root/agent-gateway-token.txt (delete it once your agent is connected)."
