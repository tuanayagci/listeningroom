import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, parseVideoId } from './room.js';

const FILES = {
  '/': ['index.html', 'text/html'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
  '/rooms.js': ['rooms.js', 'text/javascript'],
  '/sync.js': ['sync.js', 'text/javascript'],
};
const ROOM_ID = /^[a-z0-9][a-z0-9-]{2,49}$/;
const AWAY_MS = 60_000; // an empty room pauses, unless someone is back within this time
const MAX_QUEUE = 200;
const MESSAGES_PER_10S = 100;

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

export function createApp({ lookup = lookupVideo, maxPeople = 12, maxRooms = 1000, clock = Date.now } = {}) {
  const rooms = new Map();   // id -> { room, sockets, emptyAt }

  // Every valid link is a room, made the first time someone walks in.
  function enter(id) {
    let entry = rooms.get(id);
    if (entry) return entry;
    if (rooms.size >= maxRooms) {
      const empty = [...rooms.values()].filter(e => e.sockets.size === 0);
      if (!empty.length) return null;
      rooms.delete(empty.reduce((a, b) => (b.emptyAt < a.emptyAt ? b : a)).room.id);
    }
    entry = { room: new Room(id), sockets: new Set(), emptyAt: null };
    rooms.set(id, entry);
    return entry;
  }

  const server = http.createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const file = /^\/r\/[\w-]+$/.test(path) ? FILES['/'] : Object.hasOwn(FILES, path) ? FILES[path] : null;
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
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024, verifyClient: sameSite });

  wss.on('connection', (ws, req) => {
    const send = m => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); };
    const notice = text => send({ type: 'notice', text });
    ws.on('error', () => {});
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });

    const roomId = new URL(req.url, 'http://x').searchParams.get('room')?.toLowerCase() ?? '';
    if (!ROOM_ID.test(roomId)) { send({ type: 'bad-room' }); ws.close(); return; }

    let entry, room, sockets; // set on joining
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
      room.add(videoId, found.title, clock());
      broadcast();
    }

    ws.on('message', async data => {
      if (Date.now() - windowStart > 10_000) { windowStart = Date.now(); count = 0; }
      if (++count > MESSAGES_PER_10S) return ws.close(1008, 'Too many messages');
      let m;
      try { m = JSON.parse(data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      const now = clock();
      if (m.type === 'ping') return send({ type: 'pong', t: m.t, now });
      if (m.type === 'join' && !joined) {
        entry = enter(roomId);
        if (!entry || entry.sockets.size >= maxPeople) { send({ type: 'full' }); return ws.close(); }
        ({ room, sockets } = entry);
        joined = true;
        if (sockets.size === 0 && entry.emptyAt !== null && now - entry.emptyAt > AWAY_MS) room.pause(entry.emptyAt);
        room.name ??= String(m.roomName ?? '').trim().slice(0, 40) || null;
        sockets.add(ws);
        room.join(me, m.name);
        send({ type: 'welcome', you: me, fresh: !room.used });
        return broadcast();
      }
      if (!joined) return;
      switch (m.type) {
        case 'add':
          if (adding) return notice('Still adding your last song. Try again in a moment.');
          adding = true;
          try { await add(m.url); } finally { adding = false; }
          return;
        case 'restore': if (!room.restore(m, now)) return; break;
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
      if (sockets.size === 0) entry.emptyAt = clock();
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
