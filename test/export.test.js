'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { portCallsCsv, csvCell } = require('../src/server');
const { byHour, byDay } = require('../src/timeseries');

test('CSV cells are quoted when needed and formulas are neutralised', () => {
  assert.equal(csvCell(null), '');
  assert.equal(csvCell(42), '42');
  assert.equal(csvCell('BLUE STAR'), 'BLUE STAR');
  assert.equal(csvCell('A, B'), '"A, B"');
  assert.equal(csvCell('SAY "HI"'), '"SAY ""HI"""');
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell('-1'), "'-1");
});

test('port calls CSV has a header and one line per call', () => {
  const csv = portCallsCsv([{ mmsi: 1, name: 'X', arrival: 'a', arrivalKnown: 1, dwellMin: null }]);
  const lines = csv.trim().split('\r\n');
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^mmsi,imo,name,category,terminal,arrival_utc/);
  assert.equal(lines[1], '1,,X,,,a,,1,,');
});

test('arrivals are bucketed by local hour and day in Greece', () => {
  const now = new Date('2026-10-12T07:30:00Z'); // 10:30 in Athens (UTC+3)
  const times = ['2026-10-12T07:05:00Z', '2026-10-12T06:59:00Z', '2026-10-11T21:30:00Z', '2026-10-05T12:00:00Z'];
  const hours = byHour(times, { timeZone: 'Europe/Athens', now });
  assert.equal(hours.length, 24);
  assert.deepEqual({ ...hours[23] }, { start: '2026-10-12T07:00:00.000Z', label: '10:00', count: 1 });
  assert.equal(hours[22].count, 1);
  assert.equal(hours[22].label, '09:00');
  const days = byDay(times, { timeZone: 'Europe/Athens', now });
  assert.deepEqual(days.map((d) => d.day), ['2026-10-06', '2026-10-07', '2026-10-08', '2026-10-09',
    '2026-10-10', '2026-10-11', '2026-10-12']);
  // 21:30 UTC on the 11th is 00:30 on the 12th in Athens.
  assert.equal(days[6].count, 3);
  assert.equal(days[6].label, 'Mon 12');
  assert.equal(days.reduce((n, d) => n + d.count, 0), 3, 'the 5th is outside the week');
});
