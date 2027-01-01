import { targetPosition, needsSeek, bestOffset } from './sync.js';
import { makeRoomId, nameFromId, whatToRestore, faceFor } from './rooms.js';

const $ = id => document.getElementById(id);
const roomId = location.pathname.match(/^\/r\/([\w-]+)$/)?.[1]?.toLowerCase();
const PERMANENT_ERRORS = new Set([2, 100, 101, 150]); // bad id, removed, embedding not allowed

let ws, state = null, me = null, name = '', retry = 0, gone = false;
let samples = [], offset = 0;

function show(id) {
  for (const s of ['home', 'lobby', 'gone', 'room']) $(s).hidden = s !== id;
}
const store = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

// ---------- Rooms this browser remembers ----------

function savedRooms() {
  try { return JSON.parse(store.get('rooms')) ?? {}; } catch { return {}; }
}
function saveRoom(id, changes) {
  const rooms = savedRooms();
  rooms[id] = { ...rooms[id], ...changes };
  store.set('rooms', JSON.stringify(rooms));
}
const roomTitle = () => state?.name || savedRooms()[roomId]?.name || nameFromId(roomId);

let restoring = false; // our saved songs are on their way to the server; don't overwrite them yet
function remember() {
  if (!state || gone || (restoring && !state.current)) return;
  const { name, current, queue, playing, autoplay } = state, now = Date.now();
  saveRoom(roomId, { name: name || roomTitle(), current, queue, playing, autoplay, position: targetPosition(state, now, offset), savedAt: now });
}
setInterval(() => { if (ws?.readyState === WebSocket.OPEN) remember(); }, 5000);

// ---------- Connection ----------

const send = m => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m)); };
let joined = false, waitingSong = null; // a song pasted before we're connected
function addSong() {
  closeResults();
  const url = $('url').value;
  if (!joined && waitingSong) return notice('Still connecting. Try again in a moment.');
  if (joined) send({ type: 'add', url });
  else { waitingSong = url; notice('Connecting. That goes through as soon as we are.'); }
  $('url').value = '';
}
const ping = () => send({ type: 'ping', t: Date.now() });

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?room=${roomId}`);
  ws.onopen = () => {
    retry = 0; samples = [];
    $('connection').textContent = '';
    send({ type: 'join', name, roomName: savedRooms()[roomId]?.name });
    for (let i = 0; i < 4; i++) setTimeout(ping, i * 250);
  };
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.type === 'state') { state = m; lastSeek = 0; render(); tick(); remember(); }
    else if (m.type === 'welcome') {
      me = m.you;
      $('chat').replaceChildren();
      for (const message of m.chat ?? []) showMessage(message);
      const saved = m.fresh && whatToRestore(savedRooms()[roomId], Date.now());
      if (m.fresh) loadedId = null;
      if (saved) {
        restoring = true;
        setTimeout(() => { restoring = false; }, 3000);
        send({ type: 'restore', ...saved });
      }
      joined = true;
      if (waitingSong) { send({ type: 'add', url: waitingSong }); waitingSong = null; }
    }
    else if (m.type === 'chat') showMessage(m.message);
    else if (m.type === 'results') showResults(m);
    else if (m.type === 'notice') notice(m.text);
    else if (m.type === 'pong') {
      samples = [...samples, { sent: m.t, received: Date.now(), server: m.now }].slice(-8);
      offset = bestOffset(samples);
    } else if (m.type === 'bad-room' || m.type === 'full') {
      gone = true;
      const full = m.type === 'full';
      $('gone-title').textContent = full ? "It's packed in there" : "That link doesn't look right";
      $('gone-text').textContent = full ? 'The room is full. Try again when someone leaves.' : 'Ask your friend to send it again, or make a room of your own.';
      player?.destroy(); player = null; ready = false;
      show('gone');
    }
  };
  ws.onclose = () => {
    joined = false;
    if (gone) return;
    $('connection').textContent = 'Reconnecting…';
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}
setInterval(ping, 10_000);

// ---------- Player ----------

let player = null, ready = false, loadedId = null, loadedAt = 0, lastSeek = 0, stalledSince = 0, dragging = false;

const apiReady = new Promise(resolve => { window.onYouTubeIframeAPIReady = resolve; });
function loadApi() {
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => notice("YouTube didn't load. Check your connection or ad blocker, then refresh.");
  document.head.append(s);
}

async function createPlayer(videoId) {
  player = {}; // claimed, so this runs only once
  await apiReady;
  if (gone) return;
  player = new YT.Player('player', {
    width: '100%', height: '100%', videoId,
    playerVars: { controls: 0, disablekb: 1, playsinline: 1, rel: 0, origin: location.origin },
    events: {
      onReady: () => { ready = true; player.setVolume(+$('volume').value); tick(); },
      onStateChange: e => { if (e.data === YT.PlayerState.ENDED) tick(); },
      onError: e => {
        if (PERMANENT_ERRORS.has(e.data)) send({ type: 'unplayable', id: loadedId });
        else notice(`YouTube couldn't play this here (error ${e.data}). Try refreshing.`);
      },
    },
  });
}

// Bring this browser's player in line with the room. Runs every second and on every change.
function tick() {
  if (!state) return;
  const song = state.current;
  if (!song) {
    if (ready && loadedId !== null) player.stopVideo();
    loadedId = null; $('hint').hidden = true;
    return;
  }
  if (!player) { createPlayer(song.videoId); return; }
  if (!ready) return;

  const now = Date.now();
  const target = targetPosition(state, now, offset);
  if (loadedId !== song.id) {
    loadedId = song.id; loadedAt = lastSeek = now; stalledSince = 0;
    const what = { videoId: song.videoId, startSeconds: target };
    if (state.playing) player.loadVideoById(what); else player.cueVideoById(what);
    return;
  }

  const S = YT.PlayerState, ps = player.getPlayerState();
  const settled = now - loadedAt > 2000; // just after a load, the player still reports the old song
  const length = settled ? player.getDuration() || 0 : 0;
  const live = !!player.getVideoData?.()?.isLive;

  if (state.playing && length && !live && (target > length + 1 || (ps === S.ENDED && target > length - 3))) {
    send({ type: 'ended', id: song.id });
    return;
  }
  if (state.playing) {
    if (ps !== S.PLAYING && ps !== S.BUFFERING) player.playVideo();
  } else if (ps === S.PLAYING || ps === S.BUFFERING) player.pauseVideo();

  if (settled && !live && (ps === S.PLAYING || ps === S.PAUSED || ps === S.ENDED)
      && now - lastSeek > 2500 && needsSeek(player.getCurrentTime(), target)) {
    lastSeek = now;
    player.seekTo(target, true);
  }

  const stalled = state.playing && ps !== S.PLAYING && ps !== S.BUFFERING;
  stalledSince = stalled ? stalledSince || now : 0;
  $('hint').hidden = !(stalled && now - stalledSince > 3000);
  if (!dragging) drawTime(target, length);
}
setInterval(tick, 1000);

// ---------- Page ----------

function clock(s) {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

const fillSlider = el => el.style.setProperty('--fill', `${100 * el.value / el.max}%`);

function drawTime(position, length) {
  $('seek').disabled = !length;
  $('seek').max = Math.max(1, Math.floor(length));
  $('seek').value = position;
  fillSlider($('seek'));
  $('seek').setAttribute('aria-valuetext', clock(position));
  $('elapsed').textContent = clock(length ? Math.min(position, length) : position);
  $('length').textContent = clock(length);
}

let noticeTimer;
function notice(text) {
  $('notice').textContent = text;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { $('notice').textContent = ''; }, 8000);
}

function render() {
  const { current, playing, queue, members } = state;
  $('idle').hidden = !!current;
  $('title').textContent = current?.title ?? '';
  $('toggle').textContent = playing ? 'Pause' : 'Play';
  $('toggle').disabled = $('skip').disabled = !current;
  if (!current) drawTime(0, 0);
  const title = roomTitle();
  for (const el of document.querySelectorAll('.room-title')) el.textContent = title;
  document.title = current ? `${current.title} · ${title}` : title;

  $('members').replaceChildren(...members.map(m => {
    const li = document.createElement('li'), face = document.createElement('span');
    face.className = 'face';
    face.textContent = faceFor(m.name);
    face.setAttribute('aria-hidden', 'true');
    li.append(face, m.id === me ? `${m.name} (you)` : m.name);
    return li;
  }));
  $('clear').hidden = queue.length < 2;
  $('autoplay').checked = state.autoplay;
  $('queue-empty').hidden = queue.length > 0;
  $('queue').replaceChildren(...queue.map(s => {
    const li = document.createElement('li'), t = document.createElement('span'), b = document.createElement('button');
    t.textContent = s.title;
    if (s.auto) {
      const why = document.createElement('small');
      why.textContent = 'Picked for you';
      t.append(why);
    }
    b.textContent = 'Remove';
    b.setAttribute('aria-label', `Remove ${s.title}`);
    b.onclick = () => send({ type: 'remove', id: s.id });
    li.append(t, b);
    return li;
  }));
}

// Songs found for what this person typed. Picking one adds it for everyone.
function showResults({ q, songs }) {
  $('results-title').textContent = `Results for "${q}"`;
  $('results-list').replaceChildren(...songs.map(s => {
    const li = document.createElement('li'), t = document.createElement('span'), by = document.createElement('small'), b = document.createElement('button');
    by.textContent = s.length ? `${s.channel} · ${clock(s.length)}` : s.channel;
    t.append(s.title, by);
    b.type = 'button';
    b.textContent = 'Add';
    b.setAttribute('aria-label', `Add ${s.title}`);
    b.onclick = () => {
      if (!joined) return notice('Still connecting. Try again in a moment.');
      send({ type: 'add', url: `https://youtu.be/${s.videoId}` });
      closeResults();
      $('url').focus({ preventScroll: true });
    };
    li.append(t, b);
    return li;
  }));
  $('results').hidden = false;
  $('results-list').scrollTop = 0;
}
function closeResults() { $('results').hidden = true; }

function showMessage({ name: from, text, at }) {
  const box = $('chat'), atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const p = document.createElement('p'), who = document.createElement('strong'), when = document.createElement('time');
  who.textContent = `${faceFor(from)} ${from}`;
  when.textContent = new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  p.append(who, ' ', when, document.createElement('br'), text);
  box.append(p);
  while (box.childElementCount > 200) box.firstChild.remove();
  if (atBottom) box.scrollTop = box.scrollHeight; // don't yank someone who is reading back
}
$('chat-form').onsubmit = e => {
  e.preventDefault();
  if (!joined) return; // keep the text until we're connected
  send({ type: 'chat', text: $('chat-text').value });
  $('chat-text').value = '';
  $('chat').scrollTop = $('chat').scrollHeight;
};

$('autoplay').onchange = () => send({ type: 'autoplay', on: $('autoplay').checked });
$('clear').onclick = () => { if (confirm('Clear every song waiting in the queue, for everyone?')) send({ type: 'clear' }); };
$('toggle').onclick = () => send({ type: state.playing ? 'pause' : 'play' });
$('skip').onclick = () => { if (state.current) send({ type: 'skip', id: state.current.id }); };
$('seek').oninput = () => { dragging = true; fillSlider($('seek')); $('elapsed').textContent = clock(+$('seek').value); };
$('seek').onchange = () => { dragging = false; send({ type: 'seek', position: +$('seek').value }); };
$('volume').oninput = () => { fillSlider($('volume')); store.set('volume', $('volume').value); if (ready) player.setVolume(+$('volume').value); };
$('add-form').onsubmit = e => { e.preventDefault(); addSong(); };
$('results-close').onclick = closeResults;
$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    $('copy').textContent = 'Link copied!';
    setTimeout(() => { $('copy').textContent = 'Invite a friend'; }, 2000);
  } catch { notice(`Copy this link: ${location.href}`); }
};
$('room-form').onsubmit = e => {
  e.preventDefault();
  const title = $('room-name').value.trim();
  if (!title) return;
  const id = makeRoomId(title);
  saveRoom(id, { name: title, savedAt: Date.now() });
  location.href = '/r/' + id;
};
$('join-form').onsubmit = e => {
  e.preventDefault();
  name = $('name').value;
  store.set('name', name);
  show('room');
  $('connection').textContent = 'Connecting…';
  connect();
};

function renderHome() {
  const myName = store.get('name');
  $('hello').textContent = myName ? `Hi, ${myName}!` : 'Hi there!';
  const rooms = Object.entries(savedRooms()).sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0));
  $('mine').hidden = !rooms.length;
  $('room-label').textContent = rooms.length ? 'Make another room' : 'Name your room';
  $('rooms').replaceChildren(...rooms.map(([id, r]) => {
    const li = document.createElement('li'), link = document.createElement('a'), song = document.createElement('small'), b = document.createElement('button');
    const title = r.name || nameFromId(id);
    link.href = '/r/' + id;
    song.textContent = r.current ? `Last on: ${r.current.title}` : 'No songs yet';
    link.append(title, song);
    b.className = 'quiet';
    b.textContent = 'Forget';
    b.setAttribute('aria-label', `Forget ${title}`);
    b.onclick = () => {
      if (!confirm(`Forget "${title}" on this device? Its link will still work.`)) return;
      const all = savedRooms();
      delete all[id];
      store.set('rooms', JSON.stringify(all));
      renderHome();
    };
    li.append(link, b);
    return li;
  }));
}

$('volume').value = store.get('volume') ?? 70;
fillSlider($('volume'));
if (roomId) {
  for (const el of document.querySelectorAll('.room-title')) el.textContent = roomTitle();
  document.title = roomTitle();
  $('name').value = store.get('name') ?? '';
  show('lobby'); $('name').focus(); loadApi();
} else { renderHome(); show('home'); }
