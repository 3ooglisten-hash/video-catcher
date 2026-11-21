// Playlist inference for blob (MSE) players.
//
// webRequest cannot read response bodies, so a playlist that is served under an
// ambiguous content type (text/plain, octet-stream, ...) and without a .m3u8
// suffix is invisible to classify(). Such players still fetch media segments
// afterwards. When one document has requested segments, the small,
// ambiguous responses it fetched just before the first segment are reported
// as playlist *candidates*.
//
// Nothing here makes a request. A candidate is only a hint: the save page
// verifies the body (#EXTM3U) after the user acknowledged the network notice,
// and a wrong guess fails there with HLS_HTML_RESPONSE / a parse error.
import {httpURL} from './media.mjs';

export const INFERENCE = Object.freeze({
  maxCandidateBytes: 512 * 1024,   // playlists are small; larger bodies are not candidates
  minWeakSegmentBytes: 64 * 1024,  // an ambiguous body this large looks like a segment
  minSegments: 2,                  // one request is not a stream
  fallbackWindowMs: 10000,         // unrelated candidates must precede the first segment closely
  maxPromotedPerDocument: 3,
  maxRecordsPerTab: 80
});

const AMBIGUOUS_TYPES = new Set(['', 'text/plain', 'text/html', 'application/octet-stream', 'binary/octet-stream', 'application/binary', 'application/unknown']);
const SEGMENT_TYPES = new Set(['video/mp2t', 'video/iso.segment', 'audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/mp2t']);
const SEGMENT_PATH = /\.(?:ts|m4s|m4a|aac|cmfv|cmfa|fmp4|mp2t)$/i;
// Clearly something else: scripts, styles, data and images are never playlists.
const NOT_PLAYLIST_PATH = /\.(?:js|mjs|css|json|map|xml|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|wasm|vtt|srt|key)$/i;

const baseType = mime => String(mime || '').toLowerCase().split(';')[0].trim();

// 'segment' | 'weak-segment' | 'candidate' | null
export function responseRole(url, mime, size, status = 200) {
  const safe = httpURL(url);
  if (!safe) return null;
  const path = new URL(safe).pathname;
  const type = baseType(mime);
  if (SEGMENT_PATH.test(path) || SEGMENT_TYPES.has(type)) return 'segment';
  if (!AMBIGUOUS_TYPES.has(type)) return null;
  if (Number.isSafeInteger(size) && size >= INFERENCE.minWeakSegmentBytes) return 'weak-segment';
  if (status !== 200 || NOT_PLAYLIST_PATH.test(path)) return null;
  if (Number.isSafeInteger(size) && size > INFERENCE.maxCandidateBytes) return null;
  return 'candidate';
}

const directoryOf = url => { const u = new URL(url); return u.origin + u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1); };

// 0: unrelated; 1: same origin only; 2 + depth: a segment lives under the
// candidate's directory (relative segment URIs), deeper directories first so
// that a root-level request (e.g. /analytics) never outranks /video/1/manifest.
export function scoreCandidate(candidateURL, segmentURLs) {
  const candidate = new URL(candidateURL), dir = directoryOf(candidateURL);
  const depth = candidate.pathname.split('/').length - 2;
  let score = 0;
  for (const value of segmentURLs) {
    const segment = new URL(value);
    if (segment.origin !== candidate.origin) continue;
    score = Math.max(score, (segment.origin + segment.pathname).startsWith(dir) ? 2 + depth : 1);
  }
  return score;
}

export function createInferenceTracker(now = () => Date.now()) {
  const tabs = new Map();
  const tab = id => {
    let entry = tabs.get(id);
    if (!entry) tabs.set(id, entry = {blob: false, records: [], promoted: new Set()});
    return entry;
  };
  const isSegment = (entry, record) => record.role === 'segment' || (entry.blob && record.role === 'weak-segment');

  function promoteDocument(entry, records) {
    const segments = records.filter(r => isSegment(entry, r));
    if (segments.length < INFERENCE.minSegments) return [];
    let room = INFERENCE.maxPromotedPerDocument - records.filter(r => entry.promoted.has(r.url)).length;
    if (room <= 0) return [];
    const first = Math.min(...segments.map(r => r.time));
    const segmentURLs = segments.map(s => s.url);
    const scored = records
      .filter(r => r.role === 'candidate' && r.time <= first)
      .map(r => ({...r, score: scoreCandidate(r.url, segmentURLs)}));
    // The best score includes already reported candidates, so a weaker one is
    // never reported later just because the stronger one is gone from the pool.
    const best = Math.max(0, ...scored.map(c => c.score));
    const candidates = scored.filter(c => !entry.promoted.has(c.url));
    // Directory matches: only the deepest ones. Otherwise only requests made
    // shortly before the first segment. At most two, most recent first.
    const picked = (best >= 2 ? candidates.filter(c => c.score === best)
      : candidates.filter(c => first - c.time <= INFERENCE.fallbackWindowMs))
      .sort((a, b) => b.score - a.score || b.time - a.time).slice(0, 2);
    const out = [];
    for (const c of picked.slice(-room)) {
      entry.promoted.add(c.url);
      out.push({url: c.url, documentId: c.documentId, frameId: c.frameId, requestContext: c.requestContext, score: c.score});
      if (--room <= 0) break;
    }
    return out;
  }

  return {
    reset(id) { tabs.delete(id); },
    forget(id) { tabs.delete(id); },
    setBlob(id, blob) { tab(id).blob = !!blob; },
    observe(id, {url, mime, size, status, documentId = '', frameId = 0, requestContext} = {}) {
      const role = responseRole(url, mime, size, status);
      if (!role) return null;
      const entry = tab(id);
      entry.records.push({role, url: httpURL(url), documentId, frameId, requestContext, time: now()});
      if (entry.records.length > INFERENCE.maxRecordsPerTab) {
        // Keep candidates longer than segments: they are what gets reported.
        const drop = entry.records.findIndex(r => r.role !== 'candidate');
        entry.records.splice(drop >= 0 ? drop : 0, 1);
      }
      return role;
    },
    stats(id) {
      const entry = tabs.get(id);
      if (!entry) return {segments: 0, inferred: 0};
      return {segments: entry.records.filter(r => isSegment(entry, r)).length, inferred: entry.promoted.size};
    },
    // New candidates to report, per document; each URL is reported once.
    promote(id) {
      const entry = tabs.get(id);
      if (!entry) return [];
      const out = [];
      for (const documentId of new Set(entry.records.map(r => r.documentId))) {
        out.push(...promoteDocument(entry, entry.records.filter(r => r.documentId === documentId)));
      }
      return out;
    }
  };
}
