'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/store');
const { PortCallDetector } = require('../src/portcalls');
const { AnchorageDetector } = require('../src/anchorage');
const { createPipeline } = require('../src/pipeline');
const { positionMessage, FLEET } = require('../src/demo');
const config = require('../src/config');

function setup() {
  const store = new Store(':memory:');
  const detector = new PortCallDetector({
    terminals: config.terminals,
    approachSpeedKnots: config.approachSpeedKnots,
    departureReports: config.departureReports,
  });
  const anchorage = new AnchorageDetector({
    polygon: config.anchorage,
    inPortArea: (lat, lon) => detector.inPortArea(lat, lon),
  });
  const pipeline = createPipeline({ store, detector, anchorage, config });
  return { store, pipeline };
}

function staticMsg(mmsi, type) {
  return {
    MessageType: 'ShipStaticData',
    MetaData: { MMSI: mmsi, ShipName: 'X' },
    Message: { ShipStaticData: { Valid: true, Name: 'X', Type: type } },
  };
}

function pos(mmsi, lat, lon, sog, iso) {
  return {
    MessageType: 'PositionReport',
    MetaData: { MMSI: mmsi, ShipName: 'X', latitude: lat, longitude: lon,
      time_utc: `${iso.replace('T', ' ').replace('Z', '')} +0000 UTC` },
    Message: { PositionReport: { Valid: true, Latitude: lat, Longitude: lon, Sog: sog, Cog: 10 } },
  };
}

test('records a complete port call and reports it in the statistics', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();

  pipeline.handle(staticMsg(239000001, 70));
  pipeline.handle(pos(239000001, 37.913, 23.6, 12, t(200)));        // at sea
  pipeline.handle(pos(239000001, 37.9418, 23.6372, 0.1, t(180)));   // berthed
  pipeline.handle(pos(239000001, 37.9418, 23.6372, 0.1, t(100)));
  pipeline.handle(pos(239000001, 37.913, 23.6, 11, t(60)));         // left
  pipeline.handle(pos(239000001, 37.9, 23.59, 11, t(59)));

  const s = store.stats(config.liveWindowMin, now);
  assert.equal(s.arrivals24h, 1);
  assert.equal(s.departures24h, 1);
  assert.equal(s.inPortNow, 0);
  assert.deepEqual(s.dwellByCategory.map((r) => ({ ...r })),
    [{ category: 'Cargo', calls: 1, avgDwellMin: 120 }]);
  assert.equal(s.recentCalls[0].dwellMin, 120);
});

test('harbour craft are excluded from port-call statistics', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  pipeline.handle(staticMsg(239000002, 52)); // tug
  pipeline.handle(pos(239000002, 37.9418, 23.6372, 0, new Date(now - 60000).toISOString()));
  const s = store.stats(config.liveWindowMin, now);
  assert.equal(s.inPortNow, 0);
  assert.equal(s.liveVessels, 1);
});

test('stores at most one track point per interval', () => {
  const { store, pipeline } = setup();
  const base = Date.now() - 10 * 60000;
  for (let i = 0; i < 20; i += 1) {
    pipeline.handle(pos(239000003, 37.8, 23.5 + i * 0.001, 10, new Date(base + i * 10000).toISOString()));
  }
  // 20 reports over 190 seconds -> one point per 60 s
  assert.equal(store.track(239000003, 1).length, 4);
});

test('the demo feed produces port calls for every scheduled ship type', () => {
  const { store, pipeline } = setup();
  const now = Date.now();
  for (const v of FLEET) pipeline.handle(staticMsg(v.mmsi, v.type));
  for (let t = now - 24 * 3600000; t <= now; t += 60000) {
    for (const v of FLEET) pipeline.handle(positionMessage(v, new Date(t)));
  }
  const s = store.stats(config.liveWindowMin, new Date(now));
  const categories = s.dwellByCategory.map((d) => d.category).sort();
  assert.deepEqual(categories, ['Cargo', 'High-speed craft', 'Passenger']);
  assert.equal(s.liveVessels, FLEET.length);
});

test('a later message without a ship type does not erase the known category', () => {
  const { store, pipeline } = setup();
  pipeline.handle(staticMsg(239000009, 37));
  pipeline.handle({ MessageType: 'StaticDataReport', MetaData: { MMSI: 239000009 },
    Message: { StaticDataReport: { Valid: true, ReportA: { Valid: true, Name: 'YACHT' } } } });
  pipeline.handle(pos(239000009, 37.8, 23.5, 3, new Date().toISOString()));
  const v = store.liveVessels(30).find((x) => x.mmsi === 239000009);
  assert.equal(v.category, 'Pleasure craft');
  assert.equal(v.name, 'YACHT');
});

test('a vessel already berthed when first seen is in port but not an arrival', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000010, 60));
  pipeline.handle(pos(239000010, 37.9418, 23.6372, 0, t(90)));   // first sighting, berthed
  pipeline.handle(pos(239000010, 37.9418, 23.6372, 0, t(60)));
  let s = store.stats(config.liveWindowMin, now);
  assert.equal(s.inPortNow, 1);
  assert.equal(s.arrivals24h, 0);

  pipeline.handle(pos(239000010, 37.913, 23.6, 14, t(20)));      // leaves
  pipeline.handle(pos(239000010, 37.9, 23.59, 14, t(19)));
  s = store.stats(config.liveWindowMin, now);
  assert.equal(s.departures24h, 1);
  assert.deepEqual(s.dwellByCategory, [], 'unknown arrival time: no dwell figure');
  assert.equal(s.recentCalls[0].dwellMin, null);
});

test('a long gap in reception also makes the arrival time unknown', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000011, 70));
  pipeline.handle(pos(239000011, 37.8, 23.5, 12, t(300)));       // at sea
  pipeline.handle(pos(239000011, 37.9418, 23.6372, 0, t(200)));  // next report: berthed, 100 min later
  const s = store.stats(config.liveWindowMin, now);
  assert.equal(s.inPortNow, 1);
  assert.equal(s.arrivals24h, 0);
});

test('time at anchor before a call is recorded as the wait for a berth', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000012, 70));
  pipeline.handle(pos(239000012, 37.85, 23.5, 12, t(400)));       // approaching, outside the anchorage
  pipeline.handle(pos(239000012, 37.902, 23.552, 0.1, t(390)));   // drops anchor
  pipeline.handle(pos(239000012, 37.902, 23.552, 0.2, t(300)));
  let s = store.stats(config.liveWindowMin, now);
  assert.equal(s.atAnchorNow, 1);
  assert.equal(s.anchoredNow[0].mmsi, 239000012);

  pipeline.handle(pos(239000012, 37.905, 23.555, 9, t(270)));     // under way
  pipeline.handle(pos(239000012, 37.92, 23.565, 9, t(265)));
  pipeline.handle(pos(239000012, 37.9545, 23.5835, 0.5, t(240))); // berths at the container terminal
  s = store.stats(config.liveWindowMin, now);
  assert.equal(s.atAnchorNow, 0);
  assert.equal(s.inPortNow, 1);
  assert.equal(s.recentCalls[0].terminal, 'container');
  assert.equal(s.recentCalls[0].anchorWaitMin, 120);
  assert.deepEqual({ ...s.anchorWait }, { calls: 1, avgMin: 120 });
  assert.deepEqual(s.anchorWaitByCategory.map((r) => ({ ...r })),
    [{ category: 'Cargo', calls: 1, avgWaitMin: 120 }]);
});

test('a vessel stopped off the old port boundary is not in port', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  pipeline.handle(staticMsg(239000013, 70));
  // Open water between Perama and Psytallia: inside the old port polygon, far from any quay.
  pipeline.handle(pos(239000013, 37.948, 23.565, 0, new Date(now - 120000).toISOString()));
  pipeline.handle(pos(239000013, 37.948, 23.565, 0, new Date(now - 60000).toISOString()));
  assert.equal(store.stats(config.liveWindowMin, now).inPortNow, 0);
});

test('the demo feed includes waits at anchor', () => {
  const { store, pipeline } = setup();
  const now = Date.now();
  for (const v of FLEET) pipeline.handle(staticMsg(v.mmsi, v.type));
  for (let t = now - 24 * 3600000; t <= now; t += 60000) {
    for (const v of FLEET) pipeline.handle(positionMessage(v, new Date(t)));
  }
  const s = store.stats(config.liveWindowMin, new Date(now));
  assert.ok(s.anchorWait.calls >= 1);
  assert.ok(s.atAnchorNow >= 1, 'the tanker waits at anchor all day');
  assert.equal(s.arrivalsByHour.length, 24);
  assert.equal(s.arrivalsByHour.reduce((n, b) => n + b.count, 0) <= s.arrivalsByDay.reduce((n, b) => n + b.count, 0), true);
});

test('port calls are exported for the requested period', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000014, 60));
  pipeline.handle(pos(239000014, 37.913, 23.6, 12, t(100)));
  pipeline.handle(pos(239000014, 37.9418, 23.6372, 0.3, t(90)));
  const rows = store.portCalls(7);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].terminal, 'central');
  assert.equal(rows[0].departure, null);
  pipeline.handle(staticMsg(239000015, 52)); // tug
  pipeline.handle(pos(239000015, 37.9418, 23.6372, 0, t(80)));
  pipeline.handle(pos(239000015, 37.9418, 23.6372, 0, t(79)));
  assert.equal(store.portCalls(7).length, 1, 'harbour craft left out by default');
  assert.equal(store.portCalls(7, { includeService: true }).length, 2);
});

test('vessel history returns positions, port calls and anchor stays for the period', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000016, 70));
  pipeline.handle(pos(239000016, 37.85, 23.5, 12, t(3 * 1440)));     // 3 days ago
  pipeline.handle(pos(239000016, 37.902, 23.552, 0.1, t(600)));      // at anchor
  pipeline.handle(pos(239000016, 37.905, 23.555, 9, t(500)));
  pipeline.handle(pos(239000016, 37.92, 23.565, 9, t(499)));
  pipeline.handle(pos(239000016, 37.9545, 23.5835, 0.5, t(480)));    // berthed

  const day = store.history(239000016, 24, now);
  assert.equal(day.points.length, 5 - 1, 'the position from 3 days ago is outside 24 h');
  const [ms, lat, lon, sog] = day.points[0];
  assert.equal(ms, Date.parse(t(600)));
  assert.deepEqual([lat, lon, sog], [37.902, 23.552, 0.1]);
  assert.equal(day.anchorStays.length, 1);
  assert.equal(day.portCalls.length, 1);
  assert.equal(day.portCalls[0].terminal, 'container');
  assert.equal(day.portCalls[0].departure, null);

  assert.equal(store.history(239000016, 7 * 24, now).points.length, 5);
  assert.equal(store.vessel(239000016).category, 'Cargo');
  assert.equal(store.vessel(239000099), null);
});

function posB(mmsi, lat, lon, sog, iso) {
  return {
    MessageType: 'StandardClassBPositionReport',
    MetaData: { MMSI: mmsi, ShipName: 'SMALL', latitude: lat, longitude: lon,
      time_utc: `${iso.replace('T', ' ').replace('Z', '')} +0000 UTC` },
    Message: { StandardClassBPositionReport: { Valid: true, Latitude: lat, Longitude: lon, Sog: sog, Cog: 10 } },
  };
}

test('Class B craft are shown as small craft and left out of port-call statistics', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(posB(239000020, 37.913, 23.6, 6, t(30)));
  pipeline.handle(posB(239000020, 37.9418, 23.6372, 0, t(20)));     // stops at a quay
  const s = store.stats(config.liveWindowMin, now);
  assert.equal(s.inPortNow, 0);
  assert.equal(s.arrivals24h, 0);
  assert.deepEqual(s.liveByCategory.map((c) => c.category), ['Small craft']);
  const v = store.liveVessels(30, now)[0];
  assert.equal(v.aisClass, 'B');
  assert.equal(v.category, 'Small craft');
  assert.equal(store.portCalls(7).length, 0);
  assert.equal(store.portCalls(7, { includeService: true }).length, 1, 'still recorded, for its history');
});

test('a Class A ship stays Class A when only position data is known', () => {
  const { store, pipeline } = setup();
  pipeline.handle(pos(239000021, 37.8, 23.5, 10, new Date().toISOString()));
  assert.equal(store.liveVessels(30)[0].aisClass, 'A');
  assert.equal(store.liveVessels(30)[0].category, 'Unknown');
});

test('vessels not heard from for hours are not counted as in port now', () => {
  const { store, pipeline } = setup();
  const now = new Date();
  const t = (min) => new Date(now.getTime() - min * 60000).toISOString();
  pipeline.handle(staticMsg(239000022, 70));
  pipeline.handle(pos(239000022, 37.913, 23.6, 12, t(9 * 60)));
  pipeline.handle(pos(239000022, 37.9418, 23.6372, 0.2, t(8 * 60)));  // berthed 8 hours ago, then silence
  assert.equal(store.stats(config.liveWindowMin, now).inPortNow, 0);
  assert.equal(store.stats(config.liveWindowMin, new Date(now.getTime() - 7 * 3600000)).inPortNow, 1);
});
