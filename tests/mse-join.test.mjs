import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {joinTrackParts} from '../extension/mse-join.mjs';

const load = name => readFile(new URL('./fixtures/mp4/fmp4/'+name,import.meta.url));
const [init,a,b,c] = await Promise.all(['init.mp4','part-000.m4s','part-001.m4s','part-002.m4s'].map(load));
const part = (...fragments) => new Blob([init,...fragments]);
test('overlapping fMP4 fragments preserve each media payload exactly once',async () => {
  const joined=await joinTrackParts([part(a,b),part(b,c)]);
  // Some HLS fragments have a styp/sidx before the moof. Compare just the
  // encoded payloads; these optional indexes are not copied at every splice.
  const output=Buffer.from(await joined.arrayBuffer());
  for (const fragment of [a,b,c]) {
    const payload=fragment.subarray(fragment.indexOf('mdat')+4);
    assert.ok(output.indexOf(payload)>=0);
    assert.equal(output.lastIndexOf(payload),output.indexOf(payload));
  }
});
test('same timestamp and size cannot match different payload bytes',async () => {
  const damaged=Buffer.from(b);
  damaged[damaged.length-1]^=1;
  await assert.rejects(joinTrackParts([part(a,b),part(damaged,c)]),{retryGroup:1});
});
