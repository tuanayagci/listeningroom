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

export function createSpotifyLookup(apiKey, fetchFn = fetch) {
  const known = new Map(); // searches are limited per day, so never repeat one
  const api = async (path, params) => {
    const res = await fetchRetry(fetchFn, `https://www.googleapis.com/youtube/v3/${path}?${new URLSearchParams(params)}`,
      { headers: { 'x-goog-api-key': apiKey } });
    if (!res.ok) { console.error(`YouTube ${path} failed: ${res.status}`); throw new Error(`YouTube ${res.status}`); }
    return (await res.json()).items ?? [];
  };

  return async function lookupSpotify(id) {
    if (known.has(id)) return known.get(id);
    if (!apiKey) return { error: "Spotify links aren't switched on yet. Paste a YouTube link instead." };

    let track = null;
    try {
      const res = await fetchRetry(fetchFn, `https://open.spotify.com/track/${id}`);
      if (res.ok) track = readTrack(await res.text());
    } catch { /* reported below */ }
    if (!track) return { error: "Couldn't read that song from Spotify. Check the link, or paste a YouTube link instead." };

    let match;
    try {
      const hits = await api('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '10', q: `${track.artist} ${track.title}` });
      const ids = hits.map(h => h.id?.videoId).filter(Boolean);
      const details = ids.length ? await api('videos', { part: 'snippet,contentDetails,status', id: ids.join(',') }) : [];
      details.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id)); // best search hit first
      match = pickVideo(track, details.map(d => ({
        id: d.id, title: d.snippet.title, channel: d.snippet.channelTitle,
        length: seconds(d.contentDetails.duration), embeddable: d.status.embeddable !== false,
      })));
    } catch {
      return { error: "YouTube search isn't answering, or today's searches are used up. Paste a YouTube link instead." };
    }
    if (!match) return { error: `Couldn't find "${track.title}" on YouTube.` };

    const found = { videoId: match.id, title: `${track.artist} - ${track.title}` };
    if (known.size >= 1000) known.delete(known.keys().next().value);
    known.set(id, found);
    return found;
  };
}
