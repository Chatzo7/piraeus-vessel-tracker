'use strict';

// Buckets event times (ISO strings) by local hour and local day, so the
// charts line up with the clock in Piraeus rather than with UTC.

const HOUR = 3600000;

function partsIn(timeZone, date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: get('hour'), weekday: get('weekday') };
}

/**
 * Counts per local hour for the last `hours` hours, oldest first. Greece's UTC
 * offset is a whole number of hours, so local hours start on UTC hours.
 */
function byHour(times, { timeZone, now = new Date(), hours = 24 }) {
  const end = Math.floor(now.getTime() / HOUR) * HOUR;
  const buckets = [];
  for (let i = hours - 1; i >= 0; i -= 1) {
    const start = end - i * HOUR;
    buckets.push({ start: new Date(start).toISOString(), label: `${partsIn(timeZone, new Date(start)).hour}:00`, count: 0 });
  }
  const first = end - (hours - 1) * HOUR;
  for (const t of times) {
    const ms = Date.parse(t);
    const idx = Math.floor((ms - first) / HOUR);
    if (idx >= 0 && idx < buckets.length) buckets[idx].count += 1;
  }
  return buckets;
}

/** Counts per local calendar day for the last `days` days (today included), oldest first. */
function byDay(times, { timeZone, now = new Date(), days = 7 }) {
  const today = partsIn(timeZone, now).day;
  const [y, m, d] = today.split('-').map(Number);
  const buckets = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    // Noon UTC of each calendar day is the same calendar day in Greece.
    const noon = new Date(Date.UTC(y, m - 1, d - i, 12));
    const p = partsIn(timeZone, noon);
    buckets.push({ day: p.day, label: `${p.weekday} ${Number(p.day.slice(8))}`, count: 0 });
  }
  const index = new Map(buckets.map((b, i) => [b.day, i]));
  for (const t of times) {
    const i = index.get(partsIn(timeZone, new Date(t)).day);
    if (i !== undefined) buckets[i].count += 1;
  }
  return buckets;
}

module.exports = { byHour, byDay };
