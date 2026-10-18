# Piraeus Vessel Tracker

Live vessel map and port-call statistics for the **Port of Piraeus**, built on public AIS data.

The app streams AIS messages for the Saronic Gulf from [AISStream.io](https://aisstream.io),
stores positions and vessel details, detects when ships arrive at and leave the port, and shows
everything on a live map with a statistics panel.

![Live map of the Saronic Gulf with vessel statistics](docs/screenshot.jpg)

- **Live map**: every vessel in the area with its type, speed, course and destination; click a
  vessel to see its track for the last 6 hours. Filter the map by ship type and find a vessel by
  name or MMSI.
- **Vessel history**: open any vessel's track for the last 6 hours up to 7 days, pick a date and
  time to see where it was at that moment, scrub or play the track back, and jump to its port
  calls and stays at anchor.
- **Port-call detection per terminal**: each terminal (central port, container & car terminals,
  Drapetsona) has a berth zone drawn 200 m around its quays. A call starts when a vessel slows
  down inside it, a few minutes before it ties up, and counts once the vessel stops (or reports
  "moored"); vessels that only pass slowly along the quays do not count. It ends when the vessel
  moves out of the wider port area (500 m around the quays). Vessels already berthed when first seen count as in port
  but not as arrivals, so arrival counts and times in port stay honest. Open calls survive restarts.
- **Anchorage analysis**: stays at anchor off Piraeus are recorded, and the time a ship spent at
  anchor just before a call is kept as its wait for a berth.
- **Statistics**: arrivals per hour (24 h) and per day (7 days), departures, vessels in port and
  at anchor, vessel mix by type, average time in port per ship type and per terminal, and average
  wait at anchor before berthing.
- **CSV export** of port calls for spreadsheets.
- **Demo mode**: a built-in simulator (ferries to Aegina, container ships, a cruise ship, a
  ro-ro, a tanker at anchor, harbour craft) so the app runs without an API key.

## Tech

- **Node.js 22**, no external npm dependencies: built-in `WebSocket` client, `node:sqlite`
  storage and `node:http` server
- **SQLite** with WAL mode; schema for vessels, track points and port calls
- **Leaflet** map (bundled), vanilla JavaScript front end
- **node:test** test suite and GitHub Actions CI

## Getting started

Requires Node.js 22.13 or later.

```bash
git clone https://github.com/Chatzo7/piraeus-vessel-tracker.git
cd piraeus-vessel-tracker

# Run with simulated vessels (no API key needed)
npm run demo
# open http://localhost:3000
```

To use real AIS data, create a free API key at [aisstream.io](https://aisstream.io), then:

```bash
cp .env.example .env      # and put your key in AISSTREAM_API_KEY
npm start
```

Run the tests with `npm test`.

## How it works

```
AISStream (WebSocket) ─► normalise ─► SQLite ─► HTTP API ─► Leaflet map
                              │
                              ├─► port-call detector (berth zones + speed, per terminal)
                              └─► anchorage detector (anchorage area + speed)
```

| File | Role |
| --- | --- |
| `src/aisstream.js` | WebSocket client with subscription and automatic reconnect |
| `src/ais.js` | Turns raw AIS messages into clean records (validation, ship-type categories) |
| `src/zones.js` | Berth zones and port areas of each terminal, and the anchorage area |
| `src/portcalls.js` | Port-call state machine: slow inside a berth zone → arrival; outside the port area → departure |
| `src/anchorage.js` | Anchorage state machine: stopped in the anchorage → stay starts; under way → stay ends |
| `src/timeseries.js` | Arrivals per local hour and day (Europe/Athens) |
| `src/store.js` | SQLite schema, writes, live/track/statistics/export queries |
| `src/server.js` | JSON API and static files |
| `src/demo.js` | Simulated fleet that emits AISStream-format messages |
| `public/` | Map and statistics panel |

### API

| Endpoint | Returns |
| --- | --- |
| `GET /api/vessels` | Vessels heard from in the last 30 minutes |
| `GET /api/vessels/{mmsi}/track?hours=6` | Track points for one vessel |
| `GET /api/vessels/{mmsi}/history?hours=24` | One vessel's details, positions (up to 7 days), port calls and stays at anchor |
| `GET /api/stats` | Counts, arrivals per hour and day, vessel mix, time in port, waits at anchor, recent port calls |
| `GET /api/port-calls.csv?days=7` | Port calls as CSV (`days` 1–365; `all=1` includes harbour craft) |
| `GET /api/config` | Terminal zones, anchorage area, streamed area, mode |
| `GET /api/health` | Message counters and feed status (connected, last message, reconnects) |

### Design choices

- One track point per vessel per minute keeps storage small; track points older than 7 days are
  pruned hourly.
- Tugs, pilot boats, fishing and leisure craft, and every vessel with a Class B transponder (fitted
  to yachts and small craft), are shown on the map but left out of port-call statistics.
- Port calls shorter than 10 minutes are ignored in the average-stay figures.
- A call ends only after two reports in a row outside the port area while the vessel is moving (or
  is already more than 1 km away), so one bad GPS fix, or a moored ship whose fix wanders across
  the edge, does not split a call; the gap between the 200 m berth zone and the 500 m port area
  keeps a vessel manoeuvring near the quays on the same call.
- Vessels not heard from for 6 hours are no longer counted as in port or at anchor now.
- If AISStream stops sending data without closing the connection, the app reconnects after two
  minutes, and the page shows NO DATA instead of LIVE until data flows again.
- Stays at anchor shorter than 30 minutes, or that ended more than 12 hours before a call, do not
  count as waiting for a berth.
- Thresholds are in `src/config.js`; the zones are in `src/zones.js`.

## Deploying to Azure

See [docs/azure.md](docs/azure.md) for running it on Azure App Service.

## Data and limitations

AIS data is broadcast by the vessels themselves and relayed by a volunteer receiver network, so
coverage, names and destinations can be incomplete or wrong. The berth zones follow the quays as
mapped in OpenStreetMap; the anchorage area is drawn by hand and approximate.
This is a personal project for learning and demonstration; it is not suitable for navigation or
operational use.

## License

MIT. Leaflet is included under its BSD 2-Clause licence (`public/vendor/leaflet/LICENSE`).
The quay outlines in `src/zones.js` are derived from OpenStreetMap data, © OpenStreetMap
contributors, available under the [Open Database Licence](https://www.openstreetmap.org/copyright).
