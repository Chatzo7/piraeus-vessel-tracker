'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');
const { Store } = require('../src/store');
const { createServer } = require('../src/server');
const config = require('../src/config');

function get(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ res, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('responses are gzip-compressed when the client accepts it, and report the feed', async (t) => {
  const store = new Store(':memory:');
  const lastMessageAt = '2026-10-18T10:00:00.000Z';
  const feed = { status: () => ({ connected: true, lastMessageAt, reconnects: 2 }) };
  const detector = { arriving: () => null };
  const server = createServer({ store, config, mode: 'live', counters: {}, feed, detector });
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => server.close());
  const { port } = server.address();

  const plain = await get(port, '/app.js');
  assert.equal(plain.res.headers['content-encoding'], undefined);
  const gz = await get(port, '/app.js', { 'Accept-Encoding': 'gzip, deflate' });
  assert.equal(gz.res.headers['content-encoding'], 'gzip');
  assert.ok(gz.body.length < plain.body.length / 2);
  assert.deepEqual(zlib.gunzipSync(gz.body), plain.body);

  const stats = JSON.parse((await get(port, '/api/stats')).body);
  assert.equal(stats.feed.lastMessageAt, lastMessageAt);
  const health = JSON.parse((await get(port, '/api/health')).body);
  assert.equal(health.feed.reconnects, 2);
});
