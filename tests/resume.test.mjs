// 1.22: pure parts of resume, range, separate audio, subtitles and settings.
import test from 'node:test';
import assert from 'node:assert/strict';
import {parsePlaylist} from '../extension/hls-core.mjs';
import {planPieces, playlistIdentity, slicePlaylist, sliceLike, parseClock, formatClock, isPackedAudio, validatePiece} from '../extension/hls-plan.mjs';
import {pathKey} from '../extension/spool.mjs';
import {mergeVttSegments, cuesToSrt, parseTime} from '../extension/subtitles.mjs';
import {versionLess, downloadTarget} from '../extension/settings.mjs';

const media = (count, {duration = 4, query = 'token=a', disc = -1} = {}) => parsePlaylist(['#EXTM3U', '#EXT-X-TARGETDURATION:4',
  ...Array.from({length: count}, (_, i) => [...(i === disc ? ['#EXT-X-DISCONTINUITY'] : []), `#EXTINF:${duration},`, `seg${i}.ts?${query}`]).flat(), '#EXT-X-ENDLIST'].join('\n'), 'https://cdn.example/v/index.m3u8');

test('spool names are stable by media sequence and the identity ignores query tokens', () => {
  const first = media(3), renewed = media(3, {query: 'token=b'});
  assert.deepEqual(planPieces(first, 'v').pieces.map(piece => piece.spoolName), ['vs0', 'vs1', 'vs2']);
  assert.deepEqual(playlistIdentity(first), playlistIdentity(renewed));
  assert.notDeepEqual(playlistIdentity(first), playlistIdentity(media(4)));
  assert.equal(pathKey('https://cdn.example/a/b.ts?sig=secret#x'), 'https://cdn.example/a/b.ts');
  assert.equal(JSON.stringify(playlistIdentity(first)).includes('token'), false);
});

test('range slicing keeps overlapping segments, keeps sequence numbers and reports the real span', () => {
  const full = media(6);
  const part = slicePlaylist(full, 5, 13);
  assert.deepEqual(part.segments.map(segment => segment.sequence), ['1', '2', '3']);
  assert.equal(part.rangeStart, 4);
  assert.equal(part.rangeEnd, 16);
  assert.equal(part.duration, 12);
  assert.equal(slicePlaylist(full, null, null), full);
  assert.throws(() => slicePlaylist(full, 30, 40), {code: 'HLS_RANGE_EMPTY'});
  assert.throws(() => slicePlaylist(full, 10, 5), {code: 'HLS_RANGE_EMPTY'});
  const withBreak = slicePlaylist(media(6, {disc: 3}), 5, 24);
  assert.equal(withBreak.archive, true);
  assert.equal(withBreak.segments[0].discontinuitiesBefore, 0);
});

test('an audio rendition is cut to the same time span, ignoring hairline overlaps', () => {
  const video = slicePlaylist(media(6), 5, 13);
  const audio = parsePlaylist(['#EXTM3U', '#EXT-X-TARGETDURATION:5', '#EXTINF:4.017,', 'a0.ts', '#EXTINF:3.99,', 'a1.ts', '#EXTINF:3.99,', 'a2.ts', '#EXTINF:3.99,', 'a3.ts', '#EXTINF:3.99,', 'a4.ts', '#EXT-X-ENDLIST'].join('\n'), 'https://cdn.example/a/index.m3u8');
  assert.deepEqual(sliceLike(audio, video).segments.map(segment => segment.url.split('/').pop()), ['a1.ts', 'a2.ts', 'a3.ts']);
  assert.equal(sliceLike(audio, media(2)), audio);
});

test('clock input accepts m:ss and h:mm:ss and rejects anything else', () => {
  assert.equal(parseClock('1:05'), 65);
  assert.equal(parseClock('1:02:03'), 3723);
  assert.equal(parseClock(''), null);
  assert.ok(Number.isNaN(parseClock('9:99x')));
  assert.equal(formatClock(3723), '1:02:03');
});

test('packed ADTS audio is accepted only for audio-only pieces', () => {
  const adts = new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0]);
  assert.equal(isPackedAudio(adts), true);
  assert.equal(validatePiece(adts, {audioOnly: true, mp4: false}), 'adts');
  assert.throws(() => validatePiece(adts, {audioOnly: false, mp4: false}), {code: 'HLS_TS_FORMAT'});
});

test('WebVTT segments merge into SubRip using the timestamp map, without duplicates', () => {
  const a = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:02.000\n<v A>안녕</v>\n';
  const b = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:1260000,LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:01.000\n다음\n';
  const srt = cuesToSrt(mergeVttSegments([a, a, b]));
  assert.equal(srt, '1\n00:00:01,000 --> 00:00:02,000\n안녕\n\n2\n00:00:04,500 --> 00:00:05,000\n다음\n');
  assert.equal(parseTime('01:02.500'), 62.5);
  assert.equal(cuesToSrt(mergeVttSegments([a], {offset: -1.5})).split('\n')[1], '00:00:00,000 --> 00:00:00,500');
});

test('the update notice targets versions before 1.21 and no-ask saves use the 영상 담기 folder', () => {
  assert.equal(versionLess('1.20.8', '1.21.0'), true);
  assert.equal(versionLess('1.21.0', '1.21.0'), false);
  assert.equal(versionLess('1.9.0', '1.21.0'), true);
  assert.deepEqual(downloadTarget('a.mp4', true), {filename: 'a.mp4', saveAs: true});
  assert.deepEqual(downloadTarget('a.mp4', false), {filename: '영상 담기/a.mp4', saveAs: false});
});
