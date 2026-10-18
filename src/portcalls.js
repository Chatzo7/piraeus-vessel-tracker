'use strict';

const { pointInPolygon, distanceMeters } = require('./geo');

// AIS navigational status 5 = moored.
const MOORED = 5;

/**
 * Detects port calls from a stream of positions.
 *
 * Each terminal has a berth zone (close to the quays) and a wider port area
 * around it (see src/zones.js).
 *
 * Arrival
 * - A vessel inside a berth zone at or below approachSpeedKnots has slowed
 *   down next to the quays: that moment is the arrival time, and the terminal
 *   is recorded. The arrival is first only provisional.
 * - It is confirmed, and reported, once the vessel stops (at or below
 *   stopSpeedKnots, or AIS status "moored") within confirmMinutes while still
 *   in the port area. A vessel that only passes slowly along the quays and
 *   leaves, or never stops, is not a port call.
 *
 * Departure
 * - A call ends when the vessel has been outside every port area for
 *   departureReports reports in a row, and is actually leaving: moving
 *   (above stopSpeedKnots, or speed unknown) or already more than
 *   jumpMeters from where it was last seen in port. A vessel lying still
 *   just on the edge of the area, whose GPS fix wanders across it, keeps its
 *   call. The departure time is the first of those reports.
 *
 * The detector holds only open and provisional calls in memory; open calls can
 * be seeded from the database so restarts do not lose them.
 */
class PortCallDetector {
  constructor({
    terminals, approachSpeedKnots, stopSpeedKnots = 0.5, confirmMinutes = 30,
    departureReports = 2, jumpMeters = 1000,
  }, openCalls = []) {
    this.terminals = terminals;
    this.approachSpeed = approachSpeedKnots;
    this.stopSpeed = stopSpeedKnots;
    this.confirmMs = confirmMinutes * 60000;
    this.departureReports = departureReports;
    this.jumpMeters = jumpMeters;
    this.open = new Map(openCalls.map((c) => [c.mmsi,
      this.newCall(c.arrival, c.lat !== null && c.lat !== undefined ? { lat: c.lat, lon: c.lon } : null)]));
    // mmsi -> { arrival, terminal, arrivalKnown }
    this.pending = new Map();
  }

  newCall(arrival, last) {
    return { arrival, outside: 0, leftAt: null, last };
  }

  /** The terminal whose berth zone contains the point, or null. */
  terminalAt(lat, lon) {
    return this.terminals.find((t) => pointInPolygon(lat, lon, t.berth)) || null;
  }

  inPortArea(lat, lon) {
    return this.terminals.some((t) => pointInPolygon(lat, lon, t.area));
  }

  isInPort(mmsi) {
    return this.open.has(mmsi);
  }

  /** Terminal id of a provisional (not yet confirmed) arrival, or null. */
  arriving(mmsi) {
    const p = this.pending.get(mmsi);
    return p ? p.terminal : null;
  }

  /**
   * Drops open calls for vessels whose last known position is outside every
   * port area (for example calls opened under an older, larger zone).
   * Returns the MMSIs that were dropped.
   */
  dropOutside(positions) {
    const dropped = [];
    for (const { mmsi, lat, lon } of positions) {
      if (this.open.has(mmsi) && lat !== null && !this.inPortArea(lat, lon)) {
        this.open.delete(mmsi);
        dropped.push(mmsi);
      }
    }
    return dropped;
  }

  stopped(sog, navStatus) {
    return navStatus === MOORED || (sog !== null && sog !== undefined && sog <= this.stopSpeed);
  }

  /**
   * Returns an event ({type:'arrival'|'departure', mmsi, time, ...}) or null.
   * `newlySeen` tells whether this is the first report after a long silence:
   * an arrival that starts then has an unknown real arrival time.
   */
  update({ mmsi, lat, lon, sog, navStatus, time }, { newlySeen = false } = {}) {
    const call = this.open.get(mmsi);
    if (call) return this.updateOpen(call, { mmsi, lat, lon, sog, time });

    const inArea = this.inPortArea(lat, lon);
    let pending = this.pending.get(mmsi);
    if (pending && (!inArea || Date.parse(time) - Date.parse(pending.arrival) > this.confirmMs)) {
      // Left again, or never stopped: it was not a port call.
      this.pending.delete(mmsi);
      pending = null;
    }

    if (!pending) {
      if (sog === null || sog === undefined || sog > this.approachSpeed) return null;
      const terminal = this.terminalAt(lat, lon);
      if (!terminal) return null;
      pending = { arrival: time, terminal: terminal.id, arrivalKnown: !newlySeen };
      this.pending.set(mmsi, pending);
    }

    if (!this.stopped(sog, navStatus)) return null;
    this.pending.delete(mmsi);
    this.open.set(mmsi, this.newCall(pending.arrival, { lat, lon }));
    return {
      type: 'arrival', mmsi, time: pending.arrival, terminal: pending.terminal,
      arrivalKnown: pending.arrivalKnown, confirmedAt: time,
    };
  }

  updateOpen(call, { mmsi, lat, lon, sog, time }) {
    if (this.inPortArea(lat, lon)) {
      call.outside = 0;
      call.leftAt = null;
      call.last = { lat, lon };
      return null;
    }
    const moving = sog === null || sog === undefined || sog > this.stopSpeed;
    const far = !call.last || distanceMeters(lat, lon, call.last.lat, call.last.lon) > this.jumpMeters;
    if (!moving && !far) {
      // Lying still just outside the edge: a wandering GPS fix, not a departure.
      return null;
    }
    call.outside += 1;
    if (call.outside === 1) call.leftAt = time;
    if (call.outside < this.departureReports) return null;
    this.open.delete(mmsi);
    return { type: 'departure', mmsi, time: call.leftAt, arrival: call.arrival };
  }
}

module.exports = { PortCallDetector, MOORED };
