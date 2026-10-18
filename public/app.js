'use strict';

const REFRESH_MS = 10000;
// Track points are stored once a minute, so refetching more often adds nothing.
const TRACK_REFRESH_MS = 60000;

const COLORS = {
  Passenger: '#2f6fdf',
  'High-speed craft': '#7b4fd6',
  Cargo: '#2e9d5b',
  Tanker: '#d64545',
  Tug: '#e08a1e',
  Pilot: '#c9a400',
  Fishing: '#16a0a0',
  Sailing: '#8a8f98',
  'Pleasure craft': '#8a8f98',
};
const OTHER_COLOR = '#6b7785';
const colorFor = (category) => COLORS[category] || OTHER_COLOR;

// Map filter groups; every category not listed falls under "Other".
const GROUPS = [
  { id: 'passenger', label: 'Passenger', color: COLORS.Passenger, categories: ['Passenger'] },
  { id: 'hsc', label: 'High-speed', color: COLORS['High-speed craft'], categories: ['High-speed craft'] },
  { id: 'cargo', label: 'Cargo', color: COLORS.Cargo, categories: ['Cargo'] },
  { id: 'tanker', label: 'Tanker', color: COLORS.Tanker, categories: ['Tanker'] },
  { id: 'harbour', label: 'Tug / pilot', color: COLORS.Tug,
    categories: ['Tug', 'Pilot', 'Towing', 'Port / special service', 'Search and rescue'] },
  { id: 'other', label: 'Other', color: OTHER_COLOR, categories: [] },
];
const groupOf = (category) => (GROUPS.find((g) => g.categories.includes(category)) || GROUPS[GROUPS.length - 1]).id;

// AIS names and destinations come from the vessels themselves: always escape.
const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const timeFmt = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Athens' });
const dayFmt = new Intl.DateTimeFormat('en-GB', { day: '2-digit', month: 'short', timeZone: 'Europe/Athens' });

function fmtTime(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  const sameDay = dayFmt.format(d) === dayFmt.format(new Date());
  return sameDay ? timeFmt.format(d) : `${dayFmt.format(d)} ${timeFmt.format(d)}`;
}

function fmtDuration(min) {
  if (min === null || min === undefined) return '–';
  const m = Math.round(min);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const r = m % 60;
  return r ? `${h} h ${r} min` : `${h} h`;
}

// Compact form for the KPI tiles: "2h 7m".
function fmtShort(min) {
  const m = Math.round(min);
  if (m < 60) return `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m / 60}h`;
}

const minutesSince = (iso) => (Date.now() - new Date(iso).getTime()) / 60000;

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

async function getJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return res.json();
}

// Browser storage can be unavailable (private windows, blocked site data).
const prefs = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(`pvt.${key}`)) ?? fallback; } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem(`pvt.${key}`, JSON.stringify(value)); } catch { /* not saved */ }
  },
};

let terminalNames = {};
const terminalName = (id) => terminalNames[id] || id || '';

// ---------------------------------------------------------------- map

const map = L.map('map', { zoomControl: true, attributionControl: true }).setView([37.9, 23.55], 11);

L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
}).addTo(map);

const markers = new Map();
const hidden = new Set(prefs.get('hiddenGroups', []));
let trackLine = null;
let selected = null;
let trackFetchedAt = 0;

function vesselIcon(v) {
  const color = colorFor(v.category);
  const moving = v.sog !== null && v.sog > 0.5;
  const size = v.length && v.length > 150 ? 22 : v.length && v.length > 60 ? 18 : 15;
  const shape = moving
    ? `<path d="M0,-${size / 2} L${size / 3},${size / 2} L0,${size / 3.2} L-${size / 3},${size / 2} Z"
         fill="${color}" stroke="#fff" stroke-width="1.4" transform="rotate(${v.cog || 0})"/>`
    : `<circle r="${size / 3.2}" fill="${color}" stroke="#fff" stroke-width="1.6"/>`;
  let ring = '';
  if (v.inPort) {
    ring = `<circle r="${size / 1.6}" fill="none" stroke="${color}" stroke-opacity="0.45" stroke-width="2"/>`;
  } else if (v.atAnchor) {
    ring = `<circle r="${size / 1.6}" fill="none" stroke="${color}" stroke-opacity="0.6" stroke-width="1.5" stroke-dasharray="2 2.5"/>`;
  }
  return L.divIcon({
    className: 'vessel-icon',
    iconSize: [size * 2, size * 2],
    html: `<svg width="${size * 2}" height="${size * 2}" viewBox="-${size} -${size} ${size * 2} ${size * 2}">${ring}${shape}</svg>`,
  });
}

function statusText(v) {
  if (v.inPort) return `In port · ${terminalName(v.terminal)} since ${fmtTime(v.inPortSince)}`;
  if (v.arriving) return `Arriving · ${terminalName(v.arriving)}`;
  if (v.atAnchor) return `At anchor for ${fmtDuration(minutesSince(v.atAnchorSince))}`;
  return null;
}

function popupHtml(v) {
  const rows = [
    ['MMSI', v.mmsi],
    ['IMO', v.imo],
    ['Type', v.category],
    ['Speed', v.sog !== null ? `${v.sog.toFixed(1)} kn` : null],
    ['Course', v.cog !== null && v.sog > 0.5 ? `${Math.round(v.cog)}°` : null],
    ['Length', v.length ? `${Math.round(v.length)} m` : null],
    ['Destination', v.destination],
    ['AIS', v.aisClass === 'B' ? 'Class B (small craft)' : null],
    ['Status', statusText(v)],
    ['Last seen', ago(v.lastSeen)],
  ].filter(([, val]) => val !== null && val !== undefined && val !== '');
  return `<div class="pop-title">${esc(v.name || 'Unknown vessel')}</div>
    <dl class="pop-grid">${rows.map(([k, val]) => `<dt>${k}</dt><dd>${esc(val)}</dd>`).join('')}</dl>
    <button type="button" class="pop-history" data-mmsi="${v.mmsi}">History · up to 7 days</button>`;
}

function clearTrack() {
  if (trackLine) trackLine.remove();
  trackLine = null;
}

async function showTrack(mmsi) {
  trackFetchedAt = Date.now();
  // The history tab draws its own, longer track for this vessel.
  if (hist.mmsi === mmsi) return;
  const color = colorFor(markers.get(mmsi)?.vessel.category);
  const points = await getJson(`/api/vessels/${mmsi}/track?hours=6`);
  if (selected !== mmsi || hist.mmsi === mmsi) return;
  clearTrack();
  trackLine = L.polyline(points.map((p) => [p.lat, p.lon]), {
    color, weight: 2.5, opacity: 0.75, dashArray: '4 5',
  }).addTo(map);
}

function applyVisibility(entry) {
  const show = !hidden.has(groupOf(entry.vessel.category))
    || entry.vessel.mmsi === selected || entry.vessel.mmsi === hist.mmsi;
  if (show && !map.hasLayer(entry.marker)) entry.marker.addTo(map);
  if (!show && map.hasLayer(entry.marker)) entry.marker.remove();
}

function renderVessels(vessels) {
  const seen = new Set();
  for (const v of vessels) {
    seen.add(v.mmsi);
    let entry = markers.get(v.mmsi);
    if (!entry) {
      const marker = L.marker([v.lat, v.lon], { icon: vesselIcon(v), title: v.name || String(v.mmsi) })
        .bindPopup('')
        .on('popupopen', () => { selected = v.mmsi; showTrack(v.mmsi).catch(console.error); })
        .on('popupclose', () => {
          if (selected === v.mmsi) { selected = null; clearTrack(); }
          applyVisibility(entry);
        });
      entry = { marker, vessel: v };
      markers.set(v.mmsi, entry);
    }
    entry.vessel = v;
    entry.marker.setLatLng([v.lat, v.lon]);
    entry.marker.setIcon(vesselIcon(v));
    entry.marker.setPopupContent(popupHtml(v));
    applyVisibility(entry);
  }
  for (const [mmsi, entry] of markers) {
    if (!seen.has(mmsi)) {
      entry.marker.remove();
      markers.delete(mmsi);
    }
  }
  if (selected && markers.has(selected) && Date.now() - trackFetchedAt >= TRACK_REFRESH_MS) {
    showTrack(selected).catch(console.error);
  }
}

function renderFilters() {
  const box = document.getElementById('filters');
  box.innerHTML = GROUPS.map((g) => `
    <button type="button" class="filter" data-group="${g.id}" aria-pressed="${!hidden.has(g.id)}">
      <i class="dot" style="background:${g.color}"></i>${g.label}
    </button>`).join('');
  box.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-group]');
    if (!btn) return;
    const id = btn.dataset.group;
    if (hidden.has(id)) hidden.delete(id); else hidden.add(id);
    btn.setAttribute('aria-pressed', String(!hidden.has(id)));
    prefs.set('hiddenGroups', [...hidden]);
    for (const entry of markers.values()) applyVisibility(entry);
  });
}

function drawZones(cfg) {
  L.polygon(cfg.anchorage, {
    color: '#8a6d1f', weight: 1, dashArray: '2 6', fillColor: '#c9a400', fillOpacity: 0.04, interactive: false,
  }).addTo(map);
  for (const t of cfg.terminals) {
    L.polygon(t.berth, {
      color: '#1f7a8c', weight: 1.5, fillColor: '#1f7a8c', fillOpacity: 0.12,
    }).bindTooltip(`${esc(t.name)} · berth zone`, { sticky: true }).addTo(map);
  }
}

// ---------------------------------------------------------------- vessel history

// Track points older than this are not shown as one line: the vessel was out of reception.
const HISTORY_GAP_MS = 30 * 60000;
const PLAY_SECONDS = 20;

const hist = {
  mmsi: null, hours: 24, data: null, idx: 0, line: null, ghost: null, timer: null, req: 0, fetchedAt: 0, note: '',
};
map.createPane('history').style.zIndex = 650;

const fullFmt = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Athens',
});
const partsFmt = new Intl.DateTimeFormat('en-CA', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  timeZone: 'Europe/Athens',
});

/** "YYYY-MM-DDTHH:MM" in Greek time, for the date-time picker. */
function toLocalInput(ms) {
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** The picker's value is a Greek wall-clock time; turn it into a timestamp. */
function fromLocalInput(value) {
  const [d, t] = value.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [h, min] = t.split(':').map(Number);
  const naive = Date.UTC(y, m - 1, day, h, min);
  const offsetAt = (ms) => Date.parse(`${toLocalInput(ms)}:00Z`) - Math.floor(ms / 60000) * 60000;
  return naive - offsetAt(naive - offsetAt(naive));
}

function distanceNm(a, b) {
  const rad = Math.PI / 180;
  const x = (b[2] - a[2]) * rad * Math.cos(((a[1] + b[1]) / 2) * rad);
  const y = (b[1] - a[1]) * rad;
  return Math.sqrt(x * x + y * y) * 3440.065;
}

function nearestIndex(points, ms) {
  let lo = 0;
  let hi = points.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < ms) lo = mid + 1; else hi = mid;
  }
  if (lo > 0 && Math.abs(points[lo - 1][0] - ms) <= Math.abs(points[lo][0] - ms)) lo -= 1;
  return lo;
}

function setTab(name) {
  for (const id of ['stats', 'history']) {
    document.getElementById(`tab-${id}`).hidden = id !== name;
    document.getElementById(`tab-btn-${id}`).setAttribute('aria-selected', String(id === name));
  }
}

function statusAt(ms, sog) {
  const { portCalls, anchorStays } = hist.data;
  const within = (from, to) => Date.parse(from) <= ms && (!to || ms < Date.parse(to));
  const call = portCalls.find((c) => within(c.arrival, c.departure));
  if (call) return `In port · ${terminalName(call.terminal)}`;
  if (anchorStays.some((a) => within(a.started, a.ended))) return 'At anchor';
  if (sog === null || sog === undefined) return null;
  return sog > 0.5 ? 'Under way' : 'Stopped';
}

function ghostIcon(category) {
  return L.divIcon({
    className: 'ghost-icon',
    iconSize: [30, 30],
    html: `<svg width="30" height="30" viewBox="-15 -15 30 30">
      <circle r="12" fill="none" stroke="#0f2a44" stroke-width="2" stroke-dasharray="3 2.5"/>
      <circle r="6" fill="${colorFor(category)}" stroke="#0f2a44" stroke-width="2.5"/></svg>`,
  });
}

function clearHistoryLayers() {
  if (hist.line) hist.line.remove();
  if (hist.ghost) hist.ghost.remove();
  hist.line = null;
  hist.ghost = null;
}

function stopPlay() {
  if (hist.timer) clearInterval(hist.timer);
  hist.timer = null;
  document.getElementById('h-play').textContent = '▶';
  document.getElementById('h-play').setAttribute('aria-label', 'Play the track');
}

function setIndex(i, { note = '', follow = true } = {}) {
  const pts = hist.data.points;
  if (!pts.length) return;
  hist.idx = Math.max(0, Math.min(pts.length - 1, i));
  hist.note = note;
  const [ms, lat, lon, sog, cog] = pts[hist.idx];
  document.getElementById('h-slider').value = String(hist.idx);
  document.getElementById('h-time').value = toLocalInput(ms);

  if (!hist.ghost) {
    hist.ghost = L.marker([lat, lon], { icon: ghostIcon(hist.data.vessel.category), pane: 'history', interactive: false })
      .addTo(map);
  } else {
    hist.ghost.setLatLng([lat, lon]);
  }
  if (follow && document.getElementById('h-follow').checked && !map.getBounds().pad(-0.15).contains([lat, lon])) {
    map.panTo([lat, lon], { animate: !hist.timer });
  }

  const rows = [
    ['Time', fullFmt.format(new Date(ms))],
    ['Position', `${lat.toFixed(4)}° N, ${lon.toFixed(4)}° E`],
    ['Speed', sog !== null && sog !== undefined ? `${sog.toFixed(1)} kn` : null],
    ['Course', cog !== null && cog !== undefined && sog > 0.5 ? `${Math.round(cog)}°` : null],
    ['Status', statusAt(ms, sog)],
  ].filter(([, val]) => val !== null && val !== undefined);
  document.getElementById('h-fix').innerHTML = rows.map(([k, val]) => `<dt>${k}</dt><dd>${esc(val)}</dd>`).join('')
    + (note ? `<dd class="h-note">${esc(note)}</dd>` : '');
}

/** Moves to the stored position closest to ms, and says so when it is far from it. */
function goToTime(ms) {
  const pts = hist.data.points;
  if (!pts.length) return;
  stopPlay();
  const i = nearestIndex(pts, ms);
  const off = Math.round(Math.abs(pts[i][0] - ms) / 60000);
  let note = '';
  if (ms < pts[0][0] - 10 * 60000) {
    note = `${fullFmt.format(new Date(ms))} is before this period; showing its first position.`;
  } else if (off >= 10) {
    note = `No position at ${fullFmt.format(new Date(ms))}: the vessel was out of reception. `
      + `Nearest is ${fmtDuration(off)} ${pts[i][0] < ms ? 'earlier' : 'later'}.`;
  }
  setIndex(i, { note });
}

function renderHistoryEvents() {
  const { portCalls, anchorStays } = hist.data;
  const items = [
    ...portCalls.map((c) => ({
      start: c.arrival, end: c.departure,
      title: `In port · ${terminalName(c.terminal)}`,
      detail: c.arrivalKnown ? '' : 'already berthed when first seen',
    })),
    ...anchorStays.map((a) => ({ start: a.started, end: a.ended, title: 'At anchor', detail: '' })),
  ].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
  document.getElementById('h-events').innerHTML = items.length
    ? items.map((e) => {
      const minutes = ((e.end ? Date.parse(e.end) : Date.now()) - Date.parse(e.start)) / 60000;
      const span = `${fmtTime(e.start)} → ${e.end ? fmtTime(e.end) : 'now'}`;
      return `<li>
        <div>
          <div class="vessel"><button type="button" class="link" data-time="${Date.parse(e.start)}">${esc(e.title)}</button></div>
          <div class="meta">${span}${e.detail ? ` · ${esc(e.detail)}` : ''}</div>
        </div>
        <div class="when">${fmtDuration(minutes)}</div>
      </li>`;
    }).join('')
    : '<p class="empty">No port calls or stays at anchor in this period.</p>';
}

function renderHistory({ keep = false, keepAt = null } = {}) {
  const { vessel, points } = hist.data;
  document.getElementById('history-empty').hidden = true;
  document.getElementById('history-body').hidden = false;
  document.getElementById('h-name').textContent = vessel.name || 'Unknown vessel';
  document.getElementById('h-meta').textContent = [vessel.category, `MMSI ${vessel.mmsi}`,
    vessel.imo ? `IMO ${vessel.imo}` : null, vessel.length ? `${Math.round(vessel.length)} m` : null]
    .filter(Boolean).join(' · ');
  document.querySelectorAll('[data-hours]').forEach((b) => b.setAttribute('aria-pressed',
    String(Number(b.dataset.hours) === hist.hours)));

  if (hist.line) hist.line.remove();
  hist.line = null;
  const segments = [];
  let distance = 0;
  for (let i = 0; i < points.length; i += 1) {
    if (i === 0 || points[i][0] - points[i - 1][0] > HISTORY_GAP_MS) segments.push([]);
    else distance += distanceNm(points[i - 1], points[i]);
    segments[segments.length - 1].push([points[i][1], points[i][2]]);
  }

  const player = document.getElementById('h-player');
  if (!points.length) {
    player.hidden = true;
    if (hist.ghost) hist.ghost.remove();
    hist.ghost = null;
    document.getElementById('h-summary').textContent = 'No positions stored for this period.';
    renderHistoryEvents();
    return;
  }
  player.hidden = false;
  hist.line = L.polyline(segments, {
    pane: 'history', color: colorFor(vessel.category), weight: 3, opacity: 0.8, interactive: false,
  }).addTo(map);

  const first = points[0][0];
  const last = points[points.length - 1][0];
  const gaps = segments.length - 1;
  document.getElementById('h-summary').textContent = `${fullFmt.format(new Date(first))} → ${fullFmt.format(new Date(last))}`
    + ` · ${distance.toFixed(1)} nm · ${points.length} positions${gaps ? ` · ${gaps} gap${gaps === 1 ? '' : 's'} in reception` : ''}`;

  const slider = document.getElementById('h-slider');
  slider.max = String(points.length - 1);
  const picker = document.getElementById('h-time');
  picker.min = toLocalInput(first);
  picker.max = toLocalInput(last);
  renderHistoryEvents();

  // Fit first (without animation, so it is not undone by a pan still running), then place the marker.
  if (!keep) {
    // Leave room for the search box at the top and the legend at the bottom.
    const legend = document.querySelector('.legend').offsetHeight;
    map.fitBounds(hist.line.getBounds(), {
      paddingTopLeft: [30, 70], paddingBottomRight: [30, legend + 30], maxZoom: 15, animate: false,
    });
  }
  if (keep && keepAt !== null) {
    setIndex(nearestIndex(points, keepAt), { note: hist.note });
  } else {
    // Just after fitting the whole track, keep that view.
    setIndex(points.length - 1, { follow: keep });
  }
}

async function openHistory(mmsi, hours = hist.hours, { keep = false } = {}) {
  if (!keep) {
    setTab('history');
    stopPlay();
    if (window.matchMedia('(max-width: 860px)').matches) {
      document.querySelector('.tabs').scrollIntoView({ behavior: 'smooth' });
    }
  }
  const changed = hist.mmsi !== mmsi;
  const atEnd = hist.data && hist.idx === hist.data.points.length - 1;
  const keepAt = keep && hist.data && !atEnd ? hist.data.points[hist.idx]?.[0] ?? null : null;
  hist.mmsi = mmsi;
  hist.hours = hours;
  hist.fetchedAt = Date.now();
  const req = ++hist.req;
  if (changed) {
    clearHistoryLayers();
    hist.data = null;
    document.getElementById('history-empty').hidden = true;
    document.getElementById('history-body').hidden = false;
    document.getElementById('h-name').textContent = markers.get(mmsi)?.vessel.name || String(mmsi);
    document.getElementById('h-summary').textContent = 'Loading…';
  }
  if (selected === mmsi) clearTrack();
  const data = await getJson(`/api/vessels/${mmsi}/history?hours=${hours}`);
  if (req !== hist.req) return;
  hist.data = data;
  if (changed && hist.ghost) { hist.ghost.remove(); hist.ghost = null; }
  renderHistory({ keep, keepAt });
  const entry = markers.get(mmsi);
  if (entry) applyVisibility(entry);
}

function closeHistory() {
  stopPlay();
  hist.req += 1;
  const mmsi = hist.mmsi;
  hist.mmsi = null;
  hist.data = null;
  clearHistoryLayers();
  document.getElementById('history-body').hidden = true;
  document.getElementById('history-empty').hidden = false;
  const entry = markers.get(mmsi);
  if (entry) applyVisibility(entry);
  if (selected === mmsi) showTrack(mmsi).catch(console.error);
}

function togglePlay() {
  if (hist.timer) { stopPlay(); return; }
  const pts = hist.data.points;
  if (pts.length < 2) return;
  if (hist.idx >= pts.length - 1) setIndex(0);
  const tickMs = 50;
  const step = Math.max(1, Math.round(pts.length / ((PLAY_SECONDS * 1000) / tickMs)));
  document.getElementById('h-play').textContent = '❚❚';
  document.getElementById('h-play').setAttribute('aria-label', 'Pause');
  hist.timer = setInterval(() => {
    if (hist.idx >= pts.length - 1) { stopPlay(); return; }
    setIndex(hist.idx + step);
  }, tickMs);
}

function setupHistory() {
  document.getElementById('tab-btn-stats').addEventListener('click', () => setTab('stats'));
  document.getElementById('tab-btn-history').addEventListener('click', () => setTab('history'));
  document.getElementById('map').addEventListener('click', (e) => {
    const btn = e.target.closest('.pop-history');
    if (!btn) return;
    // The popup would cover the track; the history tab shows the same details.
    map.closePopup();
    map.stop();
    openHistory(Number(btn.dataset.mmsi)).catch(console.error);
  });
  document.querySelectorAll('[data-hours]').forEach((b) => b.addEventListener('click', () => {
    if (hist.mmsi) openHistory(hist.mmsi, Number(b.dataset.hours)).catch(console.error);
  }));
  document.getElementById('h-close').addEventListener('click', closeHistory);
  document.getElementById('h-play').addEventListener('click', togglePlay);
  document.getElementById('h-slider').addEventListener('input', (e) => {
    stopPlay();
    setIndex(Number(e.target.value));
  });
  document.getElementById('h-time').addEventListener('change', (e) => {
    if (e.target.value && hist.data) goToTime(fromLocalInput(e.target.value));
  });
  document.getElementById('h-events').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-time]');
    if (btn) goToTime(Number(btn.dataset.time));
  });
}

// ---------------------------------------------------------------- search

const searchInput = document.getElementById('search');
const searchResults = document.getElementById('search-results');
let searchHits = [];

function findVessels(query) {
  const q = query.trim().toUpperCase();
  if (!q) return [];
  const hits = [];
  for (const { vessel: v } of markers.values()) {
    const name = (v.name || '').toUpperCase();
    const rank = name.startsWith(q) ? 0 : String(v.mmsi).startsWith(q) ? 1 : name.includes(q) ? 2 : -1;
    if (rank >= 0) hits.push({ v, rank });
  }
  return hits.sort((a, b) => a.rank - b.rank || (a.v.name || '').localeCompare(b.v.name || ''))
    .slice(0, 8).map((h) => h.v);
}

function renderSearch() {
  searchHits = findVessels(searchInput.value);
  if (!searchInput.value.trim()) {
    searchResults.hidden = true;
    return;
  }
  searchResults.hidden = false;
  searchResults.innerHTML = searchHits.length
    ? searchHits.map((v) => `
      <li><button type="button" data-mmsi="${v.mmsi}">
        <i class="dot" style="background:${colorFor(v.category)}"></i>
        <span class="r-name">${esc(v.name || 'Unknown vessel')}</span>
        <span class="r-meta">${esc(v.category)} · ${v.mmsi}</span>
      </button></li>`).join('')
    : '<li class="empty">No vessel in the area matches.</li>';
}

function focusVessel(mmsi) {
  const entry = markers.get(mmsi);
  if (!entry) return;
  selected = mmsi;
  applyVisibility(entry);
  map.setView(entry.marker.getLatLng(), Math.max(map.getZoom(), 14));
  entry.marker.openPopup();
  searchInput.value = '';
  searchResults.hidden = true;
}

searchInput.addEventListener('input', renderSearch);
searchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && searchHits.length) focusVessel(searchHits[0].mmsi);
  if (e.key === 'Escape') { searchInput.value = ''; searchResults.hidden = true; }
});
searchResults.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-mmsi]');
  if (btn) focusVessel(Number(btn.dataset.mmsi));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.search')) searchResults.hidden = true;
});

// ---------------------------------------------------------------- panel

let lastStats = null;
let chartMode = 'hour';
let dwellMode = 'category';

function renderChart(buckets, mode) {
  const el = document.getElementById('arrivals-chart');
  const total = buckets.reduce((s, b) => s + b.count, 0);
  if (!total) {
    el.innerHTML = '<p class="empty">No arrivals recorded in this period.</p>';
    return;
  }
  const W = 340;
  const H = 120;
  const top = 14;
  const bottom = 18;
  const max = Math.max(...buckets.map((b) => b.count));
  const slot = W / buckets.length;
  const bar = Math.max(2, slot * (mode === 'hour' ? 0.7 : 0.55));
  // Label every fourth hour, counted back from the current one so it is always labelled.
  const labelEvery = mode === 'hour' ? 4 : 1;
  const bars = buckets.map((b, i) => {
    const h = ((H - top - bottom) * b.count) / max;
    const x = i * slot + (slot - bar) / 2;
    const y = H - bottom - h;
    const label = (buckets.length - 1 - i) % labelEvery === 0
      ? `<text class="axis" x="${x + bar / 2}" y="${H - 4}" text-anchor="middle">${esc(b.label)}</text>` : '';
    const value = b.count && (mode === 'day' || b.count === max)
      ? `<text class="value" x="${x + bar / 2}" y="${y - 3}" text-anchor="middle">${b.count}</text>` : '';
    const title = mode === 'hour' ? `${b.label}–${b.label.slice(0, 2)}:59` : b.label;
    return `<g><title>${esc(title)}: ${b.count} arrival${b.count === 1 ? '' : 's'}</title>
      <rect x="${x}" y="${y}" width="${bar}" height="${Math.max(h, b.count ? 1 : 0)}" rx="1.5"/>${value}${label}</g>`;
  }).join('');
  el.innerHTML = `<svg viewBox="-8 0 ${W + 16} ${H}" role="img"
      aria-label="${total} arrivals ${mode === 'hour' ? 'in the last 24 hours, by hour' : 'in the last 7 days, by day'}">
    <line class="baseline" x1="0" x2="${W}" y1="${H - bottom}" y2="${H - bottom}"/>${bars}</svg>
    <p class="chart-note">${total} arrival${total === 1 ? '' : 's'} · local time</p>`;
}

function renderDwell(s) {
  const rows = dwellMode === 'category' ? s.dwellByCategory : s.dwellByTerminal;
  document.getElementById('dwell-key').textContent = dwellMode === 'category' ? 'Type' : 'Terminal';
  document.querySelector('#dwell tbody').innerHTML = rows.length
    ? rows.map((d) => `
      <tr><td>${esc(dwellMode === 'category' ? d.category : terminalName(d.terminal))}</td>
      <td class="num">${d.calls}</td><td class="num">${fmtDuration(d.avgDwellMin)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="empty">No completed port calls yet.</td></tr>';
}

function renderStats(s) {
  lastStats = s;
  document.getElementById('k-live').textContent = s.liveVessels;
  document.getElementById('k-port').textContent = s.inPortNow;
  document.getElementById('k-anchor').textContent = s.atAnchorNow;
  document.getElementById('k-arr').textContent = s.arrivals24h;
  document.getElementById('k-dep').textContent = s.departures24h;
  document.getElementById('k-wait').textContent = s.anchorWait.calls ? fmtShort(s.anchorWait.avgMin) : '–';

  renderChart(chartMode === 'hour' ? s.arrivalsByHour : s.arrivalsByDay, chartMode);
  renderDwell(s);

  const max = Math.max(1, ...s.liveByCategory.map((c) => c.vessels));
  document.getElementById('by-type').innerHTML = s.liveByCategory.length
    ? s.liveByCategory.map((c) => `
      <li>
        <span class="name"><i class="dot" style="background:${colorFor(c.category)}"></i>${esc(c.category)}</span>
        <span class="track"><span class="fill" style="width:${(c.vessels / max) * 100}%;background:${colorFor(c.category)}"></span></span>
        <span class="count">${c.vessels}</span>
      </li>`).join('')
    : '<p class="empty">No vessels reporting yet.</p>';

  document.getElementById('anchored').innerHTML = s.anchoredNow.length
    ? s.anchoredNow.map((a) => `<li>
        <div>
          <div class="vessel"><button type="button" class="link" data-mmsi="${a.mmsi}">${esc(a.name || a.mmsi)}</button></div>
          <div class="meta">${esc(a.category || 'Unknown')} · since ${fmtTime(a.since)}</div>
        </div>
        <div class="when">${fmtDuration(minutesSince(a.since))}</div>
      </li>`).join('')
    : '<p class="empty">No vessels waiting at anchor.</p>';

  document.querySelector('#wait tbody').innerHTML = s.anchorWaitByCategory.length
    ? s.anchorWaitByCategory.map((w) => `
      <tr><td>${esc(w.category)}</td><td class="num">${w.calls}</td><td class="num">${fmtDuration(w.avgWaitMin)}</td></tr>`).join('')
    : '<tr><td colspan="3" class="empty">No calls preceded by a wait at anchor yet.</td></tr>';

  document.getElementById('calls').innerHTML = s.recentCalls.length
    ? s.recentCalls.map((c) => {
      const inPort = !c.departure;
      const stay = inPort ? '<span class="pill">in port</span>'
        : (c.arrivalKnown ? `stayed ${fmtDuration(c.dwellMin)}` : 'left port');
      const wait = c.anchorWaitMin ? ` · waited ${fmtDuration(c.anchorWaitMin)}` : '';
      const where = c.terminal ? ` · ${esc(terminalName(c.terminal))}` : '';
      return `<li>
        <div>
          <div class="vessel"><button type="button" class="link" data-mmsi="${c.mmsi}">${esc(c.name || c.mmsi)}</button></div>
          <div class="meta">${esc(c.category || 'Unknown')}${where} · ${stay}${wait}</div>
        </div>
        <div class="when">${inPort ? `${c.arrivalKnown ? 'arr' : 'seen'} ${fmtTime(c.arrival)}` : `dep ${fmtTime(c.departure)}`}</div>
      </li>`;
    }).join('')
    : '<p class="empty">No port calls recorded yet.</p>';
}

function setupToggles() {
  document.querySelectorAll('[data-chart]').forEach((btn) => btn.addEventListener('click', () => {
    chartMode = btn.dataset.chart;
    document.querySelectorAll('[data-chart]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    if (lastStats) renderChart(chartMode === 'hour' ? lastStats.arrivalsByHour : lastStats.arrivalsByDay, chartMode);
  }));
  document.querySelectorAll('[data-dwell]').forEach((btn) => btn.addEventListener('click', () => {
    dwellMode = btn.dataset.dwell;
    document.querySelectorAll('[data-dwell]').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    if (lastStats) renderDwell(lastStats);
  }));
  // Vessel names in the panel open the vessel on the map, when it is still in the area.
  document.querySelector('.panel').addEventListener('click', (e) => {
    const btn = e.target.closest('button.link[data-mmsi]');
    if (!btn) return;
    const mmsi = Number(btn.dataset.mmsi);
    if (markers.has(mmsi)) focusVessel(mmsi); else openHistory(mmsi);
  });
}

// ---------------------------------------------------------------- loop

async function refresh() {
  try {
    const [vessels, stats] = await Promise.all([getJson('/api/vessels'), getJson('/api/stats')]);
    renderVessels(vessels);
    renderStats(stats);
    renderFeed(stats.feed);
    if (!searchResults.hidden) renderSearch();
    if (hist.mmsi && !hist.timer && Date.now() - hist.fetchedAt >= TRACK_REFRESH_MS) {
      openHistory(hist.mmsi, hist.hours, { keep: true }).catch(console.error);
    }
    document.getElementById('updated').textContent = `Updated ${timeFmt.format(new Date())}`;
  } catch (err) {
    console.error(err);
    document.getElementById('updated').textContent = 'Connection problem – retrying';
  }
}

// Live data that stops arriving must not look live.
const FEED_STALE_MS = 5 * 60000;
let mode = null;

function renderFeed(feed) {
  if (mode !== 'live') return;
  const badge = document.getElementById('mode');
  const last = feed && feed.lastMessageAt ? Date.parse(feed.lastMessageAt) : null;
  const stale = !last || Date.now() - last > FEED_STALE_MS;
  badge.textContent = stale ? 'NO DATA' : 'LIVE';
  badge.classList.toggle('live', !stale);
  badge.classList.toggle('stale', stale);
  badge.title = stale
    ? (last ? `No AIS data since ${fmtTime(feed.lastMessageAt)}; reconnecting` : 'Waiting for AIS data')
    : `Last AIS message ${ago(feed.lastMessageAt)}`;
}

async function init() {
  renderFilters();
  setupToggles();
  setupHistory();
  try {
    const cfg = await getJson('/api/config');
    terminalNames = Object.fromEntries(cfg.terminals.map((t) => [t.id, t.name]));
    drawZones(cfg);
    const badge = document.getElementById('mode');
    badge.hidden = false;
    mode = cfg.mode;
    badge.textContent = cfg.mode === 'demo' ? 'DEMO DATA' : 'LIVE';
    badge.classList.toggle('live', cfg.mode !== 'demo');
  } catch (err) {
    console.error(err);
  }
  await refresh();
  setInterval(refresh, REFRESH_MS);
}

init();
