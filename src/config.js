'use strict';

const { TERMINALS, ANCHORAGE } = require('./zones');

// Area streamed from AISStream: the Saronic Gulf around Piraeus.
// Each corner is [latitude, longitude].
const STREAM_BOX = [
  [37.55, 23.25],
  [38.05, 23.8],
];

const config = {
  port: Number(process.env.PORT) || 3000,
  dbPath: process.env.DB_PATH || 'data/tracker.db',
  aisApiKey: process.env.AISSTREAM_API_KEY || '',
  timeZone: 'Europe/Athens',
  streamBox: STREAM_BOX,
  // Port terminals, each with a berth zone and a wider port area (src/zones.js).
  terminals: TERMINALS,
  anchorage: ANCHORAGE,
  // A call starts when a vessel inside a berth zone is at or below this speed (knots):
  // at that point it is a few minutes from tying up.
  approachSpeedKnots: 3,
  // ...and that arrival is confirmed once it stops (at or below this speed, or AIS
  // status "moored") within confirmMinutes. Vessels that only pass slowly do not count.
  stopSpeedKnots: 0.5,
  confirmMinutes: 30,
  // A call ends after this many reports in a row outside every port area, while moving.
  departureReports: 2,
  // At anchor: inside the anchorage at or below this speed; under way again above the second.
  anchorSpeedKnots: 0.5,
  underwaySpeedKnots: 2,
  // An anchorage stay that ended at most this long before an arrival counts as waiting for it.
  anchorLinkHours: 12,
  // Store at most one track point per vessel per this many seconds.
  trackIntervalSec: 60,
  // Vessels not heard from for this long are hidden from the live map.
  liveWindowMin: 30,
  // Track points older than this are deleted.
  retentionDays: 7,
};

module.exports = config;
