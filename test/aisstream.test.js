'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startAisStream } = require('../src/aisstream');

// Stand-in for the WebSocket client: opens at once, records sockets, sends nothing by itself.
class FakeSocket extends EventTarget {
  constructor() {
    super();
    FakeSocket.all.push(this);
    setImmediate(() => this.dispatchEvent(new Event('open')));
  }

  send() {}

  close() {
    const ev = new Event('close');
    ev.code = 1000;
    setImmediate(() => this.dispatchEvent(ev));
  }

  receive(obj) {
    const ev = new Event('message');
    ev.data = JSON.stringify(obj);
    this.dispatchEvent(ev);
  }
}
FakeSocket.all = [];

const quiet = { info() {}, warn() {}, error() {} };
const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));

test('a silent connection is dropped and opened again; status reports the feed', async (t) => {
  const real = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  t.after(() => { globalThis.WebSocket = real; });

  const got = [];
  const feed = startAisStream({ apiKey: 'k', box: [], onMessage: (m) => got.push(m), log: quiet, silenceMs: 100 });
  t.after(() => feed.stop());
  await wait(20);
  assert.equal(feed.status().connected, true);
  assert.equal(feed.status().lastMessageAt, null);

  FakeSocket.all[0].receive({ MessageType: 'PositionReport' });
  assert.equal(got.length, 1);
  assert.ok(feed.status().lastMessageAt);

  await wait(1400); // silence > 100 ms: watchdog closes, client reconnects after 1 s
  assert.ok(FakeSocket.all.length >= 2, 'reconnected');
  assert.ok(feed.status().reconnects >= 1);
});
