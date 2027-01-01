import test from 'node:test';
import assert from 'node:assert/strict';
import { Room, parseVideoId } from '../room.js';

const ID = 'dQw4w9WgXcQ';

test('parseVideoId accepts the usual YouTube links', () => {
  for (const s of [
    `https://www.youtube.com/watch?v=${ID}&t=10s`, `https://youtu.be/${ID}?si=x`,
    `https://music.youtube.com/watch?v=${ID}`, `https://m.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/shorts/${ID}`, `youtube.com/watch?v=${ID}`, `  youtu.be/${ID} `,
  ]) assert.equal(parseVideoId(s), ID, s);
});

test('parseVideoId rejects everything else', () => {
  for (const s of ['', 'hello', null, 42, 'https://evil.com/watch?v=' + ID,
    'https://youtube.com/watch?v=short', 'https://www.youtube.com/playlist?list=PL123'])
    assert.equal(parseVideoId(s), null, String(s));
});

test('first song starts immediately, later songs queue', () => {
  const r = new Room('A');
  r.add(ID, 'one', 1000); r.add(ID, 'two', 2000);
  assert.equal(r.current.title, 'one');
  assert.equal(r.playing, true);
  assert.deepEqual(r.queue.map(s => s.title), ['two']);
  assert.equal(r.positionAt(6000), 5);
});

test('pause freezes, play resumes, seek moves the position', () => {
  const r = new Room('A');
  r.add(ID, 'one', 0);
  r.pause(4000);
  assert.equal(r.positionAt(99000), 4);
  r.play(100000);
  assert.equal(r.positionAt(101000), 5);
  r.play(102000); // pressing play twice must not lose time
  assert.equal(r.positionAt(102000), 6);
  r.seek(60, 103000);
  assert.equal(r.positionAt(104000), 61);
  r.seek(-5, 105000); r.seek(NaN, 105000);
  assert.equal(r.positionAt(105000), 0);
});

test('skipping the same song twice advances only once', () => {
  const r = new Room('A');
  r.add(ID, 'one', 0); r.add(ID, 'two', 0); r.add(ID, 'three', 0);
  const first = r.current.id;
  assert.equal(r.skip(first, 1000), true);
  assert.equal(r.skip(first, 1001), false);
  assert.equal(r.current.title, 'two');
  assert.equal(r.positionAt(1000), 0);
});

test('skipping the last song leaves the room idle; adding restarts it', () => {
  const r = new Room('A');
  r.add(ID, 'one', 0);
  r.skip(r.current.id, 1000);
  assert.equal(r.current, null);
  assert.equal(r.playing, false);
  r.play(2000);
  assert.equal(r.playing, false);
  r.add(ID, 'two', 3000);
  assert.equal(r.current.title, 'two');
  assert.equal(r.playing, true);
});

test('remove takes a song out of the queue', () => {
  const r = new Room('A');
  r.add(ID, 'one', 0); r.add(ID, 'two', 0); r.add(ID, 'three', 0);
  r.remove(r.queue[0].id);
  assert.deepEqual(r.queue.map(s => s.title), ['three']);
});

test('names are cleaned up', () => {
  const r = new Room('A');
  r.join('1', '  Ada  '); r.join('2', ''); r.join('3', 'x'.repeat(99));
  const names = r.snapshot().members.map(m => m.name);
  assert.deepEqual(names, ['Ada', 'Guest', 'x'.repeat(30)]);
});

test('restore ignores rubbish and never overwrites a used room', () => {
  const r = new Room('a');
  assert.equal(r.restore({ current: { videoId: '<bad>' }, queue: 'x', position: 'x' }, 0), true);
  assert.equal(r.current, null);
  r.restore({ queue: [null, { videoId: ID, title: 5 }], position: 9 }, 0);
  assert.deepEqual([r.current.title, r.queue.length, r.position], ['5', 0, 0]);
  assert.equal(r.restore({ current: { videoId: ID, title: 'x' }, queue: [] }, 0), false);
});

test('chat is cleaned, kept in order and capped', () => {
  const r = new Room('a');
  r.join('1', 'Ada');
  assert.equal(r.say('1', '   ', 5), null);
  assert.equal(r.say('1', 42, 5), null);
  const m = r.say('1', '  hi <b>there</b>  ', 5);
  assert.deepEqual([m.name, m.text, m.at], ['Ada', 'hi <b>there</b>', 5]);
  assert.equal(r.say('1', 'x'.repeat(900), 6).text.length, 500);
  for (let i = 0; i < 150; i++) r.say('1', 'n' + i, i);
  assert.equal(r.chat.length, 100);
  assert.equal(r.chat.at(-1).text, 'n149');
});

test('songs people add go ahead of automatic ones', () => {
  const r = new Room('a');
  r.add(ID, 'one', 0);
  r.add('autoautoaut', 'auto', 0, true);
  r.add('bbbbbbbbbbb', 'two', 0);
  assert.deepEqual(r.queue.map(s => s.title), ['two', 'auto']);
  r.clear();
  assert.deepEqual([r.queue.length, r.current.title], [0, 'one']);
});

test('the room remembers what played, and which automatic songs were turned down', () => {
  const r = new Room('a');
  r.add(ID, 'one', 0);
  r.add('autoautoaut', 'auto', 0, true);
  assert.deepEqual(r.history.map(s => s.videoId), [ID]);
  r.remove(r.queue[0].id);
  assert.equal(r.unwanted.has('autoautoaut'), true);
});

test('restore keeps the automatic setting and marks', () => {
  const r = new Room('a');
  r.restore({ current: { videoId: ID, title: 'x' }, queue: [{ videoId: 'autoautoaut', title: 'y', auto: true }], autoplay: false }, 0);
  assert.deepEqual([r.autoplay, r.queue[0].auto], [false, true]);
});
