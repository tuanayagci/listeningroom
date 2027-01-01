// Turns links into something the player can play: { videoId, title } or { error }.

// Dropped connections are common enough to be worth retrying.
async function fetchRetry(fetchFn, url, init = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetchFn(url, { ...init, signal: AbortSignal.timeout(3000) });
    } catch (e) { if (attempt === 3) throw e; }
  }
}

// Title from YouTube's public oEmbed endpoint. If YouTube can't be reached, the id stands in for it.
export async function lookupVideo(videoId, fetchFn = fetch) {
  const target = encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`);
  try {
    const res = await fetchRetry(fetchFn, `https://www.youtube.com/oembed?format=json&url=${target}`);
    if (res.status === 400 || res.status === 404) return { error: "YouTube couldn't find that video." };
    if (res.status === 401 || res.status === 403) return { error: "That video can't be played outside YouTube. Try another upload of the song." };
    if (res.ok) return { title: String((await res.json()).title) };
  } catch { /* fall through */ }
  return { title: `YouTube video ${videoId}` };
}

// ---------- Spotify ----------

export function parseSpotifyId(text) {
  if (typeof text !== 'string') return null;
  return text.trim().match(
    /^(?:spotify:track:|(?:https?:\/\/)?open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/)([A-Za-z0-9]{22})(?:[/?#]|$)/i)?.[1] ?? null;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decode = s => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (all, hex, dec, name) =>
  hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(+dec) : ENTITIES[name] ?? all);

// The page's link-preview tags carry everything we need, no Spotify account required.
export function readTrack(html) {
  const tag = name => {
    const m = html.match(new RegExp(`<meta (?:property|name)="${name}" content="([^"]*)"`));
    return m ? decode(m[1]) : '';
  };
  const title = tag('og:title'), artist = tag('music:musician_description');
  return title && artist ? { title, artist, length: Number(tag('music:duration')) || 0 } : null;
}

// "PT3M34S" -> 214
export function seconds(iso) {
  const m = /^P(?:\d+D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? '');
  return m ? (+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0) : 0;
}

const OTHER_VERSIONS = ['live', 'cover', 'remix', 'karaoke', 'instrumental', 'acoustic', 'slowed', 'sped up', 'nightcore', '8d', 'reaction', 'tutorial'];
const plain = s => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;

// Lowest score wins: close in length, no unwanted version words, right artist, high in the results.
export function pickVideo(track, videos) {
  const wanted = plain(track.title), artist = plain(track.artist.split(',')[0]);
  const score = (v, rank) => {
    const title = plain(v.title);
    let s = rank + (track.length && v.length ? Math.min(60, Math.abs(v.length - track.length)) : 30);
    for (const word of OTHER_VERSIONS) if (title.includes(` ${word} `) && !wanted.includes(` ${word} `)) s += 30;
    if (!(title + plain(v.channel)).includes(artist)) s += 20;
    return s;
  };
  return videos.map((v, i) => ({ v, s: score(v, i) })).filter(({ v }) => v.embeddable)
    .sort((a, b) => a.s - b.s)[0]?.v ?? null;
}

// ---------- YouTube search and playlists (need an API key) ----------

const NOT_ANSWERING = "YouTube search isn't answering, or today's searches are used up. Paste a YouTube link instead.";
const MAX_PLAYLIST = 200;

// Anything else typed in the box is a song to search for.
export const looksLikeLink = text => /^(https?:\/\/|spotify:|[\w-]+(\.[\w-]+)+\/)\S+$/i.test(text.trim());

// Only real playlist pages: a song link that happens to carry a list adds just that song.
export function parsePlaylistId(text) {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^(?:https?:\/\/)?(?:www\.|m\.|music\.)?youtube\.com\/playlist\?(.*)$/i);
  const id = m && new URLSearchParams(m[1]).get('list');
  return /^[\w-]{10,64}$/.test(id ?? '') ? id : null;
}

const withoutBrackets = s => s.replace(/[([{].*?[)\]}]/g, ' ').replace(/\s+/g, ' ').trim();
export const artistOf = title => withoutBrackets(title).split(/\s[-–—|]\s/)[0].trim() || title;
// Just the song's name, so different uploads of it compare equal: "Queen - X - Remastered 2011" -> " x "
// Some uploads put the artist second, so say who it is when you know.
export function songOf(title, artist = '') {
  const [first, second] = withoutBrackets(title).split(/\s[-–—|]\s/).map(plain);
  return !second || second === plain(artist) ? first : second;
}

// Uploads name the same song in endless ways, so look for its name anywhere in the title.
export const isHeard = (title, names) => names.some(n => n.trim() && plain(title).includes(n));

function remember(cache, key, value) {
  if (cache.size >= 1000) cache.delete(cache.keys().next().value);
  cache.set(key, value);
  return value;
}

export function createYouTube(apiKey, fetchFn = fetch) {
  const tracks = new Map(), artists = new Map(), searches = new Map(); // searches are limited per day, so never repeat one

  const api = async (path, params) => {
    const res = await fetchRetry(fetchFn, `https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(params)}`,
      { headers: { 'x-goog-api-key': apiKey } });
    if (!res.ok) {
      const reason = (await res.json().catch(() => null))?.error?.errors?.[0]?.reason ?? '';
      console.error(`YouTube ${path} failed: ${res.status} ${reason}`);
      throw Object.assign(new Error(`YouTube ${res.status}`), { status: res.status, reason });
    }
    return res.json();
  };

  // Search, then fetch lengths and embedding permission. Best hit first.
  async function search(q, maxResults) {
    const { items: hits = [] } = await api('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults, q });
    const ids = hits.map(h => h.id?.videoId).filter(Boolean);
    if (!ids.length) return [];
    const { items = [] } = await api('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') });
    return items.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)).map(d => ({
      id: d.id, title: d.snippet.title, channel: d.snippet.channelTitle,
      length: seconds(d.contentDetails.duration), embeddable: d.status.embeddable !== false,
    }));
  }

  // What people see when they type a song name.
  async function searchSongs(q) {
    const key = plain(q).trim() || q;
    if (searches.has(key)) return searches.get(key);
    if (!apiKey) return { error: "Search isn't switched on yet. Paste a YouTube link instead." };
    try {
      const unasked = OTHER_VERSIONS.filter(w => !plain(q).includes(` ${w} `));
      const other = v => unasked.some(w => plain(v.title).includes(` ${w} `)); // karaoke, covers... go last
      const songs = (await search(q, 10)).filter(v => v.embeddable).sort((a, b) => other(a) - other(b)).slice(0, 8)
        .map(v => ({ videoId: v.id, title: v.title, channel: v.channel, length: v.length }));
      return songs.length ? remember(searches, key, { songs }) : { error: `Nothing found for "${q}".` };
    } catch { return { error: NOT_ANSWERING }; }
  }

  async function lookupSpotify(id) {
    if (tracks.has(id)) return tracks.get(id);
    if (!apiKey) return { error: "Spotify links aren't switched on yet. Paste a YouTube link instead." };
    let track = null;
    try {
      const res = await fetchRetry(fetchFn, `https://open.spotify.com/track/${id}`);
      if (res.ok) track = readTrack(await res.text());
    } catch { /* reported below */ }
    if (!track) return { error: "Couldn't read that song from Spotify. Check the link, or paste a YouTube link instead." };
    let match;
    try { match = pickVideo(track, await search(`${track.artist} ${track.title}`, 10)); } catch { return { error: NOT_ANSWERING }; }
    if (!match) return { error: `Couldn't find "${track.title}" on YouTube.` };
    return remember(tracks, id, { videoId: match.id, title: `${track.artist} - ${track.title}` });
  }

  async function lookupPlaylist(id) {
    if (!apiKey) return { error: "Playlists aren't switched on yet. Paste a link to a single song instead." };
    if (id.startsWith('RD')) return { error: "YouTube's automatic mixes can't be added. Try a normal playlist." };
    try {
      const songs = [];
      let pageToken = '';
      do {
        const page = await api('playlistItems', { part: 'snippet', maxResults: 50, playlistId: id, ...(pageToken && { pageToken }) });
        const found = (page.items ?? []).map(i => ({ videoId: i.snippet.resourceId.videoId, title: i.snippet.title }));
        if (found.length) {
          const { items = [] } = await api('videos', { part: 'status', id: found.map(s => s.videoId).join(',') });
          const playable = new Set(items.filter(v => v.status.embeddable !== false).map(v => v.id));
          songs.push(...found.filter(s => playable.has(s.videoId))); // drops private and deleted ones too
        }
        pageToken = page.nextPageToken;
      } while (pageToken && songs.length < MAX_PLAYLIST);
      if (!songs.length) return { error: 'Nothing in that playlist can be played here.' };
      const { items: [list] = [] } = await api('playlists', { part: 'snippet', id });
      return { title: list?.snippet.title ?? 'the playlist', songs: songs.slice(0, MAX_PLAYLIST + 1) };
    } catch (e) {
      return { error: e.status === 404 || e.status === 400 || e.reason === 'playlistItemsNotAccessible' ? "That playlist is private or doesn't exist. Set it to Unlisted or Public and try again." : NOT_ANSWERING };
    }
  }

  // Song-length videos by an artist: no live versions, covers or repeats. [] if there's nothing.
  async function findMore(artist) {
    const key = plain(artist);
    if (artists.has(key)) return artists.get(key);
    if (!apiKey) return [];
    const seen = [];
    const songs = (await search(`${artist} official audio`, 25)).filter(v => {
      const title = plain(v.title);
      if (!v.embeddable || v.length < 90 || v.length > 600 || isHeard(v.title, seen)) return false;
      if (OTHER_VERSIONS.some(w => title.includes(` ${w} `))) return false;
      seen.push(songOf(v.title, artist));
      return true;
    }).map(v => ({ videoId: v.id, title: v.title }));
    return remember(artists, key, songs);
  }

  return { searchSongs, lookupSpotify, lookupPlaylist, findMore };
}

export const createSpotifyLookup = (apiKey, fetchFn) => createYouTube(apiKey, fetchFn).lookupSpotify;
