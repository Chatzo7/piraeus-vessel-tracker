'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pointInPolygon } = require('../src/geo');
const { PortCallDetector, MOORED } = require('../src/portcalls');
const config = require('../src/config');

// One terminal: berth zone 0..10 inside a port area -5..15.
const terminals = [{
  id: 't1',
  name: 'Test terminal',
  berth: [[0, 0], [0, 10], [10, 10], [10, 0]],
  area: [[-5, -5], [-5, 15], [15, 15], [15, -5]],
}];
const detectorConfig = { terminals, approachSpeedKnots: 3, departureReports: 2 };
const T = (min) => new Date(Date.UTC(2026, 9, 12, 8, 0) + min * 60000).toISOString();
const at = (lat, lon, sog, min, navStatus = null) => ({ mmsi: 239000001, lat, lon, sog, navStatus, time: T(min) });
const central = config.terminals.find((t) => t.id === 'central');

test('point-in-polygon and the Piraeus zones', () => {
  assert.equal(pointInPolygon(5, 5, terminals[0].berth), true);
  assert.equal(pointInPolygon(11, 5, terminals[0].berth), false);
  assert.equal(pointInPolygon(37.9418, 23.6372, central.berth), true, 'central port quay');
  assert.equal(pointInPolygon(37.9378, 23.6205, central.area), true, 'central port entrance');
  assert.equal(pointInPolygon(37.902, 23.552, central.area), false, 'anchorage');
  for (const t of config.terminals) {
    assert.ok(t.berth.length > 10 && t.area.length > 10, t.id);
    // Every berth-zone vertex lies inside the wider port area of its terminal.
    for (const [lat, lon] of t.berth) assert.ok(pointInPolygon(lat, lon, t.area), `${t.id} ${lat},${lon}`);
  }
});

test('a call starts when the vessel slows in the berth zone, is confirmed when it stops, ends when it leaves', () => {
  const d = new PortCallDetector(detectorConfig);
  assert.equal(d.update(at(20, 20, 12, 0)), null, 'at sea');
  assert.equal(d.update(at(12, 5, 2, 1)), null, 'slow, but in the port area only');
  assert.equal(d.update(at(5, 5, 8, 2)), null, 'in the berth zone, still fast');
  assert.equal(d.update(at(5, 5, 2.5, 3)), null, 'slowed down next to the quays: provisional');
  assert.equal(d.arriving(239000001), 't1');
  assert.equal(d.update(at(5, 5.1, 1.2, 4)), null, 'still manoeuvring');
  assert.deepEqual(d.update(at(5, 5.1, 0.2, 6)), {
    type: 'arrival', mmsi: 239000001, time: T(3), terminal: 't1', arrivalKnown: true, confirmedAt: T(6),
  }, 'stopped: confirmed, with the time it slowed down in the berth zone');
  assert.equal(d.arriving(239000001), null);
  assert.equal(d.update(at(12, 6, 4, 60)), null, 'manoeuvring inside the port area keeps the call');
  assert.equal(d.update(at(20, 5, 10, 70)), null, 'first report outside');
  assert.deepEqual(d.update(at(25, 5, 10, 71)),
    { type: 'departure', mmsi: 239000001, time: T(70), arrival: T(3) });
  assert.equal(d.isInPort(239000001), false);
});

test('AIS status "moored" also confirms an arrival', () => {
  const d = new PortCallDetector(detectorConfig);
  d.update(at(5, 5, 2, 0));
  assert.equal(d.update(at(5, 5, 0.8, 2, MOORED)).type, 'arrival');
});

test('a vessel that passes slowly along the quays without stopping is not a call', () => {
  // Like CHRISTOS LIII on 12 Oct: 2.3 kn past the quays, then away at 7 kn.
  const d = new PortCallDetector(detectorConfig);
  assert.equal(d.update(at(5, 5, 2.3, 0)), null);
  assert.equal(d.update(at(5, 6, 2.1, 1)), null);
  assert.equal(d.update(at(5, 8, 4.3, 12)), null);
  assert.equal(d.update(at(20, 5, 7, 13)), null, 'left the port area');
  assert.equal(d.arriving(239000001), null, 'the provisional arrival is dropped');
  assert.equal(d.isInPort(239000001), false);
});

test('a provisional arrival that never stops expires', () => {
  const d = new PortCallDetector({ ...detectorConfig, confirmMinutes: 30 });
  d.update(at(5, 5, 2.5, 0));
  for (let m = 5; m <= 30; m += 5) d.update(at(5, 5, 2.5, m));
  assert.equal(d.update(at(5, 5, 2.5, 35)), null, 'a new provisional arrival starts at 35');
  assert.equal(d.update(at(5, 5, 0, 37)).time, T(35));
});

test('a vessel already moored when first seen has an unknown arrival time', () => {
  const d = new PortCallDetector(detectorConfig);
  const e = d.update(at(5, 5, 0, 0), { newlySeen: true });
  assert.equal(e.type, 'arrival');
  assert.equal(e.arrivalKnown, false);
});

test('a single bad position outside the port does not end the call', () => {
  const d = new PortCallDetector(detectorConfig);
  d.update(at(5, 5, 0, 1));
  assert.equal(d.update(at(40, 40, 0, 2)), null, 'GPS jump');
  assert.equal(d.update(at(5, 5, 0, 3)), null, 'back at the berth');
  assert.equal(d.update(at(40, 40, 0, 4)), null, 'another jump starts the count again');
  assert.equal(d.isInPort(239000001), true);
});

test('a vessel lying still just outside the edge keeps its call', () => {
  // Like KALLIOPI G on 12 Oct: 0 kn throughout, fix wandering a few metres across the edge.
  const d = new PortCallDetector(detectorConfig);
  d.update(at(5, 5, 0, 0));
  d.update(at(14.999, 5, 0.3, 1), {});
  for (let m = 2; m <= 12; m += 1) {
    assert.equal(d.update(at(m % 2 ? 15.0001 : 14.9999, 5, 0, m)), null);
  }
  assert.equal(d.isInPort(239000001), true);
});

test('a still vessel seen far away after a gap in reception has left', () => {
  const d = new PortCallDetector(detectorConfig);
  d.update(at(5, 5, 0, 0));
  assert.equal(d.update(at(40, 40, 0, 300)), null);
  assert.equal(d.update(at(40, 40, 0, 301)).type, 'departure', 'stopped, but kilometres from the port');
});

test('a vessel passing through without slowing down is not a call', () => {
  const d = new PortCallDetector(detectorConfig);
  assert.equal(d.update(at(5, 5, 9, 1)), null);
  assert.equal(d.update(at(20, 5, 9, 2)), null);
});

test('missing speed never starts a call', () => {
  const d = new PortCallDetector(detectorConfig);
  assert.equal(d.update(at(5, 5, null, 1)), null);
});

test('open calls survive a restart', () => {
  const d = new PortCallDetector(detectorConfig, [{ mmsi: 239000001, arrival: 't0', lat: 5, lon: 5 }]);
  assert.equal(d.isInPort(239000001), true);
  d.update(at(20, 5, 10, 5));
  assert.equal(d.update(at(21, 5, 10, 6)).arrival, 't0');
});

test('open calls for vessels outside the port area are dropped', () => {
  const d = new PortCallDetector(detectorConfig, [
    { mmsi: 1, arrival: 't0' }, { mmsi: 2, arrival: 't0' }, { mmsi: 3, arrival: 't0' },
  ]);
  const dropped = d.dropOutside([
    { mmsi: 1, lat: 5, lon: 5 }, { mmsi: 2, lat: 30, lon: 30 }, { mmsi: 3, lat: null, lon: null },
  ]);
  assert.deepEqual(dropped, [2]);
  assert.equal(d.isInPort(1), true);
  assert.equal(d.isInPort(3), true, 'unknown position: kept');
});
