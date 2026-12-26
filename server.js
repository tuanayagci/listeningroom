import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomInt, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, parseVideoId } from './room.js';

const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/sync.js': ['sync.js', 'text/javascript'],
};
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no look-alikes
const MAX_ROOMS = 1000;
const MAX_QUEUE = 200;
const MESSAGES_PER_10S = 100;

const newRoomId = () => Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)]).join('');

// Title from YouTube's public oEmbed endpoint. Dropped connections are common enough to retry;
// if YouTube still can't be reached, the id stands in for the title.
export async function lookupVideo(videoId, fetchFn = fetch) {
  const target = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchFn(`https://www.youtube.com/oembed?format=json&url=${target}`,
        { signal: AbortSignal.timeout(3000) });
      if (res.status === 400 || res.status === 404) return { error: "YouTube couldn't find that video." };
      if (res.status === 401 || res.status === 403) return { error: "That video can't be played outside YouTube. Try another upload of the song." };
      if (res.ok) return { title: String((await res.json()).title) };
      break;
    } catch { /* try again */ }
  }
  return { title: `YouTube video ${videoId}` };
}

export function createApp({ lookup = lookupVideo, emptyMs = 5 * 60_000, maxPeople = 50 } = {}) {
  const rooms = new Map();   // id -> { room, sockets, timer }

  function expireWhenEmpty(entry) {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => rooms.delete(entry.room.id), emptyMs);
    entry.timer.unref();
  }

  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    if (req.method === 'POST' && path === '/api/rooms') {
      if (rooms.size >= MAX_ROOMS) { res.writeHead(503).end(); return; }
      let id;
      do id = newRoomId(); while (rooms.has(id));
      const entry = { room: new Room(id), sockets: new Set(), timer: null };
      rooms.set(id, entry);
      expireWhenEmpty(entry);
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id }));
      return;
    }
    const file = /^\/r\/\w+$/.test(path) ? FILES['/'] : Object.hasOwn(FILES, path) ? FILES[path] : null;
    if (req.method !== 'GET' || !file) { res.writeHead(404).end('Not found'); return; }
    try {
      const body = await readFile(new URL('./public/' + file[0], import.meta.url));
      res.writeHead(200, {
        'content-type': file[1] + '; charset=utf-8',
        'cache-control': 'no-cache',
        // YouTube refuses to play embeds that arrive without a referrer.
        'referrer-policy': 'strict-origin-when-cross-origin',
      }).end(body);
    } catch { res.writeHead(500).end(); }
  });

  // Browsers always send Origin; only pages from this same site may connect.
  const sameSite = ({ origin, req }) => {
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  };
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096, verifyClient: sameSite });

  wss.on('connection', (ws, req) => {
    const send = m => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
    const notice = text => send({ type: 'notice', text });
    ws.on('error', () => {});
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });

    const entry = rooms.get(new URL(req.url, 'http://x').searchParams.get('room')?.toUpperCase());
    if (!entry) { send({ type: 'no-room' }); ws.close(); return; }

    const { room, sockets } = entry;
    const me = randomUUID();
    let joined = false, adding = false;
    let windowStart = 0, count = 0;

    const toAll = m => { for (const s of sockets) if (s.readyState === s.OPEN) s.send(JSON.stringify(m)); };
    const broadcast = () => toAll({ type: 'state', ...room.snapshot() });

    async function add(url) {
      const videoId = parseVideoId(url);
      if (!videoId) return notice("That doesn't look like a YouTube link to a single video.");
      const found = await lookup(videoId);
      if (found.error) return notice(found.error);
      if (room.queue.length >= MAX_QUEUE) return notice('The queue is full.');
      room.add(videoId, found.title, Date.now());
      broadcast();
    }

    ws.on('message', async data => {
      if (Date.now() - windowStart > 10_000) { windowStart = Date.now(); count = 0; }
      if (++count > MESSAGES_PER_10S) return ws.close(1008, 'Too many messages');
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      const now = Date.now();
      if (m.type === 'ping') return send({ type: 'pong', t: m.t, now });
      if (m.type === 'join' && !joined) {
        if (sockets.size >= maxPeople) { send({ type: 'full' }); return ws.close(); }
        joined = true;
        clearTimeout(entry.timer);
        sockets.add(ws);
        room.join(me, m.name);
        send({ type: 'welcome', you: me });
        return broadcast();
      }
      if (!joined) return;
      switch (m.type) {
        case 'add':
          if (adding) return notice('Still adding your last song. Try again in a moment.');
          adding = true;
          try { await add(m.url); } finally { adding = false; }
          return;
        case 'remove': room.remove(m.id); break;
        case 'play': room.play(now); break;
        case 'pause': room.pause(now); break;
        case 'seek': room.seek(m.position, now); break;
        case 'skip':
        case 'ended': if (!room.skip(m.id, now)) return; break;
        case 'unplayable': {
          const title = room.current?.title;
          if (!room.skip(m.id, now)) return;
          toAll({ type: 'notice', text: `Skipped "${title}": it can't be played here.` });
          break;
        }
        default: return;
      }
      broadcast();
    });

    ws.on('close', () => {
      if (!joined) return;
      sockets.delete(ws);
      room.leave(me);
      if (sockets.size === 0) expireWhenEmpty(entry);
      else broadcast();
    });
  });

  // Drop connections that vanished without closing (laptop asleep, lost signal).
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 20_000);
  heartbeat.unref();

  function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    server.close();
    server.closeAllConnections();
  }

  return { server, rooms, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST || 'localhost'; // this computer only, unless HOST says otherwise
  const app = createApp();
  app.server.listen(port, host, () => console.log(`Listening room: http://localhost:${port}`));
  process.on('SIGTERM', () => { app.close(); process.exit(0); });
}
