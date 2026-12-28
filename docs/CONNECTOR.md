# AI Connector — drive this node from Claude, Copilot or Codex

The node can expose its own workspace (code, config, logs, git) to an external coding
agent over **MCP (Model Context Protocol)**, the connector standard Claude Desktop /
Claude Code, VS Code Copilot and Codex CLI all speak. A plain REST mirror exists for
agents that can only do HTTP, and a GitHub Action relays commands when the agent lives
on GitHub and cannot open a socket to your server.

> **This is remote administration.** Whoever holds `CONNECTOR_TOKEN` can read and edit
> every file under `CONNECTOR_ROOT` — and run commands if you enable shell. Treat the
> token like an SSH private key: HTTPS only, never in the repo, rotate it when done.

---

## 1. Enable it

```bash
cd /opt/night-storage-node
echo "CONNECTOR_TOKEN=$(openssl rand -hex 24)" >> .env
nsnode restart
nsnode connector      # prints VPS_CONNECTOR_URL + token + the /mcp endpoint
```

| `.env` key | Default | Effect |
| --- | --- | --- |
| `CONNECTOR_TOKEN` | *(empty = connector off)* | Bearer token. Blank means `/mcp` and `/connector/*` answer **404** — nothing to probe. |
| `CONNECTOR_ALLOW_EXEC` | `0` | `1` adds the `shell_exec` tool. Off by design. |
| `CONNECTOR_READONLY` | `0` | `1` allows reads only; every write/exec/deploy is rejected. |
| `CONNECTOR_ROOT` | `.` | Directory the agent may see, resolved against the install dir. |
| `CONNECTOR_DENY_GLOBS` | — | Extra patterns to hide, on top of the built-in list. |
| `CONNECTOR_MAX_FILE_MB` | `8` | Per-file read/write ceiling. |
| `CONNECTOR_RATE_PER_MIN` | `240` | Per-client-IP request budget (429 + `Retry-After`). |
| `CONNECTOR_ALLOW_RESTART` | `1` | `0` suppresses connector-triggered restarts. |
| `AUTO_SYNC_SEC` | `0` | Poll origin and fast-forward every N seconds (min 15). Any push then deploys itself. |
| `HEADLESS` | `0` | `1` drops the web dashboard; only JSON API + connector. |

Always hidden, regardless of configuration: `.env`, `.env.*`, `*.pem`, `*.key`,
`id_rsa`, `.npmrc`, `.netrc`, and everything under `.git/` and `node_modules/`.

## 2. Connect a client

### Claude Desktop / Claude Code

Settings → Connectors → Add custom connector, or `claude mcp add`:

```bash
claude mcp add --transport http night-storage https://<your-host>/mcp \
  --header "Authorization: Bearer <CONNECTOR_TOKEN>"
```

`claude_desktop.json` equivalent:

```json
{
  "mcpServers": {
    "night-storage": {
      "type": "http",
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer <CONNECTOR_TOKEN>" }
    }
  }
}
```

### VS Code / GitHub Copilot

`.vscode/mcp.json` (or Copilot Settings → MCP Servers):

```json
{
  "servers": {
    "night-storage": {
      "type": "http",
      "url": "https://<your-host>/mcp",
      "headers": { "Authorization": "Bearer <CONNECTOR_TOKEN>" }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.night-storage]
url = "https://<your-host>/mcp"
http_headers = { Authorization = "Bearer <CONNECTOR_TOKEN>" }
```

### Anything else (curl)

```bash
curl -s -H "Authorization: Bearer $TOKEN" https://host/connector/status | jq
curl -s -H "Authorization: Bearer $TOKEN" "https://host/connector/files?path=src/app.js&limit=20"
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     -d '{"name":"git_status","arguments":{}}' https://host/connector/call
```

MCP is JSON-RPC 2.0 over `POST /mcp`: `initialize`, `tools/list`, `tools/call`, `ping`.
Stateless — no session id needed, so any client can reconnect at will.

## 3. Tools the agent gets

| Tool | Purpose | Guard |
| --- | --- | --- |
| `server_status` | identity, git HEAD, flags, honest disk/RAM | read |
| `fs_list` / `fs_read` | browse and read (line windows, binary refused) | read |
| `fs_write` / `fs_edit` / `fs_mkdir` / `fs_delete` | create, exact-string edit, remove | blocked when `CONNECTOR_READONLY=1` |
| `shell_exec` | one bash command, cwd = workspace, ≤300 s | only when `CONNECTOR_ALLOW_EXEC=1` |
| `git_status` / `git_log` / `git_diff` | what is deployed and what changed | read |
| `deploy_pull` | fetch + reset to a branch, optional `npm test` with **auto-rollback**, optional restart | needs write mode |
| `env_config` | read `.env` (secrets masked) or set keys atomically | writes need write mode |
| `service_restart` | hand off to the supervisor for a clean restart | `CONNECTOR_ALLOW_RESTART` |
| `logs_tail` | server + connector audit log | read |
| `videos_list` | the node's own media library | read |

`fs_edit` refuses a match that appears more than once unless you pass `all=true`, so an
agent cannot silently half-apply a rename. `deploy_pull` runs the tests first and resets
back to the previous SHA if they fail.

## 4. REST mirror (for non-MCP agents)

| Endpoint | Method | Does |
| --- | --- | --- |
| `/connector/status` | GET | identity + honest disk/RAM + video counts + tool list |
| `/connector/logs?limit=&level=&category=&q=` | GET | ring buffer, filterable |
| `/connector/tools` | GET | MCP tool schemas as JSON |
| `/connector/files?path=&list=1&offset=&limit=` | GET | read or list one path |
| `/connector/files` | POST / PUT | `{path, content, mode}` write |
| `/connector/files` | PATCH | `{path, find, replace, all}` edit |
| `/connector/call` | POST | `{name, arguments}` — invoke any MCP tool |
| `/connector/sync` | POST | `{branch, runTests, restart}` |
| `/connector/exec` | POST | `{command, timeoutMs}` (needs exec enabled) |
| `/connector/env` | POST | `{action:'get'\|'set', updates, restart}` |
| `/connector/restart` | POST | schedule a restart |

## 5. GitHub Actions relay (when the agent is Copilot)

Repo secrets `VPS_CONNECTOR_URL`, `VPS_CONNECTOR_TOKEN` (both printed by `nsnode connector`),
then trigger `.github/workflows/vps-control.yml` with `action` = `status | sync | logs |
restart | exec`. Copilot can trigger it with `gh workflow run vps-control.yml -f action=sync`,
which is useful because the runner talks **outbound** to your node — no inbound port,
no tunnel through the agent's network. The workflow is `workflow_dispatch` only, so an
ordinary push costs zero Action minutes.

## 6. Hardening checklist

1. **HTTPS only.** The token is a bearer credential; over plain HTTP it is sniffable.
   `nsnode tunnel` gives you `https://…trycloudflare.com` in one command.
2. Keep `CONNECTOR_ALLOW_EXEC=0` unless the agent genuinely needs a shell; `fs_*` +
   `deploy_pull` cover most edit-and-deploy loops.
3. Set `CONNECTOR_READONLY=1` for review-only sessions ("read my code and tell me
   what is wrong") — the agent can read everything and change nothing.
4. Prefer `CONNECTOR_ROOT=.` scoped to the app, not `/`.
5. Rotate: blank `CONNECTOR_TOKEN` in `.env` and restart — the endpoints go back to 404.
6. Watch the audit trail: every write, edit, exec and env change is logged as
   `connector` with the caller IP — `nsnode logs`, `GET /api/logs`, or `logs_tail`.
7. Set `DISK_QUOTA_GB` too, otherwise `/connector/status` can only report the host
   filesystem (see `docs/API.md`).

## 7. Troubleshooting

| Symptom | Cause |
| --- | --- |
| `404` on `/mcp` | `CONNECTOR_TOKEN` is blank — connector disabled by design |
| `401` | wrong/missing token (header `Authorization: Bearer …` or `X-Connector-Token`) |
| `429` | `CONNECTOR_RATE_PER_MIN` exceeded; `Retry-After` header tells you when |
| tool missing from `tools/list` | it is switched off (`shell_exec` needs `CONNECTOR_ALLOW_EXEC=1`) |
| "path escapes the workspace root" | you asked for something outside `CONNECTOR_ROOT`, or through a symlink |
| write rejected on a valid file | path matches the deny list (`.env`, `*.pem`, `.git/`, `node_modules/`) |
| Claude says "server requires authentication" | it sent no header — use `--header` / `headers` in the config |
| node does not come back after `deploy_pull` | restart suppressed (`CONNECTOR_ALLOW_RESTART=0`) or tests rolled it back — check `nsnode logs` |
