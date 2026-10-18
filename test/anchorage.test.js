'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { AnchorageDetector } = require('../src/anchorage');

const polygon = [[0, 0], [0, 10], [10, 10], [10, 0]];
// Pretend the corner 8..10 / 8..10 is a port area.
const inPortArea = (lat, lon) => lat >= 8 && lon >= 8;
const at = (lat, lon, sog, time) => ({ mmsi: 239000001, lat, lon, sog, time });

test('a stay starts when a vessel stops in the anchorage and ends when it gets under way', () => {
  const d = new AnchorageDetector({ polygon, inPortArea });
  assert.equal(d.update(at(5, 5, 6, 't0')), null, 'moving');
  assert.deepEqual(d.update(at(5, 5, 0.2, 't1')), { type: 'anchor-start', mmsi: 239000001, time: 't1' });
  assert.equal(d.update(at(5, 5, 1.2, 't2')), null, 'swinging at anchor');
  assert.equal(d.update(at(5, 5.1, 6, 't3')), null, 'first report under way');
  assert.deepEqual(d.update(at(5, 5.3, 7, 't4')),
    { type: 'anchor-end', mmsi: 239000001, time: 't3', start: 't1' });
  assert.equal(d.isAtAnchor(239000001), false);
});

test('stopped outside the anchorage or inside a port area is not at anchor', () => {
  const d = new AnchorageDetector({ polygon, inPortArea });
  assert.equal(d.update(at(20, 20, 0, 't1')), null);
  assert.equal(d.update(at(9, 9, 0, 't2')), null);
});

test('open stays survive a restart', () => {
  const d = new AnchorageDetector({ polygon, inPortArea }, [{ mmsi: 239000001, start: 't0' }]);
  assert.equal(d.isAtAnchor(239000001), true);
  d.update(at(20, 20, 8, 't1'));
  assert.equal(d.update(at(21, 20, 8, 't2')).start, 't0');
});
