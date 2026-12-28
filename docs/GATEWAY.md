# Agent Gateway

A headless server that turns one VPS into a workspace an AI agent can actually work in:
read and write files, run shell commands, pull and deploy code — over **MCP** (for
Claude, Copilot, Codex, Cursor, any MCP client) or plain **REST** (for scripts and agents
that speak HTTP).

There is no web UI. No login page. No dashboard. `install.sh` prints a token, you paste
that token into your agent, and the agent does the rest.

```
your laptop / Claude / Copilot  ──HTTPS──►  gateway on the VPS  ──►  files, shell, git
                                              (one process, zero npm deps)
```

---

## 1. Install and get credentials

```bash
# as root on the VPS
curl -fsSL https://raw.githubusercontent.com/<owner>/<repo>/main/install.sh | bash
```

or, if you already have the repo:

```bash
git clone https://github.com/<owner>/<repo> /opt/night-storage-node
cd /opt/night-storage-node && bash install.sh
```

What it does:

1. Installs Node 22 + git (skips whatever is already there).
2. Clones **or updates** the checkout — an existing `.env`, `gateway-credentials.json`
   and your files are never overwritten (`git fetch` + `reset --hard`, nothing else).
3. Writes `.env` (mode 600) with a generated signing secret and sane limits.
4. Mints the **first credential** and starts the service under systemd.
5. Opens a Cloudflare tunnel (outbound only, so no ports have to be opened) and prints
   the endpoint + client config.

The banner ends with the only copy of your token:

```
  ── YOUR TOKEN (shown once — store it in your password manager) ──────
  Zm9vYmFyLWJhemlseC0uLi4
```

It is also saved to `/root/agent-gateway-token.txt` (0600) — delete that once your agent
is connected. Nothing on disk holds the plaintext: `gateway-credentials.json` stores
SHA-256 hashes only.

### Mint, list, revoke

```bash
nsnode token list
nsnode token add --label claude-desktop --scopes read,write --print-token
nsnode token rotate <id-or-label> --print-token
nsnode token revoke <id-or-label>
nsnode connect                 # prints the endpoint + copy-paste client config
nsnode status | nsnode logs    # systemd status, log tail
```

Changes are picked up by the running process within a second — no restart needed.

---

## 2. Hand the token to an agent

Endpoint: `https://<your-host>/mcp`, header `Authorization: Bearer <TOKEN>`.

**Claude Code / Claude Desktop CLI**

```bash
claude mcp add --transport http vps https://<host>/mcp \
  --header "Authorization: Bearer <TOKEN>"
```

**Claude Desktop (`claude_desktop_config.json`)**

```json
{
  "mcpServers": {
    "vps": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer <TOKEN>" }
    }
  }
}
```

**VS Code / GitHub Copilot (`.vscode/mcp.json`)**

```json
{
  "servers": {
    "vps": {
      "type": "http",
      "url": "https://<host>/mcp",
      "headers": { "Authorization": "Bearer <TOKEN>" }
    }
  }
}
```

**Codex (`~/.codex/config.toml`)**

```toml
[mcp_servers.vps]
url = "https://<host>/mcp"
http_headers = { Authorization = "Bearer <TOKEN>" }
```

**Anything else** — the transport is standard MCP Streamable HTTP: JSON-RPC 2.0 over
`POST /mcp` with `initialize`, `tools/list`, `tools/call`.

### Then just say

> "Look at the files on my VPS, find why app.js fails, fix it, run the tests and deploy."

A good first prompt: *"Call gateway_status and tell me what you are allowed to do here."*

---

## 3. Scopes

Every token carries a subset of these. `tools/list` shows only what the token may use,
and the server re-checks on every call — an agent can never reach a tool it wasn't shown.

| scope    | grants                                                                     |
| -------- | -------------------------------------------------------------------------- |
| `read`   | list, read, stat, search, status, logs, stats, signed file links           |
| `write`  | create/overwrite/edit/move/delete files, make directories, edit `.env`     |
| `exec`   | `shell_exec` (also needed for `git_status` / `git_log` / `git_diff`)        |
| `deploy` | `deploy_pull` (fetch → reset → optional tests → auto rollback → restart)    |
| `admin`  | `credentials_list` / `credentials_add` / `credentials_revoke`               |

Default from `install.sh`: `read,write,exec,deploy,admin` — full control for *you*.
Give third-party or experimental agents a narrow token instead:

```bash
nsnode token add --label experiment --scopes read,write --print-token
```

Layered on top of scopes:

| switch                    | default | effect                                                |
| ------------------------- | ------- | ----------------------------------------------------- |
| `GATEWAY_ALLOW_EXEC=0`    | `1`     | removes the shell tool entirely, for every token      |
| `GATEWAY_ALLOW_RESTART=0` | `1`     | no agent can bounce the service                       |
| `GATEWAY_NO_BOOTSTRAP=1`  | `0`     | first run mints no credential                         |
| `GATEWAY_ROOT`            | app dir | the only directory the agent can ever reach           |
| `GATEWAY_RATE_PER_MIN`    | `300`   | per-client request budget                             |

---

## 4. Tools

<details>
<summary><b>23 tools, grouped</b></summary>

| tool               | scope    | arguments |
| ------------------ | -------- | --------- |
| `gateway_status`   | read     | — |
| `system_stats`     | read     | — |
| `fs_list`          | read     | `path`, `recursive`, `depth`, `limit`, `glob` |
| `fs_read`          | read     | `path`, `offset`, `limit` (lines) |
| `fs_stat`          | read     | `path` |
| `fs_search`        | read     | `pattern` (regex), `path`, `glob`, `ignoreCase`, `maxResults` |
| `file_link`        | read     | `path`, `ttlSec` → signed URL for a browser |
| `logs_tail`        | read     | `limit`, `level`, `category`, `search` |
| `fs_write`         | write    | `path`, `content`, `mode` (`overwrite`/`append`), `ifSha256` |
| `fs_edit`          | write    | `path`, `find`, `replace`, `all` |
| `fs_mkdir`         | write    | `path` |
| `fs_move`          | write    | `from`, `to` |
| `fs_remove`        | write    | `path`, `recursive` |
| `env_config`       | write    | `action` (`get`/`set`), `updates` |
| `shell_exec`       | exec     | `command`, `timeoutSec`, `cwd` |
| `git_status`       | read     | — |
| `git_log`          | read     | `limit` |
| `git_diff`         | read     | `staged`, `path` |
| `deploy_pull`      | deploy   | `branch`, `runTests`, `restart` |
| `service_restart`  | deploy   | — |
| `credentials_list` | admin    | — |
| `credentials_add`  | admin    | `label`, `scopes[]`, `note` |
| `credentials_revoke` | admin  | `id` |

</details>

Behaviour worth knowing:

- **`fs_write` is atomic** (temp file + rename) and refuses to clobber: pass the
  `sha256` from a previous `fs_read` as `ifSha256` and a concurrent change fails loudly.
- **`fs_edit` fails when ambiguous** — 0 matches or 2+ matches are an error, so a
  find/replace can't silently rewrite half your file. `all: true` opts in.
- **Text over text.** Reads flag `binary: true`, and writing text over a binary file is
  refused — that is the usual way an agent destroys an asset.
- **`shell_exec` output is capped** at `GATEWAY_MAX_OUTPUT_KB` with `truncated: true`,
  killed at `timeoutSec` (max 600 s) with `timedOut: true`, and reports `exitCode`.
- **Child processes get a scrubbed environment** — `GATEWAY_TOKEN`, `GATEWAY_SIGNING_SECRET`
  and anything matching `TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY` never reach the shell.
- **`deploy_pull` rolls itself back.** `fetch → reset --hard FETCH_HEAD → npm test`; on
  failure it resets to the previous SHA and reports `rolledBack: true`. A restart is only
  scheduled when HEAD actually moved.

---

## 5. REST mirror

Same tools, no JSON-RPC, handy for `curl` and non-MCP agents:

```bash
AUTH='Authorization: Bearer <TOKEN>'

curl -s -H "$AUTH" $G/api/tools                      # tools this token may call
curl -s -H "$AUTH" "$G/api/fs/list?path=/&recursive=1"
curl -s -H "$AUTH" "$G/api/fs/read?path=src/app.js&limit=80"
curl -s -H "$AUTH" "$G/api/fs/search?pattern=TODO&glob=*.js"
curl -s -H "$AUTH" -X POST $G/api/fs/write -H 'content-type: application/json' \
     -d '{"path":"notes.md","content":"# from curl\n"}'
curl -s -H "$AUTH" -X POST $G/api/exec -H 'content-type: application/json' \
     -d '{"command":"npm test","timeoutSec":300}'
curl -s -H "$AUTH" -X POST $G/api/deploy -H 'content-type: application/json' -d '{}'
curl -s -H "$AUTH" "$G/api/logs?category=audit&limit=50"
curl -s $G/health                                    # public liveness + resources
```

`POST /api/tools/call` with `{"name":"…","arguments":{…}}` reaches every tool, including
the ones with no dedicated route.

---

## 6. What the agent cannot do

The confinement is a whitelist of *shape*, not a blacklist of names:

- **Nothing outside `GATEWAY_ROOT` is reachable.** `..`, absolute paths that point
  elsewhere, and symlinks that leave the root are rejected (`realpath` compared, not
  string-prefixed). `fs_write /etc/passwd` fails; it does not quietly write elsewhere.
- **Protected inside the root**: `.env` reads are allowed only through `env_config`
  (secret-shaped values come back masked); `.git/`, `node_modules/`, `.venv/`,
  `__pycache__/` are hidden from listings and searches; `.env*`, `*.pem`, `*.key`,
  `id_rsa`, `.netrc`, `.npmrc`, `*.kdbx`, and the credential file itself are hard-denied
  for both read and write. Add your own with `GATEWAY_DENY_GLOBS='backups/*,*.sql'`.
- **No token ever comes back out.** `credentials_list` returns labels and scopes; hashes
  are stripped before the response is built.
- **Revocation is immediate** (next request), and a revoked/unknown token is a 401 with
  no body-processing side effects.
- **Every mutating call is audited** — `logs_tail` / `GET /api/logs` shows
  `audit fs.write by owner#a1b2c3 from 203.0.113.9: notes.md 1.2KB`, including rejected
  attempts and failed authentications.

Realistic residual risk, stated plainly: with the `exec` scope an agent can run anything
your service user can run — that is the point of the product. Consequences:

- Run the gateway as an unprivileged user if you don't want root-level agency
  (`User=debian` in the systemd unit; the installer uses root for tunnel/systemd control).
- Give exploratory agents `read,write` and keep `exec`/`deploy` for your own token.
- Serve it over HTTPS only. The tunnel the installer starts is HTTPS by default.
- Rotate (`nsnode token rotate`) whenever a token leaves your machine, and revoke the
  ones you stop using — `nsnode token list` shows last-used timestamps.

---

## 7. GitHub-side control (no inbound ports at all)

`.github/workflows/vps-control.yml` relays `status | sync | logs | restart | exec` to the
gateway from a GitHub-hosted runner. Set the repo secrets `VPS_GATEWAY_URL` and
`VPS_GATEWAY_TOKEN`, then trigger it manually — useful for Copilot-on-GitHub agents and
for a deploy trail you can read later. Token minting is deliberately **not** a workflow:
Actions logs on a public repo are public, so a printed token would be a leaked token.

---

## 8. Operations

```bash
nsnode status            # is it running?
nsnode logs              # follow the audit log
nsnode token list        # who can reach this box
journalctl -u night-storage -f
systemctl restart night-storage
```

Files on the VPS:

| path                        | what                                            |
| --------------------------- | ----------------------------------------------- |
| `/opt/night-storage-node`   | the code **and** the agent's workspace          |
| `.env`                      | config, 0600, edited by `env_config` atomically  |
| `gateway-credentials.json`  | token hashes, 0600                              |
| `/var/log/night-storage.log`| service output                                  |
| `/root/agent-gateway-token.txt` | the first token — delete when copied       |

**Upgrading** never touches your data or credentials:

```bash
cd /opt/night-storage-node && git fetch --depth 1 origin && git reset --hard FETCH_HEAD && nsnode restart
```

### Resource reporting

Inside a container, `statfs()` reports the *shared host* filesystem, which is not your
quota. Set `DISK_QUOTA_GB` to your plan size and the gateway reports
`"source": "quota"` with the real numbers; without it you get `"source": "statfs"` and a
clear note that the figure is the host's, not yours. Same for memory (`"source":
"cgroup"` when a limit exists). No number in this project is dressed up as something it
isn't.

---

## 9. Troubleshooting

| symptom | cause / fix |
| ------- | ----------- |
| `401 invalid or missing bearer token` | header must be `Authorization: Bearer <token>`; check `nsnode token list`. |
| `403 not permitted: fs_write requires the 'write' scope` | the token is scoped narrower than the tool. Mint a better one, don't reuse the read-only one. |
| tool missing from `tools/list` | scope, or a feature switch (`GATEWAY_ALLOW_EXEC=0` hides `shell_exec`). |
| `path escapes the workspace root` | you passed a path outside `GATEWAY_ROOT`; use `/` for the root. |
| `429 rate limit exceeded` | lower your agent's request rate or raise `GATEWAY_RATE_PER_MIN`. |
| agent connects but nothing happens | MCP clients need `POST /mcp`; run `curl $G/health` and `nsnode logs` first. |
| tunnel URL changed | quick tunnels are ephemeral: `systemctl restart` re-mints it, or point `PUBLIC_URL` at a named tunnel. |
| want the token again | you can't — only its hash exists. `nsnode token rotate <label> --print-token`. |

---

## 10. Design notes

- **One process, zero runtime dependencies.** Node ≥ 20 standard library only, so the
  attack surface and the install time are both tiny.
- **Hashes at rest, plaintext once.** A stolen `gateway-credentials.json` gives an
  attacker hashes they must brute-force (32 random bytes) — not working tokens.
- **Fail closed.** A tool that isn't visible can't be called, even if you hand-craft the
  JSON-RPC. Bad tokens, bad paths and bad branch names are rejected before any I/O.
- **Workspace = blast radius.** Everything an agent can touch lives under `GATEWAY_ROOT`;
  point it at a project directory, not `/`.
- **MCP is the product, REST is a courtesy.** Both dispatch through one tool table, so
  scopes and audit are identical whichever door the agent used.
