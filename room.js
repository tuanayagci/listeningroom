// Room state. Times are milliseconds passed in by the caller; positions are seconds.

const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);

export function parseVideoId(text) {
  if (typeof text !== 'string') return null;
  let s = text.trim();
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  let url;
  try { url = new URL(s); } catch { return null; }
  let id = null;
  if (url.hostname === 'youtu.be') id = url.pathname.split('/')[1];
  else if (HOSTS.has(url.hostname)) {
    id = url.searchParams.get('v')
      ?? url.pathname.match(/^\/(?:shorts|live|embed)\/([^/]+)/)?.[1];
  }
  return /^[\w-]{11}$/.test(id ?? '') ? id : null;
}

export class Room {
  constructor(id) {
    this.id = id;
    this.name = null;
    this.used = false;   // has this room ever held a song?
    this.members = new Map();
    this.chat = [];      // the last 100 messages
    this.queue = [];
    this.current = null;
    this.playing = false;
    this.position = 0;   // where the song was at `updatedAt`
    this.updatedAt = 0;
    this.nextItem = 1;
  }

  join(memberId, name) {
    const clean = String(name ?? '').trim().slice(0, 30) || 'Guest';
    this.members.set(memberId, clean);
  }

  say(memberId, text, now) {
    const clean = typeof text === 'string' ? text.trim().slice(0, 500) : '';
    if (!clean) return null;
    const message = { name: this.members.get(memberId), text: clean, at: now };
    this.chat = [...this.chat, message].slice(-100);
    return message;
  }

  leave(memberId) { this.members.delete(memberId); }

  positionAt(now) {
    return this.playing ? this.position + (now - this.updatedAt) / 1000 : this.position;
  }

  #set(playing, position, now) {
    this.playing = playing;
    this.position = position;
    this.updatedAt = now;
  }

  #advance(now) {
    this.current = this.queue.shift() ?? null;
    this.#set(this.current !== null, 0, now);
  }

  add(videoId, title, now) {
    this.used = true;
    this.queue.push({ id: this.nextItem++, videoId, title });
    if (!this.current) this.#advance(now);
  }

  // Put back what a visitor's browser remembers, unless the room already has a life of its own.
  restore({ current, queue, position, playing }, now) {
    if (this.used) return false;
    const clean = s => /^[\w-]{11}$/.test(s?.videoId ?? '')
      ? [{ videoId: s.videoId, title: String(s.title ?? s.videoId).slice(0, 200) }] : [];
    const first = clean(current);
    const songs = [...first, ...(Array.isArray(queue) ? queue : []).slice(0, 200).flatMap(clean)];
    for (const s of songs) this.add(s.videoId, s.title, now);
    if (songs.length) {
      const at = first.length && Number.isFinite(position) ? Math.max(0, position) : 0;
      this.#set(playing === true, at, now);
    }
    return true;
  }

  remove(itemId) { this.queue = this.queue.filter(s => s.id !== itemId); }

  play(now) { if (this.current) this.#set(true, this.positionAt(now), now); }
  pause(now) { if (this.current) this.#set(false, this.positionAt(now), now); }

  seek(seconds, now) {
    if (this.current && Number.isFinite(seconds)) this.#set(this.playing, Math.max(0, seconds), now);
  }

  // The caller names the song it means, so repeated reports advance only once.
  skip(itemId, now) {
    if (!this.current || this.current.id !== itemId) return false;
    this.#advance(now);
    return true;
  }

  snapshot() {
    return {
      name: this.name,
      current: this.current,
      playing: this.playing,
      position: this.position,
      updatedAt: this.updatedAt,
      queue: this.queue,
      members: [...this.members].map(([id, name]) => ({ id, name })),
    };
  }
}
