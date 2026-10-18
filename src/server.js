'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Bodies smaller than this are sent as they are: compressing them saves nothing.
const GZIP_MIN_BYTES = 1024;
const COMPRESSIBLE = /^(text\/|application\/(json|javascript))|image\/svg/;

/** Sends a body, gzip-compressed when the client accepts it and it is worth it. */
function send(req, res, status, headers, body) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const accepts = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const out = { ...headers, Vary: 'Accept-Encoding' };
  if (accepts && data.length >= GZIP_MIN_BYTES && COMPRESSIBLE.test(headers['Content-Type'] || '')) {
    res.writeHead(status, { ...out, 'Content-Encoding': 'gzip' });
    return res.end(zlib.gzipSync(data, { level: 6 }));
  }
  res.writeHead(status, out);
  return res.end(data);
}

function sendJson(req, res, status, body) {
  return send(req, res, status,
    { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, JSON.stringify(body));
}

// Spreadsheet programs treat cells starting with these characters as formulas;
// vessel names come from the vessels themselves, so they are neutralised.
const FORMULA_START = /^[=+\-@\t\r]/;

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (typeof value === 'string' && FORMULA_START.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const CSV_COLUMNS = [
  ['mmsi', 'mmsi'], ['imo', 'imo'], ['name', 'name'], ['category', 'category'], ['terminal', 'terminal'],
  ['arrival_utc', 'arrival'], ['departure_utc', 'departure'], ['arrival_known', 'arrivalKnown'],
  ['time_in_port_min', 'dwellMin'], ['anchor_wait_min', 'anchorWaitMin'],
];

function portCallsCsv(rows) {
  const lines = [CSV_COLUMNS.map(([header]) => header).join(',')];
  for (const row of rows) lines.push(CSV_COLUMNS.map(([, key]) => csvCell(row[key])).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return sendJson(req, res, 404, { error: 'Not found' });
  fs.readFile(file, (err, data) => {
    if (err) return sendJson(req, res, 404, { error: 'Not found' });
    return send(req, res, 200, {
      'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
      // Revalidate on every load so a new version is picked up straight away.
      'Cache-Control': 'no-cache',
    }, data);
  });
}

/**
 * `detector` (optional) adds provisional arrivals to the live vessels;
 * `feed` (optional) is the AIS feed, whose status() reports when data last came in.
 */
function createServer({ store, config, mode, counters, detector = null, feed = null }) {
  const feedStatus = () => (feed && feed.status ? feed.status() : null);
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;

    if (req.method !== 'GET') return sendJson(req, res, 405, { error: 'Method not allowed' });

    try {
      if (pathname === '/api/config') {
        return sendJson(req, res, 200, {
          mode,
          terminals: config.terminals,
          anchorage: config.anchorage,
          streamBox: config.streamBox,
          liveWindowMin: config.liveWindowMin,
        });
      }
      if (pathname === '/api/vessels') {
        const vessels = store.liveVessels(config.liveWindowMin);
        if (detector) {
          for (const v of vessels) v.arriving = v.inPort ? null : detector.arriving(v.mmsi);
        }
        return sendJson(req, res, 200, vessels);
      }
      const track = pathname.match(/^\/api\/vessels\/(\d{9})\/track$/);
      if (track) {
        const hours = Math.min(Math.max(Number(url.searchParams.get('hours')) || 6, 1), 48);
        return sendJson(req, res, 200, store.track(Number(track[1]), hours));
      }
      const history = pathname.match(/^\/api\/vessels\/(\d{9})\/history$/);
      if (history) {
        const mmsi = Number(history[1]);
        const vessel = store.vessel(mmsi);
        if (!vessel) return sendJson(req, res, 404, { error: 'Unknown vessel' });
        // Track points are kept for retentionDays, so that is the longest useful period.
        const maxHours = config.retentionDays * 24;
        const hours = Math.min(Math.max(Number(url.searchParams.get('hours')) || 24, 1), maxHours);
        return sendJson(req, res, 200, { vessel, hours, maxHours, ...store.history(mmsi, hours) });
      }
      if (pathname === '/api/stats') {
        return sendJson(req, res, 200, { ...store.stats(config.liveWindowMin), feed: feedStatus() });
      }
      if (pathname === '/api/port-calls.csv') {
        const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 365);
        const rows = store.portCalls(days, { includeService: url.searchParams.get('all') === '1' });
        const day = new Date().toISOString().slice(0, 10);
        // The byte-order mark makes Excel read the file as UTF-8.
        return send(req, res, 200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="piraeus-port-calls-${day}.csv"`,
          'Cache-Control': 'no-store',
        }, `\uFEFF${portCallsCsv(rows)}`);
      }
      if (pathname === '/api/health') {
        return sendJson(req, res, 200, { ok: true, mode, ...counters, feed: feedStatus() });
      }
      if (pathname.startsWith('/api/')) return sendJson(req, res, 404, { error: 'Not found' });
      return serveStatic(req, res, pathname);
    } catch (err) {
      console.error(err);
      return sendJson(req, res, 500, { error: 'Internal error' });
    }
  });
}

module.exports = { createServer, portCallsCsv, csvCell };
