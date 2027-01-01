import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { WebSocketServer } from 'ws';
import { Room, parseVideoId } from './room.js';
import { artistOf, createYouTube, lookupVideo, parsePlaylistId, parseSpotifyId, isHeard, looksLikeLink, songOf } from './lookup.js';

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

const youtube = createYouTube(process.env.YOUTUBE_API_KEY);

export function createApp({
  lookup = lookupVideo, lookupSpotify = youtube.lookupSpotify,
  lookupPlaylist = youtube.lookupPlaylist, findMore = youtube.findMore, searchSongs = youtube.searchSongs,
  maxPeople = 12, maxRooms = 1000, clock = Date.now,
} = {}) {
  const rooms = new Map();   // id -> { room, sockets, emptyAt }
  const titles = new Map();  // videoId -> title, for songs already seen in search results

  // Every valid link is a room, made the first time someone walks in.
  function enter(id) {
    let entry = rooms.get(id);
    if (entry) return entry;
    if (rooms.size >= maxRooms) {
      const empty = [...rooms.values()].filter(e => e.sockets.size === 0);
      if (!empty.length) return null;
      rooms.delete(empty.reduce((a, b) => (b.emptyAt < a.emptyAt ? b : a)).room.id);
    }
    entry = { room: new Room(id), sockets: new Set(), emptyAt: null, picking: false, turn: 0, pausePicksUntil: 0 };
    rooms.set(id, entry);
    return entry;
  }

  const tell = ({ room, sockets }) => {
    const text = JSON.stringify({ type: 'state', ...room.snapshot() });
    for (const s of sockets) if (s.readyState === s.OPEN) s.send(text);
  };

  // When the last song is on, line up another: first something new by the artists people
  // have been choosing here, taking turns; failing that, the song that hasn't played for longest.
  async function keepGoing(entry) {
    const { room } = entry;
    const wanted = () => room.autoplay && room.current && !room.queue.length;
    if (entry.picking || !wanted()) return;
    entry.picking = true;
    try {
      const played = new Set(room.history.map(s => s.videoId));
      const artists = [...new Set(room.history.filter(s => !s.auto).reverse().map(s => artistOf(s.title)))].slice(0, 8);
      let pick = null;
      for (let i = 0; i < Math.min(3, artists.length) && !pick && Date.now() > entry.pausePicksUntil; i++) {
        try {
          const artist = artists[entry.turn++ % artists.length];
          const songs = await findMore(artist);
          const heard = room.history.map(s => songOf(s.title, artist));
          pick = songs.find(s => !played.has(s.videoId) && !isHeard(s.title, heard) && !room.unwanted.has(s.videoId));
        } catch { entry.pausePicksUntil = Date.now() + 10 * 60_000; } // out of searches: leave it a while
      }
      pick ??= room.history.find(s => s.videoId !== room.current?.videoId && !room.unwanted.has(s.videoId));
      if (pick && wanted()) { room.add(pick.videoId, pick.title, clock(), true); tell(entry); }
    } finally { entry.picking = false; }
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
    const broadcast = () => { tell(entry); keepGoing(entry); };

    async function addPlaylist(id) {
      notice('Opening that playlist…');
      const found = await lookupPlaylist(id);
      if (found.error) return notice(found.error);
      let added = 0;
      for (const s of found.songs) {
        if (room.queue.length >= MAX_QUEUE) break;
        room.add(s.videoId, s.title, clock());
        added++;
      }
      if (!added) return notice('The queue is full.');
      broadcast();
      notice(`Added ${added} ${added === 1 ? 'song' : 'songs'} from "${found.title}".`);
    }

    async function add(text) {
      if (typeof text !== 'string' || !text.trim()) return;
      const url = text.trim();
      if (!looksLikeLink(url)) {
        const q = url.slice(0, 100);
        notice('Searching…');
        const found = await searchSongs(q);
        if (found.error) return notice(found.error);
        notice('');
        if (titles.size > 5000) titles.clear();
        for (const s of found.songs) titles.set(s.videoId, s.title);
        return send({ type: 'results', q, songs: found.songs });
      }
      const playlistId = parsePlaylistId(url);
      if (playlistId) return addPlaylist(playlistId);
      if (/spotify\.com\/(intl-[a-z-]+\/)?(playlist|album)\//i.test(url)) {
        return notice("Spotify playlists and albums can't be added. Paste a single song, or a YouTube playlist.");
      }
      const spotifyId = parseSpotifyId(url);
      const videoId = spotifyId ? null : parseVideoId(url);
      if (!spotifyId && !videoId) return notice("That doesn't look like a YouTube link or a Spotify link to a single song.");
      if (spotifyId) notice('Finding that song on YouTube…');
      const found = spotifyId ? await lookupSpotify(spotifyId) : { videoId, ...(titles.has(videoId) ? { title: titles.get(videoId) } : await lookup(videoId)) };
      if (found.error) return notice(found.error);
      if (room.queue.length >= MAX_QUEUE) return notice('The queue is full.');
      room.add(found.videoId, found.title, clock());
      if (spotifyId) notice('Found it.');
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
        send({ type: 'welcome', you: me, fresh: !room.used, chat: room.chat });
        return broadcast();
      }
      if (!joined) return;
      switch (m.type) {
        case 'add':
          if (adding) return notice('Still working on your last one. Try again in a moment.');
          adding = true;
          try { await add(m.url); } finally { adding = false; }
          return;
        case 'chat': {
          const message = room.say(me, m.text, now);
          if (message) toAll({ type: 'chat', message });
          return;
        }
        case 'restore': if (!room.restore(m, now)) return; break;
        case 'remove': room.remove(m.id); break;
        case 'clear': room.clear(); break;
        case 'autoplay': room.setAutoplay(m.on === true); break;
        case 'play': room.play(now); break;
        case 'pause': room.pause(now); break;
        case 'seek': room.seek(m.position, now); break;
        case 'skip':
        case 'ended': if (!room.skip(m.id, now)) return; break;
        case 'unplayable': {
          const { title, videoId } = room.current ?? {};
          if (!room.skip(m.id, now)) return;
          room.unwanted.add(videoId);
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
