// Pre-save key-cache snapshot (1.21+ module layout). Replaces the 1.20.7
// structural tests, which asserted the former single-file hls.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import {snapshotTargets} from '../extension/key-snapshot.mjs';
import {readFile} from 'node:fs/promises';

const keyURL = 'https://keys.example/v/session?v=1&p=2&t=old&e=old';
const media = n => `https://media.example/segment-${n}.ts`;
const ivFor = n => BigInt(n).toString(16).padStart(32, '0');
const encrypted = (id, url = keyURL, iv = ivFor(id)) => ({id, url, iv});

test('one target per KEY declaration, exact contexts kept, cumulative playlist time', () => {
  const playlist = {type: 'media', encrypted: true, duration: 29, segments: [
    {url: media(1), sequence: '4', duration: 12, encryption: encrypted(2)},
    {url: media(2), sequence: '5', duration: 5, encryption: encrypted(2)},
    {url: media(3), sequence: '6', duration: 12, encryption: encrypted(3)}
  ]};
  const targets = snapshotTargets(playlist);
  assert.deepEqual(targets.map(target => target.keyId), [2, 3]);
  assert.equal(targets[0].contexts.length, 2);
  assert.equal(targets[1].keyURL, targets[0].keyURL, 'a repeated URL under a new declaration stays separate');
  assert.equal(targets[1].time, 17);
});

test('repeated references are deduplicated but distinct byte ranges and init sections stay', () => {
  const init = {url: 'https://media.example/init.mp4', range: {start: 0, end: 15}, encryption: encrypted(8)};
  const playlist = {type: 'media', encrypted: true, segments: [
    {url: media(1), sequence: '1', duration: 5, encryption: encrypted(8), init},
    {url: media(2), sequence: '2', duration: 5, encryption: encrypted(8), init}
  ]};
  const [target] = snapshotTargets(playlist);
  assert.equal(target.contexts.length, 3);
  assert.equal(target.contexts[0].sequence, 'initSegment');
  assert.equal(target.contexts[0].range.end, 15);
});

test('unencrypted playlists and malformed declarations produce no targets; no key bytes anywhere', () => {
  assert.deepEqual(snapshotTargets({type: 'media', encrypted: false, segments: [{url: media(1), sequence: '1', duration: 1}]}), []);
  assert.deepEqual(snapshotTargets({type: 'media', encrypted: true, segments: [{url: media(1), sequence: '1', duration: 1, encryption: {id: 1, url: keyURL, iv: 'nothex'}}]}), []);
  const [target] = snapshotTargets({type: 'media', encrypted: true, segments: [{url: media(1), sequence: '1', duration: 1, encryption: encrypted(1)}]});
  assert.equal(JSON.stringify(target).includes('bytes'), false);
});

test('the presence check runs in the MAIN world bound to the selected document and never returns bytes', async () => {
  const source = await readFile(new URL('../extension/player-key.mjs', import.meta.url), 'utf8');
  assert.match(source, /world:'MAIN',func:inspectPlayerKeyPresence/);
  assert.match(source, /if\(!source\.documentId\)return \{ok:false,code:'SOURCE_FRAME_GONE'\}/);
  const presence = source.slice(source.indexOf('export function inspectPlayerKeyPresence'), source.indexOf('export async function checkPlayerKeysForJob'));
  assert.doesNotMatch(presence, /bytes:/);
});
