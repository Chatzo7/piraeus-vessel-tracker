'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { byHour, byDay } = require('./timeseries');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS vessels (
  mmsi          INTEGER PRIMARY KEY,
  name          TEXT,
  imo           INTEGER,
  call_sign     TEXT,
  ship_type     INTEGER,
  category      TEXT NOT NULL DEFAULT 'Unknown',
  destination   TEXT,
  length        REAL,
  lat           REAL,
  lon           REAL,
  sog           REAL,
  cog           REAL,
  heading       REAL,
  nav_status    INTEGER,
  -- 'A' or 'B': the AIS transponder class, from the messages the vessel sends.
  ais_class     TEXT,
  last_seen     TEXT,
  last_track_at TEXT
);

CREATE TABLE IF NOT EXISTS positions (
  id    INTEGER PRIMARY KEY,
  mmsi  INTEGER NOT NULL,
  lat   REAL NOT NULL,
  lon   REAL NOT NULL,
  sog   REAL,
  cog   REAL,
  time  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_positions_mmsi_time ON positions (mmsi, time);

CREATE TABLE IF NOT EXISTS port_calls (
  id        INTEGER PRIMARY KEY,
  mmsi      INTEGER NOT NULL,
  arrival   TEXT NOT NULL,
  departure TEXT,
  -- 0 when the vessel was already berthed the first time we saw it, so the
  -- real arrival time is unknown; such calls are left out of arrival counts
  -- and dwell times.
  arrival_known INTEGER NOT NULL DEFAULT 1,
  -- Terminal id from src/zones.js (central, container, drapetsona).
  terminal  TEXT,
  -- Minutes the vessel spent at anchor just before this call, if it did.
  anchor_wait_min REAL
);
CREATE INDEX IF NOT EXISTS idx_port_calls_arrival ON port_calls (arrival);
CREATE INDEX IF NOT EXISTS idx_port_calls_open ON port_calls (mmsi) WHERE departure IS NULL;

CREATE TABLE IF NOT EXISTS anchor_stays (
  id      INTEGER PRIMARY KEY,
  mmsi    INTEGER NOT NULL,
  started TEXT NOT NULL,
  ended   TEXT
);
CREATE INDEX IF NOT EXISTS idx_anchor_stays_mmsi_end ON anchor_stays (mmsi, ended);
CREATE INDEX IF NOT EXISTS idx_anchor_stays_open ON anchor_stays (mmsi) WHERE ended IS NULL;
`;

// Calls shorter than this are treated as noise in the dwell-time statistics.
const MIN_CALL_MINUTES = 10;
// Open calls and stays of vessels not heard from for this long are not counted as current.
const STALE_HOURS = 6;
// Anchorage stays shorter than this are not counted as waiting for a berth.
const MIN_ANCHOR_MINUTES = 30;

// Harbour craft that move around the port all day are left out of port-call
// statistics; they are still shown on the map.
const SERVICE_CATEGORIES = [
  'Tug', 'Pilot', 'Port / special service', 'Search and rescue', 'Towing',
  'Military', 'Sailing', 'Pleasure craft', 'Fishing',
];
// Class B transponders are fitted to yachts and small craft, not to the ships whose
// port calls are counted; most unnamed "Unknown" vessels in the area are Class B.
const NOT_SERVICE = `COALESCE(v.category, 'Unknown') NOT IN (${SERVICE_CATEGORIES.map((c) => `'${c}'`).join(', ')})
  AND COALESCE(v.ais_class, 'A') <> 'B'`;
// Unknown Class B vessels are shown as small craft rather than as an unknown type.
const CATEGORY = (alias) => `CASE WHEN ${alias}.category = 'Unknown' AND ${alias}.ais_class = 'B'
  THEN 'Small craft' ELSE ${alias}.category END`;
const DWELL_MIN = '(julianday(pc.departure) - julianday(pc.arrival)) * 1440';

// About 1 m of precision, plenty for a track and half the size of raw AIS coordinates.
const round5 = (x) => Math.round(x * 1e5) / 1e5;

function isoMinus(now, ms) {
  return new Date(now.getTime() - ms).toISOString();
}

class Store {
  constructor(dbPath, { timeZone = 'Europe/Athens' } = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.timeZone = timeZone;
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    // Safe with WAL and much faster on Windows, where every sync is expensive.
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this.migrate();
    this.statements = new Map();
  }

  // Adds columns introduced after a database was first created.
  migrate() {
    const vesselCols = this.db.prepare('PRAGMA table_info(vessels)').all().map((c) => c.name);
    if (!vesselCols.includes('ais_class')) this.db.exec('ALTER TABLE vessels ADD COLUMN ais_class TEXT');
    const cols = this.db.prepare('PRAGMA table_info(port_calls)').all().map((c) => c.name);
    if (!cols.includes('arrival_known')) {
      this.db.exec('ALTER TABLE port_calls ADD COLUMN arrival_known INTEGER NOT NULL DEFAULT 1');
      // Calls recorded before this column existed may include vessels that were
      // already berthed at start-up, so their arrival times cannot be trusted.
      this.db.exec('UPDATE port_calls SET arrival_known = 0');
    }
    if (!cols.includes('terminal')) this.db.exec('ALTER TABLE port_calls ADD COLUMN terminal TEXT');
    if (!cols.includes('anchor_wait_min')) this.db.exec('ALTER TABLE port_calls ADD COLUMN anchor_wait_min REAL');
  }

  /** Prepared statement for sql, prepared once and reused. */
  stmt(sql) {
    let s = this.statements.get(sql);
    if (!s) {
      s = this.db.prepare(sql);
      this.statements.set(sql, s);
    }
    return s;
  }

  // --- writes -------------------------------------------------------------

  /** Runs fn inside one transaction (used for bulk loads). */
  transaction(fn) {
    this.db.exec('BEGIN');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  savePosition(p, trackIntervalSec) {
    this.stmt(`
      INSERT INTO vessels (mmsi, name, lat, lon, sog, cog, heading, nav_status, ais_class, last_seen)
      VALUES (:mmsi, :name, :lat, :lon, :sog, :cog, :heading, :navStatus, :aisClass, :time)
      ON CONFLICT (mmsi) DO UPDATE SET
        name = COALESCE(vessels.name, excluded.name),
        lat = excluded.lat, lon = excluded.lon, sog = excluded.sog, cog = excluded.cog,
        heading = excluded.heading, nav_status = excluded.nav_status,
        ais_class = COALESCE(excluded.ais_class, vessels.ais_class),
        last_seen = excluded.last_seen
      WHERE vessels.last_seen IS NULL OR excluded.last_seen >= vessels.last_seen`).run({
      mmsi: p.mmsi, name: p.name, lat: p.lat, lon: p.lon, sog: p.sog,
      cog: p.cog, heading: p.heading, navStatus: p.navStatus, aisClass: p.aisClass ?? null, time: p.time,
    });
    const row = this.stmt('SELECT last_track_at FROM vessels WHERE mmsi = ?').get(p.mmsi);
    const last = row && row.last_track_at ? Date.parse(row.last_track_at) : 0;
    if (Date.parse(p.time) - last >= trackIntervalSec * 1000) {
      this.stmt(`
        INSERT INTO positions (mmsi, lat, lon, sog, cog, time)
        VALUES (:mmsi, :lat, :lon, :sog, :cog, :time)`).run({
        mmsi: p.mmsi, lat: p.lat, lon: p.lon, sog: p.sog, cog: p.cog, time: p.time,
      });
      this.stmt('UPDATE vessels SET last_track_at = ? WHERE mmsi = ?').run(p.time, p.mmsi);
    }
  }

  saveStatic(s) {
    this.stmt(`
      INSERT INTO vessels (mmsi, name, imo, call_sign, ship_type, category, destination, length, ais_class)
      VALUES (:mmsi, :name, :imo, :callSign, :shipType, :category, :destination, :length, :aisClass)
      ON CONFLICT (mmsi) DO UPDATE SET
        ais_class = COALESCE(excluded.ais_class, vessels.ais_class),
        name = COALESCE(excluded.name, vessels.name),
        imo = COALESCE(excluded.imo, vessels.imo),
        call_sign = COALESCE(excluded.call_sign, vessels.call_sign),
        ship_type = COALESCE(excluded.ship_type, vessels.ship_type),
        category = CASE WHEN excluded.category = 'Unknown' THEN vessels.category
                        ELSE excluded.category END,
        destination = COALESCE(excluded.destination, vessels.destination),
        length = COALESCE(excluded.length, vessels.length)`).run({
      mmsi: s.mmsi, name: s.name, imo: s.imo, callSign: s.callSign, shipType: s.shipType,
      category: s.category, destination: s.destination, length: s.length, aisClass: s.aisClass ?? null,
    });
  }

  saveEvent(event) {
    switch (event.type) {
      case 'arrival':
        this.stmt(`INSERT INTO port_calls (mmsi, arrival, arrival_known, terminal, anchor_wait_min)
          VALUES (?, ?, ?, ?, ?)`).run(event.mmsi, event.time, event.arrivalKnown === false ? 0 : 1,
          event.terminal ?? null, event.anchorWaitMin ?? null);
        break;
      case 'departure':
        this.stmt('UPDATE port_calls SET departure = ? WHERE mmsi = ? AND departure IS NULL')
          .run(event.time, event.mmsi);
        break;
      case 'anchor-start':
        this.stmt('INSERT INTO anchor_stays (mmsi, started) VALUES (?, ?)').run(event.mmsi, event.time);
        break;
      case 'anchor-end':
        this.stmt('UPDATE anchor_stays SET ended = ? WHERE mmsi = ? AND ended IS NULL')
          .run(event.time, event.mmsi);
        break;
      default:
    }
  }

  /** Removes open (unfinished) port calls for the given vessels. */
  deleteOpenCalls(mmsis) {
    for (const mmsi of mmsis) {
      this.stmt('DELETE FROM port_calls WHERE mmsi = ? AND departure IS NULL').run(mmsi);
    }
  }

  /** ISO time the vessel was last heard from, or null for a new vessel. */
  lastSeen(mmsi) {
    const row = this.stmt('SELECT last_seen FROM vessels WHERE mmsi = ?').get(mmsi);
    return row ? row.last_seen : null;
  }

  /** Last known position of each vessel that has an open port call. */
  openCallPositions() {
    return this.stmt(`
      SELECT pc.mmsi, v.lat, v.lon FROM port_calls pc
      LEFT JOIN vessels v ON v.mmsi = pc.mmsi WHERE pc.departure IS NULL`).all()
      .map((r) => ({ mmsi: r.mmsi, lat: r.lat ?? null, lon: r.lon ?? null }));
  }

  /**
   * Minutes spent at anchor in the stay that ended most recently before
   * `beforeIso` (and no more than `withinHours` before it), or null if there
   * was no such stay or it was too short to count as waiting.
   */
  anchorWaitBefore(mmsi, beforeIso, withinHours) {
    const from = isoMinus(new Date(beforeIso), withinHours * 3600000);
    const row = this.stmt(`
      SELECT (julianday(ended) - julianday(started)) * 1440 AS minutes FROM anchor_stays
      WHERE mmsi = ? AND ended IS NOT NULL AND ended <= ? AND ended >= ?
      ORDER BY ended DESC LIMIT 1`).get(mmsi, beforeIso, from);
    if (!row || row.minutes < MIN_ANCHOR_MINUTES) return null;
    return Math.round(row.minutes);
  }

  /** Open calls with the vessel's last known position (lat/lon null if unknown). */
  loadOpenCalls() {
    return this.stmt(`
      SELECT pc.mmsi, pc.arrival, v.lat, v.lon FROM port_calls pc
      LEFT JOIN vessels v ON v.mmsi = pc.mmsi WHERE pc.departure IS NULL`).all()
      .map((r) => ({ mmsi: r.mmsi, arrival: r.arrival, lat: r.lat ?? null, lon: r.lon ?? null }));
  }

  loadOpenStays() {
    return this.stmt('SELECT mmsi, started FROM anchor_stays WHERE ended IS NULL').all()
      .map((r) => ({ mmsi: r.mmsi, start: r.started }));
  }

  prune(retentionDays, now = new Date()) {
    return this.stmt('DELETE FROM positions WHERE time < ?').run(isoMinus(now, retentionDays * 86400000)).changes;
  }

  // --- reads --------------------------------------------------------------

  liveVessels(windowMin, now = new Date()) {
    return this.stmt(`
      SELECT v.mmsi, v.name, v.imo, v.call_sign AS callSign, ${CATEGORY('v')} AS category, v.destination,
             v.length, v.lat, v.lon, v.sog, v.cog, v.heading, v.nav_status AS navStatus,
             v.ais_class AS aisClass, v.last_seen AS lastSeen,
             pc.arrival AS inPortSince, pc.terminal, an.started AS atAnchorSince
      FROM vessels v
      LEFT JOIN port_calls pc ON pc.mmsi = v.mmsi AND pc.departure IS NULL
      LEFT JOIN anchor_stays an ON an.mmsi = v.mmsi AND an.ended IS NULL
      WHERE v.last_seen >= ? AND v.lat IS NOT NULL
      ORDER BY v.last_seen DESC`).all(isoMinus(now, windowMin * 60000))
      .map((r) => ({ ...r, inPort: r.inPortSince !== null, atAnchor: r.atAnchorSince !== null }));
  }

  track(mmsi, hours = 6, now = new Date()) {
    return this.stmt(`
      SELECT lat, lon, sog, time FROM positions
      WHERE mmsi = ? AND time >= ? ORDER BY time`).all(mmsi, isoMinus(now, hours * 3600000));
  }

  stats(windowMin, now = new Date()) {
    const live = isoMinus(now, windowMin * 60000);
    const dayAgo = isoMinus(now, 86400000);
    const weekAgo = isoMinus(now, 7 * 86400000);
    // Vessels silent for this long are no longer counted as in port or at anchor
    // now: they may have left while the app was not running or out of reception.
    const anchorStale = isoMinus(now, STALE_HOURS * 3600000);
    const one = (sql, ...args) => this.stmt(sql).get(...args);
    const all = (sql, ...args) => this.stmt(sql).all(...args);
    const calls = `FROM port_calls pc LEFT JOIN vessels v ON v.mmsi = pc.mmsi WHERE ${NOT_SERVICE}`;
    const stays = `FROM anchor_stays an LEFT JOIN vessels v ON v.mmsi = an.mmsi WHERE ${NOT_SERVICE}`;

    const arrivalTimes = all(`SELECT pc.arrival ${calls} AND pc.arrival_known = 1 AND pc.arrival >= ?`, weekAgo)
      .map((r) => r.arrival);
    const anchorWait = one(`
      SELECT COUNT(*) AS calls, ROUND(AVG(pc.anchor_wait_min)) AS avgMin
      ${calls} AND pc.anchor_wait_min IS NOT NULL AND pc.arrival >= ?`, weekAgo);

    return {
      generatedAt: now.toISOString(),
      liveVessels: one('SELECT COUNT(*) AS n FROM vessels WHERE last_seen >= ? AND lat IS NOT NULL', live).n,
      inPortNow: one(`SELECT COUNT(*) AS n ${calls} AND pc.departure IS NULL AND v.last_seen >= ?`, anchorStale).n,
      atAnchorNow: one(`SELECT COUNT(*) AS n ${stays} AND an.ended IS NULL AND v.last_seen >= ?`, anchorStale).n,
      arrivals24h: one(`SELECT COUNT(*) AS n ${calls} AND pc.arrival_known = 1 AND pc.arrival >= ?`, dayAgo).n,
      departures24h: one(`SELECT COUNT(*) AS n ${calls} AND pc.departure >= ?`, dayAgo).n,
      arrivalsByHour: byHour(arrivalTimes, { timeZone: this.timeZone, now }),
      arrivalsByDay: byDay(arrivalTimes, { timeZone: this.timeZone, now }),
      dwellByCategory: all(`
        SELECT v.category, COUNT(*) AS calls, ROUND(AVG(${DWELL_MIN})) AS avgDwellMin
        ${calls} AND pc.arrival_known = 1 AND pc.departure IS NOT NULL AND pc.arrival >= ?
          AND ${DWELL_MIN} >= ?
        GROUP BY v.category ORDER BY calls DESC`, weekAgo, MIN_CALL_MINUTES),
      dwellByTerminal: all(`
        SELECT pc.terminal, COUNT(*) AS calls, ROUND(AVG(${DWELL_MIN})) AS avgDwellMin
        ${calls} AND pc.arrival_known = 1 AND pc.departure IS NOT NULL AND pc.arrival >= ?
          AND ${DWELL_MIN} >= ? AND pc.terminal IS NOT NULL
        GROUP BY pc.terminal ORDER BY calls DESC`, weekAgo, MIN_CALL_MINUTES),
      anchorWait: { calls: anchorWait.calls, avgMin: anchorWait.avgMin },
      anchorWaitByCategory: all(`
        SELECT v.category, COUNT(*) AS calls, ROUND(AVG(pc.anchor_wait_min)) AS avgWaitMin
        ${calls} AND pc.anchor_wait_min IS NOT NULL AND pc.arrival >= ?
        GROUP BY v.category ORDER BY calls DESC`, weekAgo),
      anchoredNow: all(`
        SELECT an.mmsi, v.name, v.category, an.started AS since
        ${stays} AND an.ended IS NULL AND v.last_seen >= ?
        ORDER BY an.started LIMIT 10`, anchorStale),
      liveByCategory: all(`
        SELECT ${CATEGORY('vessels')} AS category, COUNT(*) AS vessels FROM vessels
        WHERE last_seen >= ? AND lat IS NOT NULL GROUP BY 1 ORDER BY vessels DESC`, live),
      recentCalls: all(`
        SELECT pc.mmsi, v.name, v.category, pc.terminal, pc.arrival, pc.departure,
               (pc.arrival_known = 1) AS arrivalKnown, pc.anchor_wait_min AS anchorWaitMin,
               CASE WHEN pc.departure IS NULL OR pc.arrival_known = 0 THEN NULL
                    ELSE ROUND(${DWELL_MIN}) END AS dwellMin
        ${calls} ORDER BY COALESCE(pc.departure, pc.arrival) DESC LIMIT 15`),
    };
  }

  /** Stored details of one vessel, live or not, or null if it was never seen. */
  vessel(mmsi) {
    return this.stmt(`
      SELECT v.mmsi, v.name, v.imo, v.call_sign AS callSign, ${CATEGORY('v')} AS category, v.destination,
             v.length, v.ais_class AS aisClass, v.last_seen AS lastSeen
      FROM vessels v WHERE v.mmsi = ?`).get(mmsi) || null;
  }

  /**
   * Position history of one vessel for the last `hours` hours, with the port
   * calls and anchorage stays that overlap that period. Points are compact
   * arrays [timeMs, lat, lon, sog, cog], oldest first, to keep a week small.
   */
  history(mmsi, hours, now = new Date()) {
    const since = isoMinus(now, hours * 3600000);
    const points = this.stmt(`
      SELECT time, lat, lon, sog, cog FROM positions
      WHERE mmsi = ? AND time >= ? ORDER BY time`).all(mmsi, since)
      .map((p) => [Date.parse(p.time), round5(p.lat), round5(p.lon), p.sog, p.cog]);
    const portCalls = this.stmt(`
      SELECT arrival, departure, terminal, (arrival_known = 1) AS arrivalKnown,
             anchor_wait_min AS anchorWaitMin
      FROM port_calls WHERE mmsi = ? AND (departure IS NULL OR departure >= ?)
      ORDER BY arrival`).all(mmsi, since).map((c) => ({ ...c, arrivalKnown: Boolean(c.arrivalKnown) }));
    const anchorStays = this.stmt(`
      SELECT started, ended FROM anchor_stays
      WHERE mmsi = ? AND (ended IS NULL OR ended >= ?) ORDER BY started`).all(mmsi, since)
      .map((a) => ({ ...a }));
    return { from: since, to: now.toISOString(), points, portCalls, anchorStays };
  }

  /** Port calls that started in the last `days` days, oldest first, for export. */
  portCalls(days, { includeService = false, now = new Date() } = {}) {
    const where = includeService ? '' : `AND ${NOT_SERVICE}`;
    return this.stmt(`
      SELECT pc.mmsi, v.imo, v.name, v.category, pc.terminal, pc.arrival, pc.departure,
             pc.arrival_known AS arrivalKnown, pc.anchor_wait_min AS anchorWaitMin,
             CASE WHEN pc.departure IS NULL OR pc.arrival_known = 0 THEN NULL
                  ELSE ROUND(${DWELL_MIN}) END AS dwellMin
      FROM port_calls pc LEFT JOIN vessels v ON v.mmsi = pc.mmsi
      WHERE pc.arrival >= ? ${where}
      ORDER BY pc.arrival`).all(isoMinus(now, days * 86400000));
  }

  close() {
    this.db.close();
  }
}

module.exports = { Store, MIN_CALL_MINUTES, MIN_ANCHOR_MINUTES, SERVICE_CATEGORIES };
