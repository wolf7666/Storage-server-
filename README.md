# Agent Gateway

**Install this on a VPS. It hands you a token. You give that token to an AI agent —
Claude, Copilot, Codex, Cursor, or your own — and the agent can work on your server:
read and write files, run commands, pull and deploy code.**

That's the whole product. There is no dashboard, no login page, no video library.
One Node process, zero runtime dependencies, ~22 tools over MCP.

```
Claude / Copilot / Codex  ──HTTPS──►  gateway (your VPS)  ──►  your files, shell, git
                                        ▲
                                     token + scopes
```

## 60-second start

```bash
curl -fsSL https://raw.githubusercontent.com/wolf7666/Storage-server-/main/install.sh | bash
```

The installer ends with something like:

```
  AGENT GATEWAY IS LIVE
  Endpoint     https://skilled-graduate-bright-activists.trycloudflare.com
  MCP          https://…/mcp

  ── YOUR TOKEN (shown once — store it in your password manager) ──────
  Zm9vYmFyLWJhemlseC0uLi4
```

Paste it into your agent:

```bash
claude mcp add --transport http vps https://<host>/mcp --header "Authorization: Bearer <TOKEN>"
```

Then talk to it:

> *List the files on my VPS, find why the app fails, fix it, run the tests, deploy.*

The agent's first call is usually `gateway_status`: it reports the workspace, the git
HEAD, what your token may do, and honest disk/RAM numbers.

## What the agent gets

| | |
| --- | --- |
| **Files** | list, read, regex search, write, find/replace, move, delete, mkdir — anywhere under `GATEWAY_ROOT`, atomic writes, "don't clobber what you didn't read" checks |
| **Shell** | `shell_exec` with timeout, output caps and a scrubbed environment (no secrets leak into child processes) |
| **Git** | status, log, diff, and `deploy_pull`: fetch → reset → `npm test` → **automatic rollback if the tests fail** → restart |
| **Credentials** | mint/revoke scoped tokens for other agents (`admin` scope) |
| **Observability** | status, resources, and the audit log of every action, including rejected ones |

`read` · `write` · `exec` · `deploy` · `admin` — scopes decide what a token even *sees* in
`tools/list`, and the server re-checks each call. `GATEWAY_ALLOW_EXEC=0` removes the shell
tool entirely. Path confinement is enforced by `realpath` comparison, so `..`, absolute
escapes and symlinks out of the workspace are rejected, and `.env`, `.git/`, `node_modules/`,
`*.pem`, `*.key` and the credential file are protected even inside the root.

## Docs

- **[docs/GATEWAY.md](docs/GATEWAY.md)** — install details, every client config (Claude,
  Copilot, Codex, VS Code, raw curl), the full tool table, security model, operations,
  troubleshooting.
- `nsnode connect` prints your live endpoint + config; `nsnode token list` shows who can
  reach the box.

## Development

```bash
node server.js        # boots, prints the banner, listens on $PORT
npm test              # 15 integration tests: HTTP against a real server, no mocks
node tools/token-cli.js add --label me --scopes read,write --print-token
```

Tests cover: first-run credential minting (and that the plaintext never hits disk),
401/403 on every route, scope filtering of `tools/list`, the full file round-trip,
path traversal / symlink / deny-list escapes, shell timeout + env scrubbing + the exec kill
switch, masked `.env` editing, token mint/rotate/revoke (including the CLI hot-reloading
into the live server), deploy branch validation, the restart switch, the audit trail,
signed file links, and rate limiting.

## Requirements

Node ≥ 20 (the installer gets it for you), git, and outbound HTTPS if you want the
Cloudflare tunnel. No inbound ports need to be opened for that tunnel to work.

## Honest notes

- **This is remote administration by design.** The token holder can edit your files and,
  with the `exec` scope, run commands as the service user. Treat the token like an SSH key.
- **Tokens are unrecoverable by design** — only SHA-256 hashes are stored. Lost it?
  `nsnode token add --label me --print-token`.
- **Never commit `.env` or `gateway-credentials.json`.** Both are gitignored; this repo is
  public.
- **Numbers are labelled.** Inside a container, disk/RAM come with `source: "quota" |
  "cgroup" | "statfs"` so you can tell your allowance from the shared host's.

MIT.
