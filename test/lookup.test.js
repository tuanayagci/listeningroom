import test from 'node:test';
import assert from 'node:assert/strict';
import { lookupVideo } from '../server.js';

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
