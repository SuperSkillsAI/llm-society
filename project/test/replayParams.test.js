// Tests for src/replay/params.js: the watch-link and clip-link rules shared by the player and the links.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseReplayParams, buildReplayUrl, isReplayMode } from '../src/replay/params.js';

test('parseReplayParams reads every key from a search string', () => {
  assert.deepEqual(parseReplayParams('?replay=1760000000000&agent=Tom&speed=2&clip=c1'), {
    t: 1760000000000,
    agent: 'Tom',
    speed: 2,
    clip: 'c1',
  });
  // A bare query without the leading "?" and a URLSearchParams object are accepted too.
  assert.equal(parseReplayParams('replay=50').t, 50);
  assert.equal(parseReplayParams(new URLSearchParams('agent=Hannah')).agent, 'Hannah');
});

test('a speed outside 0.25 to 60, or not a number, is rejected', () => {
  assert.equal(parseReplayParams('?speed=100').speed, null);
  assert.equal(parseReplayParams('?speed=abc').speed, null);
  assert.equal(parseReplayParams('?speed=0.1').speed, null);
  assert.equal(parseReplayParams('?speed=0.25').speed, 0.25);
  assert.equal(parseReplayParams('?speed=60').speed, 60);
});

test('missing and empty values come back as null', () => {
  assert.deepEqual(parseReplayParams(''), { t: null, agent: null, speed: null, clip: null });
  assert.deepEqual(parseReplayParams('?replay=&agent=&speed=&clip='), { t: null, agent: null, speed: null, clip: null });
  // A time that is not finite is not a time.
  assert.equal(parseReplayParams('?replay=abc').t, null);
  assert.equal(parseReplayParams('?replay=Infinity').t, null);
});

test('t keeps fractional milliseconds', () => {
  assert.equal(parseReplayParams('?replay=1234.5').t, 1234.5);
});

test('buildReplayUrl round-trips through parseReplayParams, including spaces and ampersands', () => {
  const link = { t: 1760000000123, agent: 'Ann & Bo', speed: 0.5, clip: 'clip-7' };
  const url = buildReplayUrl(link, '');
  const parsed = parseReplayParams(url.slice(url.indexOf('?')));
  assert.deepEqual(parsed, link);

  // With a base origin the path is kept and the query still parses.
  const withBase = buildReplayUrl({ t: 5, agent: 'A B' }, 'https://world.example');
  assert.equal(withBase, 'https://world.example/?replay=5&agent=A%20B');
  assert.equal(parseReplayParams(withBase.slice(withBase.indexOf('?'))).agent, 'A B');
});

test('a clip-only link has no replay time and is still replay mode', () => {
  assert.equal(buildReplayUrl({ clip: 'c1' }), '/?clip=c1');
  assert.equal(buildReplayUrl({ clip: 'c1' }, '/base'), '/base/?clip=c1');
  assert.equal(isReplayMode('?clip=c1'), true);
  assert.equal(isReplayMode('?replay=5'), true);
  assert.equal(isReplayMode('?speed=2'), false);
  assert.equal(isReplayMode(''), false);
});
