import test from 'node:test';
import assert from 'node:assert/strict';
import { targetPosition, needsSeek, bestOffset } from '../public/sync.js';

test('target follows the server clock while playing', () => {
  const s = { playing: true, position: 10, updatedAt: 1000 };
  assert.equal(targetPosition(s, 3000, 0), 12);
  assert.equal(targetPosition(s, 3000, 500), 12.5);
  assert.equal(targetPosition({ ...s, playing: false }, 3000, 0), 10);
  assert.equal(targetPosition(s, 500, 0), 10); // never before the start point
});

test('only drift over a second is corrected', () => {
  assert.equal(needsSeek(10, 10.9), false);
  assert.equal(needsSeek(10, 11.1), true);
  assert.equal(needsSeek(11.1, 10), true);
});

test('clock offset comes from the fastest round trip', () => {
  assert.equal(bestOffset([]), 0);
  assert.equal(bestOffset([
    { sent: 0, received: 400, server: 5000 },
    { sent: 1000, received: 1020, server: 6010 },
  ]), 5000);
});
