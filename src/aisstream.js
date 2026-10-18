'use strict';

// Live feed from AISStream.io over WebSocket, using Node's built-in client.
// Docs: https://aisstream.io/documentation

const URL = 'wss://stream.aisstream.io/v0/stream';
const decoder = new TextDecoder();

/**
 * A connection can stay open while no data arrives (the server stalls). If
 * nothing comes for silenceMs, the connection is dropped and opened again.
 * The Saronic Gulf always has traffic, so two minutes of silence means trouble.
 */
function startAisStream({ apiKey, box, onMessage, log = console, silenceMs = 120000 }) {
  let socket = null;
  let stopped = false;
  let retryMs = 1000;
  let connected = false;
  let lastMessageAt = null;
  let openedAt = null;
  let reconnects = 0;

  const watchdog = setInterval(() => {
    if (!connected) return;
    const since = Date.now() - (lastMessageAt ?? openedAt);
    if (since > silenceMs) {
      log.warn(`[ais] no data for ${Math.round(since / 1000)}s; reconnecting`);
      socket.close();
    }
  }, Math.min(30000, silenceMs / 2));
  watchdog.unref?.();

  function connect() {
    socket = new WebSocket(URL);
    socket.binaryType = 'arraybuffer';

    socket.addEventListener('open', () => {
      connected = true;
      openedAt = Date.now();
      // The subscription must be sent within 3 seconds of connecting.
      socket.send(JSON.stringify({
        APIKey: apiKey,
        BoundingBoxes: [box],
        FilterMessageTypes: [
          'PositionReport', 'StandardClassBPositionReport', 'ExtendedClassBPositionReport',
          'ShipStaticData', 'StaticDataReport',
        ],
      }));
      log.info('[ais] connected to AISStream');
    });

    socket.addEventListener('message', (ev) => {
      try {
        const text = typeof ev.data === 'string' ? ev.data : decoder.decode(ev.data);
        const msg = JSON.parse(text);
        if (msg.error) {
          log.error(`[ais] server error: ${msg.error}`);
          return;
        }
        lastMessageAt = Date.now();
        // Back-off resets only once data flows, not on every open: a key the
        // server rejects right after opening must not cause a reconnect storm.
        retryMs = 1000;
        onMessage(msg);
      } catch (err) {
        log.warn(`[ais] could not parse message: ${err.message}`);
      }
    });

    socket.addEventListener('close', (ev) => {
      connected = false;
      if (stopped) return;
      reconnects += 1;
      log.warn(`[ais] connection closed (${ev.code}); retrying in ${retryMs / 1000}s`);
      setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 60000);
    });

    socket.addEventListener('error', () => {
      // 'close' follows and handles the retry.
    });
  }

  connect();

  return {
    stop() {
      stopped = true;
      clearInterval(watchdog);
      if (socket) socket.close();
    },
    status() {
      return {
        connected,
        lastMessageAt: lastMessageAt ? new Date(lastMessageAt).toISOString() : null,
        reconnects,
      };
    },
  };
}

module.exports = { startAisStream };
