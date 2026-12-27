'use strict';

const crypto = require('node:crypto');

async function sendSignedWebhook(url, payload, secret = '') {
  if (!/^https?:\/\//i.test(String(url || ''))) return false;
  const body = JSON.stringify(payload);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = secret
    ? crypto.createHmac('sha256', String(secret)).update(`${ts}.${body}`).digest('hex')
    : '';
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(sig ? { 'x-node-timestamp': ts, 'x-node-signature': sig } : {}),
    },
    body,
  });
  return res.ok;
}

module.exports = { sendSignedWebhook };
