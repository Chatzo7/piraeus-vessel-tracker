'use strict';

const config = require('./config');
const { Store } = require('./store');
const { PortCallDetector } = require('./portcalls');
const { AnchorageDetector } = require('./anchorage');
const { createPipeline } = require('./pipeline');
const { startAisStream } = require('./aisstream');
const { startDemo } = require('./demo');
const { createServer } = require('./server');

const demo = process.argv.includes('--demo') || process.env.DEMO === '1';

if (!demo && !config.aisApiKey) {
  console.error(
    'No AISSTREAM_API_KEY set.\n' +
    '  - Get a free key at https://aisstream.io and put it in .env, or\n' +
    '  - run with simulated vessels: npm run demo',
  );
  process.exit(1);
}

// Demo data is kept in memory: it never mixes with real AIS data, and every
// run starts fresh because the history is replayed on start-up.
const store = new Store(demo ? ':memory:' : config.dbPath, { timeZone: config.timeZone });
const detector = new PortCallDetector(
  {
    terminals: config.terminals,
    approachSpeedKnots: config.approachSpeedKnots,
    stopSpeedKnots: config.stopSpeedKnots,
    confirmMinutes: config.confirmMinutes,
    departureReports: config.departureReports,
  },
  store.loadOpenCalls(),
);
// A call can only be open while the vessel is in port; calls left open by an
// older version with a larger port zone are removed.
const stale = detector.dropOutside(store.openCallPositions());
if (stale.length) {
  store.deleteOpenCalls(stale);
  console.log(`Removed ${stale.length} open port call(s) for vessels outside the port area`);
}
const anchorage = new AnchorageDetector(
  {
    polygon: config.anchorage,
    inPortArea: (lat, lon) => detector.inPortArea(lat, lon),
    anchorSpeedKnots: config.anchorSpeedKnots,
    underwaySpeedKnots: config.underwaySpeedKnots,
  },
  store.loadOpenStays(),
);
const pipeline = createPipeline({ store, detector, anchorage, config });

// The demo replays 24 hours of history at start-up; one transaction keeps that fast.
const feed = demo
  ? store.transaction(() => startDemo({ onMessage: pipeline.handle }))
  : startAisStream({ apiKey: config.aisApiKey, box: config.streamBox, onMessage: pipeline.handle });

const pruneTimer = setInterval(() => store.prune(config.retentionDays), 3600000);

const server = createServer({
  store, config, mode: demo ? 'demo' : 'live', counters: pipeline.counters, detector, feed,
});
server.listen(config.port, () => {
  console.log(`Piraeus Vessel Tracker (${demo ? 'demo' : 'live'}) on http://localhost:${config.port}`);
});

function shutdown() {
  feed.stop();
  clearInterval(pruneTimer);
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
