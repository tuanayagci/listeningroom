import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupVideo, parseSpotifyId, readTrack, pickVideo, seconds, createSpotifyLookup } from '../lookup.js';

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
