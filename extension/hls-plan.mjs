// Piece plans, identities, range slicing and the parallel network phase that
// fills a spool. Assembly (MP4 remux, TS concatenation, ZIP) reads the spool
// afterwards and never touches the network.
import {archivePlan} from './hls-archive.mjs';
import {request, validateHlsSegment} from './hls-core.mjs';
import {createHlsDecryptor, MAX_ENCRYPTED_SEGMENT_BYTES} from './hls-crypto.mjs';
import {hlsError, normalizeHlsError} from './hls-errors.mjs';
import {retrySegment} from './hls-retry.mjs';

export const DEFAULT_CONCURRENCY = 4;
export const MAX_SPOOL_SEGMENT_BYTES = 64 * 1024 * 1024;

// Packed audio renditions (ADTS/AAC with an optional ID3 header) are not TS.
export function isPackedAudio(bytes) {
  if (!bytes?.length) return false;
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return true; // 'ID3'
  return bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0;
}

export function validatePiece(bytes, piece) {
  if (piece.audioOnly && !piece.mp4 && isPackedAudio(bytes)) {
    if (!bytes.length) throw hlsError('HLS_SEGMENT_EMPTY', '비어 있는 영상 구간입니다.');
    return 'adts';
  }
  validateHlsSegment(bytes, {mp4: piece.mp4, isInit: piece.isInit, byteLength: bytes.length});
  return piece.mp4 ? 'mp4' : 'ts';
}

// Every network piece of a playlist in playback order, with a stable spool name.
// Segments are named by media sequence; an initialization section is named by
// the segment it precedes, because the same URL can carry new bytes after a
// discontinuity.
export function planPieces(playlist, prefix = 'v', {audioOnly = false} = {}) {
  if (playlist?.type !== 'media' || !playlist.segments?.length) throw hlsError('HLS_NOT_READY', '먼저 화질을 선택해 주세요.');
  const plan = archivePlan({...playlist, archive: true});
  const pieces = plan.pieces.map(piece => ({...piece, audioOnly}));
  let segmentNumber = 0;
  for (let index = 0; index < pieces.length; index++) {
    const piece = pieces[index];
    if (piece.isInit) {
      const next = pieces.slice(index + 1).find(item => !item.isInit);
      piece.spoolName = `${prefix}i${next?.sequence ?? index}`;
      piece.segmentNumber = segmentNumber + 1;
    } else {
      segmentNumber++;
      piece.spoolName = `${prefix}s${piece.sequence}`;
      piece.segmentNumber = segmentNumber;
    }
  }
  return {pieces, playlist: plan.playlist};
}

// Full addresses distinguish media selected by query parameters. This identity
// is hashed by the spool; addresses and credentials are never stored in it.
export function playlistIdentity(playlist, audio = null) {
  const address = value => { try { const url = new URL(value); url.hash = ''; return url.href; } catch { return String(value || ''); } };
  const key = encryption => encryption ? [encryption.method, address(encryption.url), Array.from(encryption.iv || [])] : null;
  const init = item => item ? [address(item.url), item.range, key(item.encryption)] : null;
  const describe = list => list ? {
    root: address(list.url),
    init: init(list.init),
    segments: list.segments.map(segment => [address(segment.url), segment.sequence, Math.round(segment.duration * 1000), segment.range, key(segment.encryption), init(segment.init)])
  } : null;
  return {kind: 'hls', video: describe(playlist), audio: describe(audio)};
}

export function parseClock(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const parts = text.split(':');
  if (parts.length > 3 || parts.some(part => !/^\d+(?:\.\d+)?$/.test(part))) return NaN;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}

export function formatClock(seconds) {
  const value = Math.max(0, Math.floor(seconds));
  const h = Math.floor(value / 3600), m = Math.floor(value % 3600 / 60), s = value % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : `${m}`) + `:${String(s).padStart(2, '0')}`;
}

// Keep every segment that overlaps [start, end). Cuts are segment-aligned, so
// the result can start slightly earlier and end slightly later than asked.
export function slicePlaylist(playlist, start = null, end = null, {minOverlap = 0} = {}) {
  if (playlist?.type !== 'media') return playlist;
  const from = Number.isFinite(start) && start > 0 ? start : 0;
  const to = Number.isFinite(end) && end > 0 ? end : Infinity;
  if (from === 0 && to === Infinity) return playlist;
  if (!(to > from)) throw hlsError('HLS_RANGE_EMPTY', '저장 범위의 끝이 시작보다 뒤여야 합니다.');
  let clock = 0, first = -1, last = -1, before = 0;
  for (let index = 0; index < playlist.segments.length; index++) {
    const segment = playlist.segments[index];
    const segmentEnd = clock + segment.duration;
    if (first < 0) before += segment.discontinuitiesBefore || 0;
    if (Math.min(segmentEnd, to) - Math.max(clock, from) > minOverlap) {
      if (first < 0) first = index;
      last = index;
    }
    clock = segmentEnd;
  }
  if (first < 0) throw hlsError('HLS_RANGE_EMPTY', '저장 범위에 해당하는 구간이 없습니다. 영상 길이 안에서 다시 지정해 주세요.');
  const segments = playlist.segments.slice(first, last + 1).map((segment, index) => index === 0 ? {...segment, discontinuitiesBefore: 0} : segment);
  const discontinuityCount = segments.reduce((sum, segment) => sum + (segment.discontinuitiesBefore || 0), 0);
  const offset = playlist.segments.slice(0, first).reduce((sum, segment) => sum + segment.duration, 0);
  return {
    ...playlist,
    segments,
    init: segments[0].init || null,
    encrypted: segments.some(segment => segment.encryption || segment.init?.encryption),
    duration: segments.reduce((sum, segment) => sum + segment.duration, 0),
    discontinuityCount,
    discontinuitySequence: (playlist.discontinuitySequence || 0) + before - (playlist.segments[first].discontinuitiesBefore || 0),
    trailingDiscontinuities: 0,
    archive: discontinuityCount > 0,
    extension: discontinuityCount ? 'zip' : segments[0].init ? 'mp4' : 'ts',
    rangeStart: offset,
    rangeEnd: offset + segments.reduce((sum, segment) => sum + segment.duration, 0),
    sliced: true
  };
}

// The slice of an audio rendition that covers the same time span as a video slice.
export function sliceLike(audio, video) {
  if (!audio || !video?.sliced) return audio;
  return slicePlaylist(audio, video.rangeStart, video.rangeEnd, {minOverlap: 0.1});
}

function mutex() {
  let tail = Promise.resolve();
  return task => {
    const run = tail.then(task, task);
    tail = run.catch(() => {});
    return run;
  };
}

// Download every missing piece into the spool with bounded parallelism.
// Network reads run concurrently; decryption is serialized (the decryptor
// keeps per-KEY state and one-time staged player keys); each validated piece
// is committed to its own file. The first failure stops new requests; pieces
// already in flight still complete and are kept for the next attempt.
export async function fetchPiecesToSpool(pieces, {
  spool, fetchImpl = fetch, signal, keyCache, concurrency = DEFAULT_CONCURRENCY,
  maxSegmentBytes = MAX_SPOOL_SEGMENT_BYTES, retryWait, onProgress = () => {}
} = {}) {
  const own = new AbortController();
  const abort = () => own.abort(signal.reason);
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, {once: true});
  const decryptLock = mutex();
  const decrypt = createHlsDecryptor({
    signal: own.signal,
    takeKey: fetchImpl.takePlayerKey,
    keyCache,
    readKey: async (url, context) => (await request(url, null, 16, own.signal, fetchImpl, 'key', context)).bytes
  });
  const count = pieces.length;
  let completed = pieces.filter(piece => spool.has(piece.spoolName)).length;
  const reused = completed;
  let received = 0, firstError = null;
  const report = extra => onProgress({completed, count, reused, bytes: received, phase: 'fetch', ...extra});
  const queue = pieces.filter(piece => !spool.has(piece.spoolName));
  report();

  const work = async piece => {
    const stage = piece.isInit ? 'init-fetch' : 'segment-fetch';
    try {
      const cap = piece.encryption ? Math.min(maxSegmentBytes, MAX_ENCRYPTED_SEGMENT_BYTES) : maxSegmentBytes;
      const result = await retrySegment(() => request(piece.url, piece.range, cap, own.signal, fetchImpl,
        piece.encryption ? 'encrypted' : piece.isInit ? 'init' : 'segment', null, n => { received += n; report(); }), {
        signal: own.signal,
        wait: retryWait,
        onRetry: info => report({phase: 'retry', segmentIndex: piece.segmentNumber, ...info})
      });
      own.signal.throwIfAborted();
      const bytes = piece.encryption ? await decryptLock(() => decrypt(piece, result.bytes)) : result.bytes;
      own.signal.throwIfAborted();
      validatePiece(bytes, piece);
      await spool.write(piece.spoolName, bytes);
      completed++;
      report();
    } catch (error) {
      if (error?.code === 'HLS_SIZE_LIMIT') {
        throw hlsError('HLS_MP4_SEGMENT_LIMIT', '개별 영상 구간은 최대 64 MiB까지 처리합니다.', {stage, segmentIndex: piece.segmentNumber, segmentCount: count});
      }
      throw normalizeHlsError(error, {stage: error.stage || stage, segmentIndex: piece.segmentNumber, segmentCount: count});
    }
  };

  let next = 0;
  const lanes = Array.from({length: Math.max(1, Math.min(concurrency, queue.length))}, async () => {
    while (!firstError && next < queue.length) {
      const piece = queue[next++];
      try { await work(piece); }
      catch (error) {
        // Stop scheduling, but let pieces already in flight finish: they are
        // committed to the spool and save time on the next attempt.
        if (!firstError) firstError = error;
      }
    }
  });
  try {
    await Promise.all(lanes);
    await spool.flush();
    if (firstError) throw firstError;
    signal?.throwIfAborted();
    return {completed, count, reused, bytes: received};
  } catch (error) {
    await spool.flush().catch(() => {});
    if (signal?.aborted) throw signal.reason;
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

// Verify each cached rendition before reusing it. Encrypted cached data cannot
// be compared to ciphertext, so restart it conservatively. A network failure
// leaves the cache intact and stops this attempt, never silently trusting it.
export async function verifySpoolReuse(pieces, {spool, fetchImpl, signal}) {
  signal?.throwIfAborted();
  const cached = pieces.filter(piece => spool.has(piece.spoolName));
  if (!cached.length || cached.some(piece => piece.encryption)) {
    await spool.reset();
    return {checked: false, reset: true};
  }
  const probes = new Map();
  for (const piece of cached) {
    const group = piece.spoolName.replace(/[is]\d+$/, '');
    if (!probes.has(group) || (probes.get(group).isInit && !piece.isInit)) probes.set(group, piece);
  }
  for (const probe of probes.values()) {
    const fresh = (await request(probe.url, probe.range, MAX_SPOOL_SEGMENT_BYTES, signal, fetchImpl, probe.isInit ? 'init' : 'segment')).bytes;
    const stored = await spool.read(probe.spoolName).catch(() => null);
    const same = !!stored && stored.length === fresh.length && fresh.every((byte, index) => byte === stored[index]);
    if (!same) { await spool.reset(); return {checked: true, reset: true}; }
  }
  return {checked: true, reset: false};
}
