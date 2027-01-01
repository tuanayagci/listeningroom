import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { createApp } from '../server.js';

const URL1 = 'https://youtu.be/dQw4w9WgXcQ';

async function start(t, opts = {}) {
  const app = createApp({ lookup: async id => ({ title: 'Song ' + id }), ...opts });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  t.after(() => app.close());
  const base = `127.0.0.1:${app.server.address().port}`;
  let n = 0;
  const create = async () => `test-room-${++n}`;
  return { app, base, create };
}

async function client(base, room, name) {
  const ws = new WebSocket(`ws://${base}/ws?room=${room}`);
  const seen = [], waiting = [];
  ws.on('message', d => {
    seen.push(JSON.parse(d));
    waiting.forEach(check => check());
  });
  await once(ws, 'open');
  const send = m => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  // Resolves with the first message, past or future, that matches.
  const until = pred => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out; saw ' + JSON.stringify(seen))), 2000);
    const check = () => { const m = seen.find(pred); if (m) { clearTimeout(timer); resolve(m); } };
    waiting.push(check); check();
  });
  if (name) send({ type: 'join', name });
  return { ws, send, until, seen };
}

test('two people share the same state', async t => {
  const { base, create } = await start(t);
  const room = await create();
  const a = await client(base, room, 'Ada'), b = await client(base, room, 'Bo');
  await a.until(m => m.type === 'state' && m.members.length === 2);
  a.send({ type: 'add', url: URL1 });
  const s = await b.until(m => m.type === 'state' && m.current);
  assert.equal(s.current.title, 'Song dQw4w9WgXcQ');
  assert.equal(s.playing, true);
  b.send({ type: 'pause' });
  await a.until(m => m.type === 'state' && m.current && !m.playing);
  b.ws.close();
  await a.until(m => m.type === 'state' && m.current && m.members.length === 1);
});

test('everyone reporting the end advances one song', async t => {
  const { base, create } = await start(t);
  const room = await create();
  const a = await client(base, room, 'Ada'), b = await client(base, room, 'Bo');
  for (let i = 0; i < 3; i++) {
    a.send({ type: 'add', url: URL1 });
    await a.until(m => m.type === 'state' && m.current && m.queue.length === i);
  }
  const full = await b.until(m => m.type === 'state' && m.queue.length === 2);
  a.send({ type: 'ended', id: full.current.id });
  b.send({ type: 'ended', id: full.current.id });
  b.send({ type: 'pause' });
  const s = await a.until(m => m.type === 'state' && m.current && !m.playing);
  assert.equal(s.queue.length, 1);
});

test('unplayable songs are skipped with a message', async t => {
  const { base, create } = await start(t);
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: URL1 });
  const s = await a.until(m => m.type === 'state' && m.current);
  a.send({ type: 'unplayable', id: s.current.id });
  assert.match((await a.until(m => m.type === 'notice')).text, /can't be played/);
});

test('bad input gets a message and the server survives', async t => {
  const { base, create } = await start(t, { lookup: async () => ({ error: 'No such video.' }) });
  const a = await client(base, await create(), 'Ada');
  a.send('not json'); a.send('null'); a.send('[]'); a.send({ type: 'nope' });
  a.send({ type: 'seek', position: 'x' });
  a.send({ type: 'add', url: 'hello' });
  await a.until(m => m.type === 'notice' && /YouTube link/.test(m.text));
  a.send({ type: 'add', url: URL1 });
  await a.until(m => m.type === 'notice' && m.text === 'No such video.');
  a.send({ type: 'ping', t: 7 });
  assert.equal((await a.until(m => m.type === 'pong')).t, 7);
});

test('bad room links are refused', async t => {
  const { base } = await start(t);
  const a = await client(base, 'a%20b', 'Ada');
  await a.until(m => m.type === 'bad-room');
});

const SAVED = {
  current: { videoId: 'dQw4w9WgXcQ', title: 'One' },
  queue: [{ videoId: 'kJQP7kiw5Fk', title: 'Two' }],
  position: 42, playing: false,
};

test('a room the server forgot is restored by the first person who remembers it', async t => {
  const { base, create } = await start(t);
  const room = await create();
  const a = await client(base, room);
  a.send({ type: 'join', name: 'Ada', roomName: 'Müzik odası' });
  assert.equal((await a.until(m => m.type === 'welcome')).fresh, true);
  a.send({ type: 'restore', ...SAVED });
  const s = await a.until(m => m.type === 'state' && m.current);
  assert.equal(s.name, 'Müzik odası');
  assert.deepEqual([s.current.title, s.queue[0].title, s.position, s.playing], ['One', 'Two', 42, false]);

  const b = await client(base, room, 'Bo');
  assert.equal((await b.until(m => m.type === 'welcome')).fresh, false);
  b.send({ type: 'restore', ...SAVED, position: 7 });
  b.send({ type: 'play' });
  assert.equal((await b.until(m => m.type === 'state' && m.playing)).position, 42);
});

test('rooms outlive their last visitor and pause while empty', async t => {
  let now = 1_000_000;
  const { base, create } = await start(t, { clock: () => now });
  const room = await create();
  const a = await client(base, room, 'Ada');
  a.send({ type: 'add', url: URL1 });
  await a.until(m => m.type === 'state' && m.current);
  now += 10_000;
  a.ws.close();
  await once(a.ws, 'close');
  await new Promise(r => setTimeout(r, 50));
  now += 3 * 86_400_000; // three days later
  const b = await client(base, room, 'Bo');
  const s = await b.until(m => m.type === 'state');
  assert.deepEqual([s.current.title, s.playing, s.position], ['Song dQw4w9WgXcQ', false, 10]);
});

test('a quick refresh does not pause the music', async t => {
  let now = 1_000_000;
  const { base, create } = await start(t, { clock: () => now });
  const room = await create();
  const a = await client(base, room, 'Ada');
  a.send({ type: 'add', url: URL1 });
  await a.until(m => m.type === 'state' && m.current);
  a.ws.close();
  await once(a.ws, 'close');
  await new Promise(r => setTimeout(r, 50));
  now += 5_000;
  const b = await client(base, room, 'Bo');
  assert.equal((await b.until(m => m.type === 'state')).playing, true);
});

test('when memory is full the longest-empty room makes way', async t => {
  const { app, base, create } = await start(t, { maxRooms: 1 });
  const first = await create(), second = await create();
  const a = await client(base, first, 'Ada');
  await a.until(m => m.type === 'welcome');
  const b = await client(base, second, 'Bo');
  await b.until(m => m.type === 'full');
  a.ws.close();
  await once(a.ws, 'close');
  await new Promise(r => setTimeout(r, 50));
  const c = await client(base, second, 'Cy');
  await c.until(m => m.type === 'welcome');
  assert.deepEqual([...app.rooms.keys()], [second]);
});

test('serves the page and nothing outside public', async t => {
  const { base } = await start(t);
  assert.equal((await fetch(`http://${base}/r/our-songs-k7qp`)).headers.get('content-type'), 'text/html; charset=utf-8');
  for (const p of ['/server.js', '/..%2fserver.js', '/%2e%2e/package.json', '/%'])
    assert.equal((await fetch(`http://${base}${p}`)).status, 404, p);
});

test('a flood of messages gets disconnected', async t => {
  const { base, create } = await start(t);
  const a = await client(base, await create(), 'Ada');
  const closed = once(a.ws, 'close');
  for (let i = 0; i < 300; i++) a.send({ type: 'ping', t: i });
  assert.equal((await closed)[0], 1008);
});

test('other websites cannot open connections', async t => {
  const { base, create } = await start(t);
  const room = await create();
  const bad = new WebSocket(`ws://${base}/ws?room=${room}`, { origin: 'https://evil.example' });
  await assert.rejects(once(bad, 'open'), /403|401/);
  const good = new WebSocket(`ws://${base}/ws?room=${room}`, { origin: `http://${base}` });
  await once(good, 'open');
});

test('a full room turns people away', async t => {
  const { base, create } = await start(t, { maxPeople: 1 });
  const room = await create();
  const a = await client(base, room, 'Ada');
  await a.until(m => m.type === 'welcome');
  const b = await client(base, room, 'Bo');
  await b.until(m => m.type === 'full');
});

test('chat reaches everyone, and latecomers see what was said', async t => {
  const { base, create } = await start(t);
  const room = await create();
  const a = await client(base, room, 'Ada'), b = await client(base, room, 'Bo');
  await a.until(m => m.type === 'state' && m.members.length === 2);
  a.send({ type: 'chat', text: 'hello' });
  const got = await b.until(m => m.type === 'chat');
  assert.deepEqual([got.message.name, got.message.text], ['Ada', 'hello']);
  await a.until(m => m.type === 'chat');
  const c = await client(base, room, 'Cy');
  assert.deepEqual((await c.until(m => m.type === 'welcome')).chat.map(m => m.text), ['hello']);
});

test('a Spotify link adds the matching video for everyone', async t => {
  const { base, create } = await start(t, { lookupSpotify: async id => ({ videoId: 'bbbbbbbbbbb', title: 'Match ' + id.slice(0, 4) }) });
  const room = await create();
  const a = await client(base, room, 'Ada'), b = await client(base, room, 'Bo');
  await b.until(m => m.type === 'welcome');
  a.send({ type: 'add', url: 'https://open.spotify.com/track/4PTG3Z6ehGkBFwjybzWkR8' });
  const s = await b.until(m => m.type === 'state' && m.current);
  assert.deepEqual([s.current.videoId, s.current.title], ['bbbbbbbbbbb', 'Match 4PTG']);
  a.send({ type: 'add', url: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M' });
  await a.until(m => m.type === 'notice' && /single song/.test(m.text));
});

test('a playlist link fills the queue and says so', async t => {
  const songs = Array.from({ length: 250 }, (_, i) => ({ videoId: String(i).padStart(11, 'a'), title: 'S' + i }));
  const { base, create } = await start(t, { lookupPlaylist: async () => ({ title: 'Doom', songs }) });
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: 'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf' });
  const s = await a.until(m => m.type === 'state' && m.current);
  assert.deepEqual([s.current.title, s.queue[0].title, s.queue.length], ['S0', 'S1', 200]);
  assert.match((await a.until(m => m.type === 'notice' && /Doom/.test(m.text))).text, /201 songs/);
  a.send({ type: 'clear' });
  await a.until(m => m.type === 'state' && m.current && !m.queue.some(q => !q.auto));
});

test('music keeps going by itself, unless switched off', async t => {
  const asked = [];
  const { base, create } = await start(t, {
    lookup: async () => ({ title: 'Band - One' }),
    findMore: async artist => { asked.push(artist); return [{ videoId: 'dQw4w9WgXcQ', title: 'Band - One' }, { videoId: 'bbbbbbbbbbb', title: 'Band - Two' }]; },
  });
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: URL1 });
  const s = await a.until(m => m.type === 'state' && m.queue.length);
  assert.deepEqual([asked[0], s.queue[0].title, s.queue[0].auto], ['Band', 'Band - Two', true]);
  a.send({ type: 'autoplay', on: false });
  await a.until(m => m.type === 'state' && m.current && !m.autoplay && m.queue.length === 0);
});

test('with nothing new to find, the room replays its own songs but never a broken one', async t => {
  const { base, create } = await start(t, { findMore: async () => [] });
  const a = await client(base, await create(), 'Ada');
  for (const id of ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc']) {
    a.send({ type: 'add', url: 'https://youtu.be/' + id });
    const s = await a.until(m => m.type === 'state' && (m.current?.videoId === id || m.queue.some(q => q.videoId === id)));
    if (s.current.videoId !== id) { a.send({ type: id[0] === 'c' ? 'skip' : 'unplayable', id: s.current.id }); await a.until(m => m.type === 'state' && m.current?.videoId === id); }
  }
  // a was unplayable, b and c played: with c on, b comes round again
  const s = await a.until(m => m.type === 'state' && m.current?.videoId === 'ccccccccccc' && m.queue.length);
  assert.deepEqual(s.queue.map(q => q.videoId), ['bbbbbbbbbbb']);
});

test('automatic picks skip other videos of a song that already played', async t => {
  const { base, create } = await start(t, {
    lookup: async () => ({ title: 'The Killers - Mr. Brightside - Remastered 2011' }),
    findMore: async () => [{ videoId: 'bbbbbbbbbbb', title: 'The Killers - Mr. Brightside (Official Music Video)' }, { videoId: 'ccccccccccc', title: 'The Killers - Human' }],
  });
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: URL1 });
  assert.equal((await a.until(m => m.type === 'state' && m.queue.length)).queue[0].title, 'The Killers - Human');
});

test('typing a song name shows results to that person only, and adds nothing', async t => {
  const songs = [{ videoId: 'dQw4w9WgXcQ', title: 'T', channel: 'C', length: 9 }], asked = [];
  const { base, create } = await start(t, { searchSongs: async q => (asked.push(q), { songs }) });
  const room = await create();
  const a = await client(base, room, 'Ada'), b = await client(base, room, 'Bo');
  a.send({ type: 'add', url: '  never gonna  ' });
  assert.deepEqual(await a.until(m => m.type === 'results'), { type: 'results', q: 'never gonna', songs });
  a.send({ type: 'add', url: 'Bohemian123' }); // as long as a video id, but still words
  await a.until(m => m.type === 'results' && m.q === 'Bohemian123');
  assert.deepEqual(asked, ['never gonna', 'Bohemian123']);
  a.send({ type: 'add', url: URL1 });
  await b.until(m => m.type === 'state' && m.current);
  assert.ok(!b.seen.some(m => m.type === 'results'));
  assert.equal(b.seen.filter(m => m.type === 'state' && m.queue.length).length, 0);
});

test('a failed or empty search is explained', async t => {
  const { base, create } = await start(t, { searchSongs: async () => ({ error: 'Nope' }) });
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: 'some song' });
  await a.until(m => m.type === 'notice' && m.text === 'Nope');
  a.send({ type: 'add', url: 'https://example.com/x' });
  await a.until(m => m.type === 'notice' && /doesn't look like/.test(m.text));
});

test('a song picked from the results keeps its title without another lookup', async t => {
  const { base, create } = await start(t, {
    searchSongs: async () => ({ songs: [{ videoId: 'dQw4w9WgXcQ', title: 'Real title', channel: 'C', length: 9 }] }),
    lookup: async () => { throw new Error('should not be needed'); },
  });
  const a = await client(base, await create(), 'Ada');
  a.send({ type: 'add', url: 'real title' });
  await a.until(m => m.type === 'results');
  await new Promise(r => setTimeout(r, 20));
  a.send({ type: 'add', url: URL1 });
  assert.equal((await a.until(m => m.type === 'state' && m.current)).current.title, 'Real title');
});
