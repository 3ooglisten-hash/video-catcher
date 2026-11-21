// Runs in the page's MAIN world at document_start. Players that hand a
// MediaSource to <video src="blob:..."> never expose a file URL; the bytes
// only exist as appendBuffer() calls. Keep a copy of what the page appends so
// the user can save what was played. Nothing leaves the page from here: the
// worker reads summaries and asks for page-origin blob URLs via scripting.
(() => {
  const KEY = '__videoCatcherMSE';
  const MS = globalThis.MediaSource, SB = globalThis.SourceBuffer;
  if (Object.hasOwn(globalThis, KEY) || !MS || !SB) return;

  const MAX_TOTAL = 2 * 1024 ** 3;   // per document; stop recording beyond this
  const MAX_CAPTURES = 12;
  const INIT_SCAN = 1024 * 1024;
  const captures = new Map();
  const bySource = new WeakMap(), byBuffer = new WeakMap();
  let sequence = 0, total = 0, pageEncrypted = false;

  const ascii = text => Array.from(text, c => c.charCodeAt(0));
  const BOX = {ftyp: ascii('ftyp'), moov: ascii('moov')};
  const PROTECTED = ['pssh', 'tenc', 'encv', 'enca', 'sinf'].map(ascii);
  const EBML = [0x1a, 0x45, 0xdf, 0xa3], CLUSTER = [0x1f, 0x43, 0xb6, 0x75];
  const at = (bytes, offset, pattern) => pattern.every((value, i) => bytes[offset + i] === value);
  const find = (bytes, pattern, limit) => {
    for (let i = 0, end = Math.min(bytes.length, limit) - pattern.length; i <= end; i++) if (at(bytes, i, pattern)) return i;
    return -1;
  };
  const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

  // Length of the initialization segment at the start of `bytes`, or 0.
  function initLength(bytes) {
    if (at(bytes, 0, EBML)) {
      const cluster = find(bytes, CLUSTER, INIT_SCAN);
      return cluster > 0 ? cluster : bytes.length;
    }
    if (!(at(bytes, 4, BOX.ftyp) || at(bytes, 4, BOX.moov))) return 0;
    let offset = 0, sawMoov = false;
    while (offset + 8 <= bytes.length) {
      const view = new DataView(bytes.buffer, bytes.byteOffset + offset);
      let size = view.getUint32(0);
      const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
      if (size === 1 && offset + 16 <= bytes.length) size = Number(view.getBigUint64(8));
      if (type === 'moof' || type === 'mdat' || type === 'styp' || type === 'sidx' || size < 8) break;
      offset += size;
      if (type === 'moov') { sawMoov = true; break; }
    }
    return sawMoov ? Math.min(offset, bytes.length) : 0;
  }

  function evict() {
    // Drop the oldest finished recordings first when space or slots run out.
    for (const capture of [...captures.values()].sort((a, b) => a.updated - b.updated)) {
      if (captures.size <= MAX_CAPTURES && total <= MAX_TOTAL) return;
      // 'ended' still plays and reopens on seek; only 'closed' is detached.
      if (capture.source?.readyState !== 'closed') continue;
      total -= capture.bytes;
      captures.delete(capture.id);
    }
  }

  function captureOf(source) {
    let capture = bySource.get(source);
    if (!capture) {
      capture = {id: ++sequence, created: Date.now(), updated: Date.now(), source, tracks: [], bytes: 0,
        encrypted: false, truncated: false, url: ''};
      bySource.set(source, capture);
      captures.set(capture.id, capture);
      evict();
    }
    return capture;
  }

  function record(buffer, data) {
    const owner = byBuffer.get(buffer);
    // After truncation stop entirely: later small (audio) chunks would leave gaps.
    if (!owner || !captures.has(owner.capture.id) || owner.capture.truncated) return;
    const {capture, track} = owner;
    let bytes;
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else return;
    if (!bytes.length) return;
    capture.updated = Date.now();
    const initSize = initLength(bytes);
    let generation = track.generations.at(-1);
    if (initSize) {
      const init = bytes.slice(0, initSize);
      if (PROTECTED.some(pattern => find(init, pattern, init.length) >= 0)) capture.encrypted = true;
      // A re-appended identical init (seek, reattach) continues the same file;
      // a different one (quality or codec switch) starts a new generation.
      if (!generation || track.forceNew || !generation.init || !same(generation.init, init)) {
        generation = {init, chunks: [], bytes: init.length};
        track.generations.push(generation);
        track.forceNew = false;
        total += init.length; capture.bytes += init.length; track.bytes += init.length;
      }
      bytes = bytes.subarray(initSize);
      if (!bytes.length) return;
    }
    if (!generation) {
      generation = {init: null, chunks: [], bytes: 0};
      track.generations.push(generation);
    }
    if (total + bytes.length > MAX_TOTAL) { evict(); if (total + bytes.length > MAX_TOTAL) { capture.truncated = true; return; } }
    generation.chunks.push(bytes.slice());
    generation.bytes += bytes.length; track.bytes += bytes.length; capture.bytes += bytes.length; total += bytes.length;
  }

  const wrap = (target, name, make) => {
    const original = target[name];
    if (typeof original !== 'function') return;
    const replacement = make(original);
    Object.defineProperty(replacement, 'name', {value: original.name});
    Object.defineProperty(replacement, 'length', {value: original.length});
    target[name] = replacement;
  };

  wrap(MS.prototype, 'addSourceBuffer', original => function addSourceBuffer(type) {
    const buffer = original.apply(this, arguments);
    try {
      const capture = captureOf(this);
      const track = {mime: String(type).slice(0, 200), generations: [], bytes: 0, forceNew: false};
      capture.tracks.push(track);
      byBuffer.set(buffer, {capture, track});
    } catch {}
    return buffer;
  });
  wrap(SB.prototype, 'appendBuffer', original => function appendBuffer(data) {
    // Record only what the browser accepted; a rejected append is retried.
    const result = original.apply(this, arguments);
    try { record(this, data); } catch {}
    return result;
  });
  wrap(SB.prototype, 'changeType', original => function changeType(type) {
    const result = original.apply(this, arguments);
    try {
      const owner = byBuffer.get(this);
      if (owner) { owner.track.mime = String(type).slice(0, 200); owner.track.forceNew = true; }
    } catch {}
    return result;
  });
  wrap(URL, 'createObjectURL', original => function createObjectURL(object) {
    const url = original.apply(this, arguments);
    try { if (object instanceof MS) captureOf(object).url = url; } catch {}
    return url;
  });
  if (globalThis.HTMLMediaElement) wrap(HTMLMediaElement.prototype, 'setMediaKeys', original => function setMediaKeys(keys) {
    if (keys) pageEncrypted = true;
    return original.apply(this, arguments);
  });
  addEventListener('encrypted', () => { pageEncrypted = true; }, true);

  const largest = track => track.generations.reduce((best, item) => !best || item.bytes > best.bytes ? item : best, null);
  const exported = new Set();
  const api = Object.freeze({
    list() {
      return [...captures.values()].filter(capture => capture.bytes > 0).map(capture => {
        let duration = 0;
        try { duration = Number.isFinite(capture.source.duration) ? capture.source.duration : 0; } catch {}
        return {id: capture.id, bytes: capture.bytes, created: capture.created, updated: capture.updated, duration,
          active: capture.source.readyState === 'open', encrypted: capture.encrypted || pageEncrypted, truncated: capture.truncated,
          tracks: capture.tracks.filter(track => track.bytes > 0).map(track => ({mime: track.mime, bytes: track.bytes,
            generations: track.generations.length, saved: largest(track)?.bytes || 0}))};
      });
    },
    // Page-origin blob URLs for the largest generation of each track. The
    // isolated content script of this same document reads them.
    export(id) {
      const capture = captures.get(id);
      if (!capture) return {code: 'MSE_CAPTURE_GONE'};
      if (capture.encrypted || pageEncrypted) return {code: 'MSE_PROTECTED'};
      const tracks = [];
      for (const track of capture.tracks) {
        const generation = largest(track);
        // Media without its init segment cannot be decoded or remuxed.
        if (!generation?.init || !generation.chunks.length) continue;
        const mime = track.mime.split(';')[0].trim() || 'application/octet-stream';
        const blob = new Blob([generation.init, ...generation.chunks], {type: mime});
        const url = URL.createObjectURL(blob);
        exported.add(url);
        setTimeout(() => { if (exported.delete(url)) URL.revokeObjectURL(url); }, 15 * 60 * 1000);
        tracks.push({url, mime: track.mime, bytes: blob.size});
      }
      return tracks.length ? {code: 'MSE_EXPORTED', tracks} : {code: 'MSE_CAPTURE_EMPTY'};
    },
    release(urls) {
      for (const url of Array.isArray(urls) ? urls : []) if (exported.delete(url)) URL.revokeObjectURL(url);
    },
    clear(id) {
      const capture = captures.get(id);
      if (!capture) return false;
      total -= capture.bytes;
      capture.bytes = 0; capture.truncated = false;
      const live = capture.source.readyState !== 'closed';
      for (const track of capture.tracks) {
        // A live player will not resend its init segment: keep it so later
        // media segments still form a playable file.
        const init = live ? track.generations.at(-1)?.init : null;
        track.generations = init ? [{init, chunks: [], bytes: init.length}] : [];
        track.bytes = init?.length || 0; capture.bytes += track.bytes; total += track.bytes;
      }
      if (!live) captures.delete(id);
      return true;
    }
  });
  Object.defineProperty(globalThis, KEY, {value: api, enumerable: false, configurable: false, writable: false});
})();
