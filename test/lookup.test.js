import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupVideo, parseSpotifyId, readTrack, pickVideo, seconds, createSpotifyLookup, createYouTube, parsePlaylistId, artistOf, songOf, isHeard, looksLikeLink } from '../lookup.js';

function fakeFetch(...steps) {
  let calls = 0;
  const f = async () => {
    const s = steps[Math.min(calls++, steps.length - 1)];
    if (s instanceof Error) throw s;
    return s;
  };
  f.calls = () => calls;
  return f;
}
const drop = new TypeError('fetch failed');

test('a dropped connection is retried', async () => {
  const f = fakeFetch(drop, drop, Response.json({ title: 'Song' }));
  assert.deepEqual(await lookupVideo('abc', f), { title: 'Song' });
});

test('after three failures the id stands in for the title', async () => {
  const f = fakeFetch(drop);
  assert.deepEqual(await lookupVideo('abc', f), { title: 'YouTube video abc' });
  assert.equal(f.calls(), 3);
});

test('missing and blocked videos are refused', async () => {
  assert.match((await lookupVideo('abc', fakeFetch(new Response('', { status: 400 })))).error, /find/);
  assert.match((await lookupVideo('abc', fakeFetch(new Response('', { status: 401 })))).error, /outside YouTube/);
});

const SID = '4PTG3Z6ehGkBFwjybzWkR8';
const PAGE = `<meta property="og:title" content="Don&#x27;t Stop &amp; Go"/>
<meta name="music:duration" content="214"/><meta name="music:musician_description" content="Rick Astley"/>`;

test('Spotify song links are recognised, other Spotify links are not', () => {
  for (const u of [`https://open.spotify.com/track/${SID}?si=abc`, `https://open.spotify.com/intl-tr/track/${SID}`,
    `open.spotify.com/track/${SID}`, `spotify:track:${SID}`]) assert.equal(parseSpotifyId(u), SID, u);
  for (const u of [`https://open.spotify.com/album/${SID}`, `https://evil.com/track/${SID}`, 'hi', null])
    assert.equal(parseSpotifyId(u), null, String(u));
});

test('song details come out of the Spotify page', () => {
  assert.deepEqual(readTrack(PAGE), { title: "Don't Stop & Go", artist: 'Rick Astley', length: 214 });
  assert.equal(readTrack('<html></html>'), null);
});

test('YouTube durations are understood', () => {
  assert.deepEqual(['PT3M34S', 'PT1H2M3S', 'PT45S', 'P0D', undefined].map(seconds), [214, 3723, 45, 0, 0]);
});

const video = (id, title, length, more = {}) => ({ id, title, channel: 'x', length, embeddable: true, ...more });
test('the studio version beats live, cover and wrong-length videos', () => {
  const track = { title: 'Song', artist: 'Band', length: 200 };
  assert.equal(pickVideo(track, [video('live', 'Band - Song (Live)', 203), video('long', 'Band - Song 10 hours', 36000),
    video('right', 'Band - Song', 202), video('cover', 'Song cover by Someone', 200)]).id, 'right');
  assert.equal(pickVideo({ ...track, title: 'Song - Live' }, [video('studio', 'Band - Song', 150), video('live', 'Band - Song (Live)', 200)]).id, 'live');
  assert.equal(pickVideo(track, [video('blocked', 'Band - Song', 200, { embeddable: false })]), null);
});

// Stands in for Spotify and YouTube.
function fakeWeb({ searchStatus = 200, items = 2 } = {}) {
  const asked = [];
  const f = async (url, init) => {
    asked.push(url);
    if (url.startsWith('https://open.spotify.com/track/')) return new Response(PAGE);
    assert.equal(init.headers['x-goog-api-key'], 'KEY');
    assert.ok(!url.includes('KEY'));
    if (url.includes('/search?')) return Response.json({ items: ['aaaaaaaaaaa', 'bbbbbbbbbbb'].slice(0, items).map(videoId => ({ id: { videoId } })) }, { status: searchStatus });
    return Response.json({ items: [
      { id: 'aaaaaaaaaaa', snippet: { title: 'Rick Astley live', channelTitle: 'x' }, contentDetails: { duration: 'PT5M' }, status: { embeddable: true } },
      { id: 'bbbbbbbbbbb', snippet: { title: "Don't Stop & Go", channelTitle: 'Rick Astley' }, contentDetails: { duration: 'PT3M33S' }, status: { embeddable: true } },
    ] });
  };
  f.asked = asked;
  return f;
}

test('a Spotify song becomes its YouTube video, and is remembered', async () => {
  const web = fakeWeb(), find = createSpotifyLookup('KEY', web);
  const want = { videoId: 'bbbbbbbbbbb', title: "Rick Astley - Don't Stop & Go" };
  assert.deepEqual(await find(SID), want);
  const before = web.asked.length;
  assert.deepEqual(await find(SID), want);
  assert.equal(web.asked.length, before);
});

test('Spotify problems give a clear message', async () => {
  assert.match((await createSpotifyLookup('', fakeWeb())(SID)).error, /switched on/);
  assert.match((await createSpotifyLookup('KEY', fakeWeb({ searchStatus: 403 }))(SID)).error, /YouTube link/);
  assert.match((await createSpotifyLookup('KEY', fakeWeb({ items: 0 }))(SID)).error, /find/);
  assert.match((await createSpotifyLookup('KEY', async () => { throw drop; })(SID)).error, /Spotify/);
});

test('playlist links are told apart from song links', () => {
  const L = 'PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf';
  assert.equal(parsePlaylistId(`https://www.youtube.com/playlist?list=${L}`), L);
  assert.equal(parsePlaylistId(`https://music.youtube.com/playlist?list=${L}&si=x`), L);
  for (const u of [`https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=${L}`, `https://evil.com/playlist?list=${L}`, 'x', null])
    assert.equal(parsePlaylistId(u), null, String(u));
});

test('a playlist becomes songs, across pages, without the unplayable ones', async () => {
  const item = (videoId, title) => ({ snippet: { title, resourceId: { videoId } } });
  const web = async url => {
    const u = new URL(url), p = u.pathname.split('/').pop();
    if (p === 'playlists') return Response.json({ items: [{ snippet: { title: 'Doom' } }] });
    if (p === 'playlistItems') return Response.json(u.searchParams.get('pageToken')
      ? { items: [item('ccccccccccc', 'C')] }
      : { items: [item('aaaaaaaaaaa', 'A'), item('bbbbbbbbbbb', 'B'), item('ddddddddddd', 'Private video')], nextPageToken: 'n' });
    return Response.json({ items: u.searchParams.get('id').split(',').filter(id => id[0] !== 'd').map(id => ({ id, status: { embeddable: id[0] !== 'b' } })) });
  };
  assert.deepEqual(await createYouTube('KEY', web).lookupPlaylist('PLx'), { title: 'Doom', songs: [{ videoId: 'aaaaaaaaaaa', title: 'A' }, { videoId: 'ccccccccccc', title: 'C' }] });
});

test('playlist problems give a clear message', async () => {
  const status = s => async () => Response.json({}, { status: s });
  assert.match((await createYouTube('', status(200)).lookupPlaylist('PLx')).error, /switched on/);
  assert.match((await createYouTube('KEY', status(404)).lookupPlaylist('PLx')).error, /private/);
  assert.match((await createYouTube('KEY', status(403)).lookupPlaylist('PLx')).error, /answering/);
  assert.match((await createYouTube('KEY', status(200)).lookupPlaylist('RDdQw4w9WgXcQ')).error, /mix/);
});

test('more songs by an artist: real songs only, no repeats, one search', async () => {
  let searches = 0;
  const v = (id, title, duration) => ({ id, snippet: { title, channelTitle: 'Band' }, contentDetails: { duration }, status: { embeddable: true } });
  const all = [v('a', 'Band - One (Official Video)', 'PT4M'), v('b', 'Band - One [Lyrics]', 'PT4M'), v('c', 'Band - Two (Live)', 'PT4M'), v('d', 'Band full album', 'PT50M'), v('e', 'Band - Three', 'PT3M')];
  const web = async url => url.includes('/search?') ? (searches++, Response.json({ items: all.map(x => ({ id: { videoId: x.id } })) })) : Response.json({ items: all });
  const { findMore } = createYouTube('KEY', web);
  assert.deepEqual((await findMore('Band')).map(s => s.videoId), ['a', 'e']);
  await findMore('band');
  assert.equal(searches, 1);
  assert.deepEqual(await createYouTube('', web).findMore('Band'), []);
});

test('the artist is read from the title', () => {
  assert.equal(artistOf('Rick Astley - Never Gonna Give You Up (Official Video)'), 'Rick Astley');
  assert.equal(artistOf('Nothing Else Matters [Official]'), 'Nothing Else Matters');
});

test('bad or private playlists are not blamed on the search limit', async () => {
  const web = (status, reason) => async () => Response.json({ error: { errors: [{ reason }] } }, { status });
  const ask = async (...a) => (await createYouTube('KEY', web(...a)).lookupPlaylist('PLx')).error;
  assert.match(await ask(400, 'invalidValue'), /private/);
  assert.match(await ask(403, 'playlistItemsNotAccessible'), /private/);
  assert.match(await ask(403, 'quotaExceeded'), /answering/);
});

test('a song is recognised whichever way round its title is', () => {
  const names = ['The Killers - Somebody Told Me (Official Music Video)', 'Somebody Told Me - The Killers', 'Somebody Told Me', 'The Killers - Somebody Told Me - Remastered'];
  assert.deepEqual([...new Set(names.map(n => songOf(n, 'The Killers')))], [' somebody told me ']);
});

test('a video counts as heard when its title contains a song that played', () => {
  const names = ['The Killers - Mr. Brightside', 'The Killers - Human (Official Music Video)'].map(t => songOf(t, 'The Killers'));
  for (const t of ['Mr. Brightside HQ (The Killers)', 'The Killers - Mr Brightside (Lyrics)', 'The Killers Human Official Audio']) assert.equal(isHeard(t, names), true, t);
  for (const t of ['The Killers - When You Were Young', 'The Killers - Humanity']) assert.equal(isHeard(t, names), false, t);
  assert.equal(isHeard('The Killers - Human', ['  ', '']), false);
});

test('links are told apart from typed song names', () => {
  for (const t of ['https://example.com/x', 'youtu.be/dQw4w9WgXcQ', 'www.youtube.com/watch?v=x', 'spotify:track:abc']) assert.equal(looksLikeLink(t), true, t);
  for (const t of ['Mr. Brightside', 'AC/DC Thunderstruck', 'AC/DC', 'P.O.D. - Alive', 'bohemian', 'Duman - Senden Daha Güzel', 'https is a song']) assert.equal(looksLikeLink(t), false, t);
});

test('search lists playable videos and never repeats a search', async () => {
  let searches = 0;
  const v = (id, embeddable) => ({ id, snippet: { title: 'T' + id, channelTitle: 'C' }, contentDetails: { duration: 'PT3M5S' }, status: { embeddable } });
  const all = [v('a', true), v('b', false)];
  const web = async url => url.includes('/search?') ? (searches++, Response.json({ items: all.map(x => ({ id: { videoId: x.id } })) })) : Response.json({ items: all });
  const { searchSongs } = createYouTube('KEY', web);
  assert.deepEqual(await searchSongs('Güzel  Song'), { songs: [{ videoId: 'a', title: 'Ta', channel: 'C', length: 185 }] });
  await searchSongs('güzel song');
  assert.equal(searches, 1);
});

test('search problems give a clear message', async () => {
  const web = (body, status) => async () => Response.json(body, { status });
  assert.match((await createYouTube('', web({}, 200)).searchSongs('x')).error, /switched on/);
  assert.match((await createYouTube('KEY', web({}, 403)).searchSongs('x')).error, /answering/);
  assert.match((await createYouTube('KEY', web({ items: [] }, 200)).searchSongs('x')).error, /Nothing/);
});

test('search puts karaoke, covers and live versions last, unless asked for', async () => {
  const all = ['Band - Song (Karaoke) / COVER', 'Band - Song', 'Band - Song (Live)', 'Band - Song (Lyrics)'].map((title, i) => ({ id: 'v' + i, snippet: { title, channelTitle: 'C' }, contentDetails: { duration: 'PT3M' }, status: { embeddable: true } }));
  const web = async url => Response.json({ items: url.includes('/search?') ? all.map(x => ({ id: { videoId: x.id } })) : all });
  const order = async q => (await createYouTube('KEY', web).searchSongs(q)).songs.map(s => s.videoId).join();
  assert.equal(await order('band song'), 'v1,v3,v0,v2');
  assert.equal(await order('band song live'), 'v1,v2,v3,v0');
});
