import test from 'node:test';
import assert from 'node:assert/strict';
import {playlistIdentity, verifySpoolReuse} from '../extension/hls-plan.mjs';
import {transferFileToSpool} from '../extension/file-spool.mjs';
import {Spool, hashIdentity} from '../extension/spool.mjs';
import {createPageFetch} from '../extension/hls-page-fetch.mjs';

const list = id => ({url: `https://cdn.example.com/list?id=${id}`, segments: [{url: `https://cdn.example.com/seg?id=${id}`, sequence: '0', duration: 4,
  encryption: {url: 'https://cdn.example.com/key', iv: '0'.repeat(32)}}]});
test('HLS identities separate query-selected media, key addresses, IVs and init ranges', async () => {
  const a = list('A'), b = list('B');
  assert.notDeepEqual(playlistIdentity(a), playlistIdentity(b));
  for (const change of [x => x.segments[0].encryption.url += '?id=2', x => x.segments[0].encryption.iv = '1'.repeat(32),
    x => x.segments[0].init = {url: 'https://cdn.example.com/init', range: {start: 0, end: 9}}]) {
    const other = structuredClone(a); change(other);
    assert.notDeepEqual(playlistIdentity(a), playlistIdentity(other));
  }
  assert.match(await hashIdentity(playlistIdentity(a)), /^[a-f0-9]{32}$/);
});
const ts = () => { const bytes = new Uint8Array(188 * 3); for (let i = 0; i < bytes.length; i += 188) bytes[i] = 0x47; return bytes; };
test('HLS verifies both audio and video; mismatch discards old pieces', async () => {
  let resets = 0;
  const bytes = ts(), different = ts(); different[5] = 1;
  const pieces = ['vs0', 'as0'].map(spoolName => ({spoolName, url: `https://cdn.example.com/${spoolName}`}));
  const spool = {has: () => true, read: async () => bytes, reset: async () => resets++};
  const result = await verifySpoolReuse(pieces, {spool, fetchImpl: async url => new Response(url.endsWith('as0') ? different : bytes)});
  assert.deepEqual(result, {checked: true, reset: true}); assert.equal(resets, 1);
});
test('HLS network failure never silently accepts cached data', async () => {
  let reset = false;
  await assert.rejects(verifySpoolReuse([{spoolName: 'vs0', url: 'https://cdn.example.com/seg'}], {
    spool: {has: () => true, reset: async () => { reset = true; }}, fetchImpl: async () => { throw new TypeError('offline'); }
  }));
  assert.equal(reset, false);
});
test('encrypted cache and init-only unidentifiable cache restart conservatively', async () => {
  let resets = 0;
  const result = await verifySpoolReuse([{spoolName: 'vs0', encryption: {url: 'https://cdn.example.com/key'}}], {
    spool: {has: () => true, reset: async () => resets++}, fetchImpl: async () => { throw Error('must not fetch'); }
  });
  assert.deepEqual(result, {checked: false, reset: true}); assert.equal(resets, 1);
});
function memorySpool(validator = '"old"') {
  const pieces = new Map([['c000000', Uint8Array.of(1, 2, 3, 4)]]);
  return {meta: {total: 8, validator}, resets: 0, pieces, has: name => pieces.has(name), size: name => pieces.get(name).length,
    flush: async () => {}, async reset(meta) { this.resets++; pieces.clear(); this.meta = meta; },
    async writer(name) { let bytes = new Uint8Array(); return {get size() { return bytes.length; },
      async write(part) { bytes = Uint8Array.from([...bytes, ...part]); }, async commit() { pieces.set(name, bytes); }, async abort() {}}; }
  };
}
test('matching strong ETag resumes with If-Range and preserves exact bytes', async () => {
  const spool = memorySpool();
  const result = await transferFileToSpool('https://cdn.example.com/file', {spool, fetchImpl: async (_, options) => {
    assert.equal(options.headers['If-Range'], '"old"'); assert.equal(options.headers.Range, 'bytes=4-7');
    return new Response(Uint8Array.of(5, 6, 7, 8), {status: 206, headers: {'content-range': 'bytes 4-7/8', etag: '"old"'}});
  }});
  assert.equal(result.bytes, 8); assert.equal(spool.resets, 0);
  assert.deepEqual([...spool.pieces.values()].flatMap(v => [...v]), [1, 2, 3, 4, 5, 6, 7, 8]);
});
test('missing or changed resumed validator restarts rather than mixing data', async () => {
  for (const etag of ['', '"new"', 'W/"old"']) {
    const spool = memorySpool(); let calls = 0;
    const fresh = Uint8Array.of(0, 0, 0, 8, 102, 116, 121, 112);
    await transferFileToSpool('https://cdn.example.com/file', {spool, fetchImpl: async (_, options) => {
      if (++calls === 1) return new Response(Uint8Array.of(9, 9, 9, 9), {status: 206, headers: {'content-range': 'bytes 4-7/8', ...(etag ? {etag} : {})}});
      assert.equal(options.headers.Range, undefined);
      return new Response(fresh, {headers: {'content-length': '8', etag: '"new"'}});
    }});
    assert.equal(spool.resets, 1); assert.deepEqual([...spool.pieces.get('c000000')], [...fresh]);
  }
});
test('partial files without a strong validator are discarded before requesting', async () => {
  for (const validator of ['', 'W/"old"', 'Wed, 21 Oct 2015 07:28:00 GMT']) {
    const spool = memorySpool(validator);
    await transferFileToSpool('https://cdn.example.com/file', {spool, fetchImpl: async (_, options) => {
      assert.equal(options.headers.Range, undefined);
      return new Response(Uint8Array.of(0, 0, 0, 8, 102, 116, 121, 112), {headers: {'content-length': '8'}});
    }});
    assert.equal(spool.resets, 1);
  }
});
test('manifest write failure rejects and remains retryable', async () => {
  let broken = true, saved;
  const directory = {async getFileHandle() {
    if (broken) throw Error('disk failure');
    return {async createWritable() { return {async write(bytes) { saved = bytes; }, async close() {}, async abort() {}}; }};
  }};
  const spool = new Spool('test', directory, {pieces: {vs0: 12}, meta: {}}, () => {}); spool.dirty = true;
  await assert.rejects(spool.flush(), {code: 'SPOOL_WRITE_FAILED'}); assert.equal(spool.dirty, true);
  broken = false; await spool.flush(); assert.equal(spool.dirty, false);
  assert.equal(JSON.parse(new TextDecoder().decode(saved)).pieces.vs0, 12);
});
test('page fetch transports If-Range to the worker', async () => {
  const previous = globalThis.chrome; let begin;
  globalThis.chrome = {runtime: {async sendMessage(message) {
    if (message.action === 'begin') { begin = message; return {ok: true, result: {code: 'PAGE_STARTED', status: 200, headers: [], url: message.url}}; }
    return {ok: true, result: {code: 'PAGE_DONE'}};
  }}};
  try {
    const response = await createPageFetch('job')('https://cdn.example.com/file', {headers: {Range: 'bytes=4-7', 'If-Range': '"old"'}});
    await response.arrayBuffer(); assert.equal(begin.ifRange, '"old"');
  } finally { globalThis.chrome = previous; }
});
