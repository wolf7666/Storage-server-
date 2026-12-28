'use strict';

/**
 * Operator CLI for the credential store. The running gateway re-reads
 * gateway-credentials.json when its mtime changes, so you never have to restart
 * after adding or revoking a token.
 *
 *   nsnode token list
 *   nsnode token add --label claude --scopes read,write,exec --print-token
 *   nsnode token show <id|label>        # only works if the plaintext was saved
 *   nsnode token rotate <id|label> --print-token
 *   nsnode token revoke <id|label>
 *   nsnode token mint-url <id|label>    # prints the ready-to-paste client config
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { loadConfig } = require('../src/config');
const { CredentialStore } = require('../src/credentials');

const argv = process.argv.slice(2);
const cmd = argv[0] || 'list';

function flag(name, fallback = '') {
  const i = argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  return eq ? eq.split('=').slice(1).join('=') : fallback;
}
const hasFlag = (name) => argv.includes(`--${name}`);
const VALUE_FLAGS = new Set(['--label', '--scopes', '--note']);
/** Args that are neither the command nor a flag/flag-value. */
const positional = () => {
  const out = [];
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      if (VALUE_FLAGS.has(a)) i += 1; // skip its value
      continue;
    }
    out.push(a);
  }
  return out;
};

const config = loadConfig(ROOT, { GATEWAY_QUIET: '1' });
const store = new CredentialStore(config, { log: (level, msg) => process.stderr.write(`${level}: ${msg}\n`) });
store.refreshIfChanged(true);

function pick(idOrLabel) {
  if (!idOrLabel) die('usage: nsnode token {revoke|rotate|show} <id|label>');
  const found = store.list().find((c) => c.id === idOrLabel || c.label === idOrLabel);
  if (!found) die(`no credential with id or label '${idOrLabel}'. Known:\n` + store.list().map((c) => `  ${c.id}  ${c.label}`).join('\n'));
  return found;
}

function die(msg) {
  process.stderr.write(`${msg}\n`);
  process.exit(1);
}

function clientConfig(url) {
  return [
    '',
    'Claude Code / Claude Desktop:',
    `  claude mcp add --transport http vps ${url}/mcp \\`,
    '    --header "Authorization: Bearer <TOKEN>"',
    '',
    'VS Code (.vscode/mcp.json):',
    JSON.stringify({ servers: { vps: { type: 'http', url: `${url}/mcp`, headers: { Authorization: 'Bearer <TOKEN>' } } } }, null, 2),
    '',
    'Codex (~/.codex/config.toml):',
    `[mcp_servers.vps]\nurl = "${url}/mcp"\nhttp_headers = { Authorization = "Bearer <TOKEN>" }`,
    '',
    'curl:',
    `  curl -s ${url}/api/tools -H "Authorization: Bearer <TOKEN>"`,
  ].join('\n');
}

function main() {
  const label = flag('label', 'agent');
  const scopes = flag('scopes', config.bootstrapScopes.join(','));
  const url = String(process.env.PUBLIC_URL || `http://127.0.0.1:${config.port}`).replace(/\/$/, '');

  if (cmd === 'list') {
    const rows = store.list();
    if (!rows.length) {
      process.stdout.write('no credentials yet — nsnode token add --label me --print-token\n');
      return;
    }
    process.stdout.write(`${'ID'.padEnd(14)}${'LABEL'.padEnd(18)}${'USES'.padEnd(7)}LAST USED            SCOPES\n`);
    for (const c of rows) {
      process.stdout.write(
        `${c.id.padEnd(14)}${(c.label || '').padEnd(18)}${String(c.uses).padEnd(7)}${String(c.lastUsedAt || '-').padEnd(21)}${(c.scopes || []).join(',')}\n`,
      );
    }
    process.stdout.write(`\nfile: ${config.credentialsFile}\n`);
    return;
  }

  if (cmd === 'add') {
    const { token, credential } = store.create({ label, scopes, note: flag('note') });
    if (hasFlag('print-token')) {
      process.stdout.write(`${token}\n`);
      if (!hasFlag('quiet')) process.stderr.write(`\nscopes: ${credential.scopes.join(',')}${clientConfig(url)}\n`);
    } else {
      process.stdout.write(
        `created ${credential.id} (${credential.label}) scopes=${credential.scopes.join(',')}\n` +
          `TOKEN (one time, never shown again):\n  ${token}\n` +
          `save it:  nsnode token add ... --print-token > ~/.gateway-token && chmod 600 ~/.gateway-token${clientConfig(url)}\n`,
      );
    }
    return;
  }

  if (cmd === 'rotate') {
    const old = pick(positional()[0]);
    const { token, credential } = store.rotate(old.id);
    process.stdout.write(`${token}\n`);
    process.stderr.write(`rotated ${old.id} (${credential.label}) → new id ${credential.id}; the old token is dead now.\n`);
    return;
  }

  if (cmd === 'revoke') {
    const target = pick(positional()[0]);
    if (!store.revoke(target.id)) die('revoke failed');
    process.stdout.write(`revoked ${target.id} (${target.label}) — any request with that token now gets 401.\n`);
    return;
  }

  if (cmd === 'show') {
    const target = pick(positional()[0]);
    process.stdout.write(`${JSON.stringify(target, null, 2)}\n`);
    process.stderr.write('the plaintext token is never recoverable — only hashes are stored. Rotate to get a new one.\n');
    return;
  }

  if (cmd === 'mint-url') {
    process.stdout.write(`${url}/mcp\n`);
    return;
  }

  die(`unknown command: ${cmd}\nusage: nsnode token {list|add|rotate|revoke|show|mint-url}`);
}

main();
