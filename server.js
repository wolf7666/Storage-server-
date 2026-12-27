'use strict';

const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const { loadConfig } = require('./src/config');
const { createApp } = require('./src/app');

function startServer(overrides = {}) {
  const config = loadConfig(__dirname, overrides);
  const handler = createApp(config);

  const wrapped = (req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      }
      if (!res.writableEnded) {
        res.end(JSON.stringify({ error: err?.message || 'Internal server error' }));
      }
    });
  };

  let server;
  let scheme = 'http';
  if (config.tlsCertFile && config.tlsKeyFile && fs.existsSync(config.tlsCertFile) && fs.existsSync(config.tlsKeyFile)) {
    server = https.createServer({
      cert: fs.readFileSync(config.tlsCertFile),
      key: fs.readFileSync(config.tlsKeyFile),
    }, wrapped);
    scheme = 'https';
  } else {
    server = http.createServer(wrapped);
  }

  server.requestTimeout = 0;
  server.headersTimeout = 60 * 1000;

  server.listen(config.port, config.host, () => {
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : config.port;
    console.log(`[night-storage-node] listening on ${scheme}://${config.host}:${activePort}`);
  });

  return { server, config };
}

if (require.main === module) {
  startServer();
}

module.exports = { startServer };
