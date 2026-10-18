'use strict';

const { pointInPolygon } = require('./geo');

/**
 * Detects stays at anchor off the port.
 *
 * A stay starts when a vessel inside the anchorage polygon (and outside every
 * port area) is at or below anchorSpeedKnots. It ends when the vessel has been
 * under way (above underwaySpeedKnots) or outside the anchorage for
 * endReports reports in a row; the end time is the first of those reports.
 *
 * Like the port-call detector, it holds only open stays in memory and can be
 * seeded from the database.
 */
class AnchorageDetector {
  constructor({ polygon, inPortArea, anchorSpeedKnots = 0.5, underwaySpeedKnots = 2, endReports = 2 },
    openStays = []) {
    this.polygon = polygon;
    this.inPortArea = inPortArea;
    this.anchorSpeed = anchorSpeedKnots;
    this.underwaySpeed = underwaySpeedKnots;
    this.endReports = endReports;
    this.open = new Map(openStays.map((s) => [s.mmsi, { start: s.start, away: 0, leftAt: null }]));
  }

  isAtAnchor(mmsi) {
    return this.open.has(mmsi);
  }

  inAnchorage(lat, lon) {
    return pointInPolygon(lat, lon, this.polygon) && !this.inPortArea(lat, lon);
  }

  /** Returns an event ({type:'anchor-start'|'anchor-end', mmsi, time}) or null. */
  update({ mmsi, lat, lon, sog, time }) {
    const stay = this.open.get(mmsi);
    const known = sog !== null && sog !== undefined;

    if (!stay) {
      if (!known || sog > this.anchorSpeed || !this.inAnchorage(lat, lon)) return null;
      this.open.set(mmsi, { start: time, away: 0, leftAt: null });
      return { type: 'anchor-start', mmsi, time };
    }

    const away = (known && sog > this.underwaySpeed) || !this.inAnchorage(lat, lon);
    if (!away) {
      stay.away = 0;
      stay.leftAt = null;
      return null;
    }
    stay.away += 1;
    if (stay.away === 1) stay.leftAt = time;
    if (stay.away < this.endReports) return null;
    this.open.delete(mmsi);
    return { type: 'anchor-end', mmsi, time: stay.leftAt, start: stay.start };
  }
}

module.exports = { AnchorageDetector };
