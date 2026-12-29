import test from 'node:test';
import assert from 'node:assert/strict';
import { makeRoomId, nameFromId, whatToRestore, faceFor } from '../public/rooms.js';

test('room links are readable and always valid', () => {
  const zero = () => 0;
  assert.equal(makeRoomId('Sunday kitchen songs!', zero), 'sunday-kitchen-songs-aaaa');
  assert.equal(makeRoomId('IŞIK Müzik odası', zero), 'isik-muzik-odasi-aaaa');
  assert.equal(makeRoomId('🎉🎉', zero), 'room-aaaa');
  assert.match(makeRoomId('x'.repeat(40)), /^[a-z0-9][a-z0-9-]{2,49}$/);
  assert.notEqual(makeRoomId('a'), makeRoomId('a'));
});

test('a link alone still gives a readable name', () => {
  assert.equal(nameFromId('sunday-kitchen-songs-k7qp'), 'Sunday kitchen songs');
  assert.equal(nameFromId('fv8j77'), 'Fv8j77');
});

test('restoring resumes after a blip and waits after a long break', () => {
  const saved = { current: { videoId: 'x' }, queue: [], position: 30, playing: true, savedAt: 1000 };
  assert.deepEqual([whatToRestore(saved, 11_000).playing, whatToRestore(saved, 11_000).position], [true, 40]);
  assert.deepEqual([whatToRestore(saved, 9e6).playing, whatToRestore(saved, 9e6).position], [false, 30]);
  assert.equal(whatToRestore({ name: 'x' }, 0), null);
  assert.equal(whatToRestore(undefined, 0), null);
});

test('the same name always gets the same face', () => {
  assert.equal(faceFor('Ada'), faceFor('Ada'));
  assert.ok(faceFor(''));
});
