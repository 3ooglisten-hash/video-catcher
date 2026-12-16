// Runs in the page's MAIN world at document_start. Players that hand a
// MediaSource to <video src="blob:..."> never expose a file URL; the bytes
// only exist as appendBuffer() calls. Keep a copy of what the page appends so
// the user can save what was played. Nothing leaves the page from here: the
// worker reads summaries and asks for page-origin blob URLs via scripting.
(() => {
  const KEY = '__videoCatcherMSE';
  const MS = globalThis.MediaSource, SB = globalThis.SourceBuffer;
  if (Object.hasOwn(globalThis, KEY) || !MS || !SB) return;

  const MAX_TOTAL = 256 * 1024 ** 2; // per document; includes initialization data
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

  function evict(incoming = 0, slots = 0) {
    // Drop the oldest finished recordings first when space or slots run out.
    for (const capture of [...captures.values()].sort((a, b) => a.updated - b.updated)) {
      if (captures.size + slots <= MAX_CAPTURES && total + incoming <= MAX_TOTAL) return;
      // 'ended' still plays and reopens on seek; only 'closed' is detached.
      if (capture.source?.readyState !== 'closed') continue;
      total -= capture.bytes;
      // Weak-map owners may outlive a detached source; release their buffers too.
      for (const track of capture.tracks) { track.generations = []; track.bytes = 0; }
      capture.bytes = 0;
      captures.delete(capture.id);
    }
  }

  function captureOf(source) {
    let capture = bySource.get(source);
    if (!capture) {
      evict(0, 1);
      if (captures.size >= MAX_CAPTURES) return null;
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
      const init = bytes.subarray(0, initSize);
      if (PROTECTED.some(pattern => find(init, pattern, init.length) >= 0)) capture.encrypted = true;
      // A re-appended identical init (seek, reattach) continues the same file;
      // a different one (quality or codec switch) starts a new generation.
      if (!generation || track.forceNew || !generation.init || !same(generation.init, init)) {
        evict(init.length);
        if (total + init.length > MAX_TOTAL) { capture.truncated = true; return; }
        generation = {init: init.slice(), mime: track.mime, chunks: [], bytes: init.length};
        track.generations.push(generation);
        track.forceNew = false;
        total += init.length; capture.bytes += init.length; track.bytes += init.length;
      }
      bytes = bytes.subarray(initSize);
      if (!bytes.length) return;
    }
    if (!generation) {
      generation = {init: null, mime: track.mime, chunks: [], bytes: 0};
      track.generations.push(generation);
    }
    if (total + bytes.length > MAX_TOTAL) { evict(bytes.length); if (total + bytes.length > MAX_TOTAL) { capture.truncated = true; return; } }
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
      if (!capture) return buffer;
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
    try { if (object instanceof MS) { const capture = captureOf(object); if (capture) capture.url = url; } } catch {}
    return url;
  });
  if (globalThis.HTMLMediaElement) wrap(HTMLMediaElement.prototype, 'setMediaKeys', original => function setMediaKeys(keys) {
    if (keys) pageEncrypted = true;
    return original.apply(this, arguments);
  });
  addEventListener('encrypted', () => { pageEncrypted = true; }, true);

  const exported = new Set();
  const readers = new Map();
  // Keep the original thirds as recovery boundaries. Each third can lend
  // its uncollected tail to one helper, with 8s on either side of a join.
  function createLane(start, stop, retries=0) {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    frame.setAttribute('sandbox','allow-scripts allow-same-origin');
    frame.allow = "autoplay 'none'";
    frame.src = location.href;
    document.body.append(frame);
    return {frame,start,stop,end:start,changed:performance.now(),id:0,tracks:null,bytes:0,retries};
  }
  function startRangePlayers(video) {
    if (window !== top || !['https://yasyadong04.tv', 'https://yasyadong05.tv'].includes(location.origin) || location.pathname !== '/' ||
        navigator.connection?.saveData || video.duration < 180 || new URLSearchParams(location.search).get('_Action') !== 'items' ||
        document.querySelectorAll('video').length !== 1) return [];
    const lanes = [];
    try {
      for (const i of [1,2]) lanes.push(createLane(video.duration*i/3-8, Math.min(video.duration,video.duration*(i+1)/3+8)));
      return lanes;
    } catch {
      for (const lane of lanes) lane.frame.remove();
      return [];
    }
  }
  function stopRangePlayers(reader) {
    for (const lane of reader.lanes) lane.frame.remove();
    reader.lanes = [];
    reader.stop = reader.duration;
    reader.adaptive = false;
  }
  function restartLane(reader,lane) {
    lane.frame.remove();
    Object.assign(lane,createLane(lane.start,lane.stop,lane.retries+1));
    reader.retries++;
    reader.sample = null;
  }
  function undoSplit(reader,extra) {
    const parent = extra.parent;
    parent.stop = extra.stop;
    extra.frame.remove();
    reader.lanes.splice(reader.lanes.indexOf(extra),1);
    // A completed child has already released its reader. Reopen just that
    // third when switching modes, never discard the other intact thirds.
    if (parent !== reader && parent.tracks) restartLane(reader,parent);
    reader.sample = reader.trial = null;
  }
  function legacy(reader) {
    reader.adaptive = false;
    try {
      for (const lane of [...reader.lanes]) if (lane.parent) undoSplit(reader,lane);
    } catch { stopRangePlayers(reader); }
  }
  function covered(reader) {
    return Math.min(reader.stop,reader.end) + reader.lanes.reduce((sum,lane)=>
      sum+Math.max(0,Math.min(lane.end,lane.stop)-lane.start-16),0);
  }
  function tune(reader) {
    if (!reader.adaptive || !reader.lanes.length || reader.retriedJoin) return;
    const now=performance.now(), end=covered(reader);
    if (now < reader.warmUntil) return;
    if (!reader.sample) { reader.sample={now,end}; return; }
    const elapsed=now-reader.sample.now;
    if (elapsed<6000) return;
    // Compare useful media seconds per second, not bytes (quality and
    // duplicate overlap would bias that measurement). Allow startup time.
    const speed=1000*(end-reader.sample.end)/elapsed;
    reader.sample={now,end};
    if (reader.trial) {
      const {lane,baseline}=reader.trial;
      if (speed < baseline*1.05 && !lane.tracks && !lane.parent.tracks) {
        undoSplit(reader,lane);
        reader.ceiling=reader.lanes.length;
        reader.best=baseline;
        return;
      }
      reader.trial=null;
    }
    if (!speed || reader.lanes.some(l=>!l.id || l.tracks)) return;
    if (reader.best && speed < reader.best*0.72) {
      const extra=reader.lanes.findLast(l=>l.parent && !l.parent.tracks && l.stop-l.end>60);
      if (extra) {
        undoSplit(reader,extra);
        reader.ceiling=reader.lanes.length;
        reader.best=0;
        return;
      }
    }
    reader.best=speed;
    if (reader.lanes.length>=reader.ceiling || end>reader.duration*0.7) return;
    const candidates=[reader,...reader.lanes].filter(l=>!l.parent && l.stop-l.end>110 &&
      !reader.lanes.some(extra=>extra.parent===l));
    const parent=candidates.sort((a,b)=>(b.stop-b.end)-(a.stop-a.end))[0];
    if (!parent) return;
    const middle=(parent.end+parent.stop)/2;
    const lane=createLane(middle-8,parent.stop);
    lane.parent=parent;
    parent.stop=middle+8;
    reader.lanes.splice(reader.lanes.indexOf(parent)+1,0,lane);
    reader.trial={lane,baseline:speed};
    reader.sample=null;
    reader.warmUntil=now+2000;
  }
  // Total coverage can include disjoint ranges. Only the last player
  // may finish short, and only after all preceding ranges are complete.
  function tailReady(reader) {
    if (!reader.lanes.length) return reader.stop===reader.duration && reader.end>=reader.duration*0.99;
    const last=reader.lanes.at(-1);
    return reader.stop-reader.end<=0.12 && reader.lanes.slice(0,-1).every(l=>l.tracks) &&
      !last.tracks && last.end>=reader.duration*0.99;
  }
  function pollRangePlayers(reader, finishTail) {
    for (const lane of reader.lanes) {
      if (lane.tracks) continue;
      try {
        const doc = lane.frame.contentDocument;
        const player = doc?.querySelector('video'), peer = lane.frame.contentWindow?.[KEY];
        if (player?.mediaKeys || (doc && doc.URL !== 'about:blank' && doc.URL !== location.href)) {
          stopRangePlayers(reader); return;
        }
        const tail = lane===reader.lanes.at(-1) && lane.end>=reader.duration*0.99 && lane.id;
        if (!lane.frame.isConnected || (!tail && (performance.now()-lane.changed > (lane.parent?8000:reader.fast?12000:20000) || player?.error))) throw Error('stalled');
        if (!peer || !player?.buffered.length || !Number.isFinite(player.duration)) continue;
        if (Math.abs(player.duration-reader.duration) > 0.25 || doc.querySelectorAll('video').length !== 1) {
          stopRangePlayers(reader); return;
        }
        const action = tail && finishTail ? 'tail' : lane.id ? 'poll' : 'start';
        if (!lane.id) {
          lane.id = peer.list().find(c=>peer.recordableUrl(c.id) === player.currentSrc)?.id;
          if (!lane.id) continue;
        }
        if (lane.pendingUrls) {
          peer.release(lane.pendingUrls);
          lane.pendingUrls=null;
        }
        const result = peer.readAhead(lane.id, reader.token, action, {start:lane.start,stop:lane.stop,fast:reader.fast});
        if (result.batch) {
          lane.pendingUrls=result.batch.map(t=>t.url);
          reader.batch.push(...result.batch);
        }
        lane.bytes=result.bytes || 0;
        if (result.tracks) { lane.tracks = result.tracks; lane.partialEnd=result.partialEnd; lane.end = result.partialEnd ?? lane.stop; }
        else if (result.end > lane.end) { lane.end=result.end; lane.changed=performance.now(); }
      } catch {
        try {
          if (lane.parent) { legacy(reader); return; }
          if (lane.retries<1) restartLane(reader,lane);
          else if (reader.lanes.length>2) {
            legacy(reader);
            if (!lane.parent && reader.lanes.includes(lane)) restartLane(reader,lane);
          }
          else stopRangePlayers(reader);
        } catch { stopRangePlayers(reader); }
        return;
      }
    }
    try { tune(reader); } catch { legacy(reader); }
  }
  function dropReader(id) {
    const reader = readers.get(id);
    if (reader) {
      clearTimeout(reader.timer);
      reader.events.abort();
      stopRangePlayers(reader);
    }
    readers.delete(id);
  }
  function advanceBuffer(video, capture, reader, minimumAdvance) {
    if (reader.paused || !video.paused || video.mediaKeys || pageEncrypted || capture.encrypted || capture.truncated) return;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= reader.end + 0.1) reader.end = Math.max(reader.end, video.buffered.end(i));
    }
    // Let the player finish a burst of appends. Leave enough free space for
    // its ordinary forward buffer until the save tab drains the next batch.
    // A range can start inside the last half second of a fragment.
    // Still advance the first seek when only this short remainder is buffered.
    const next = reader.end - (reader.child && reader.end-video.currentTime<=0.56 ? 0.03 : 0.5);
    if (!video.seeking && capture.bytes < 64 * 1024 ** 2 && reader.stop - reader.end > 0.12 &&
        next > video.currentTime + minimumAdvance) video.currentTime = next;
  }
  const api = Object.freeze({
    // Each poll consumes only complete, already-appended batches. Blob parts
    // let Chromium spool large tracks without retaining every JS byte array.
    readAhead(id, token, action, range) {
      const capture = captures.get(id);
      const video = capture && [...document.querySelectorAll('video')].find(v => v.currentSrc === capture.url);
      let reader = readers.get(id);
      if (reader && reader.token !== token) throw Error('이미 같은 영상을 수집하고 있습니다.');
      if (reader && (action==='pause' || action==='resume')) {
        reader.paused=action==='pause';
        clearTimeout(reader.timer);
        reader.timer=setTimeout(()=>dropReader(id),180000);
        reader.sample=null;
        for (const lane of reader.lanes) {
          lane.changed=performance.now();
          if (lane.id && !lane.tracks) {
            try { lane.frame.contentWindow[KEY].readAhead(lane.id,token,action); } catch {}
          }
        }
        return;
      }
      if (reader && action==='revert') {
        reader.paused=false;
        reader.retained=false;
        reader.child=false;
        reader.stop=reader.duration;
        reader.lanes=startRangePlayers(video);
        if (reader.lanes.length) reader.stop=reader.duration/3+8;
        return;
      }
      if (action === 'cancel') { dropReader(id); return; }
      if (reader && typeof action==='string' && /^retry:[1-5]$/.test(action)) {
        const failed=reader.lanes[Number(action.slice(6))-1];
        if (!failed?.tracks || failed.retries || reader.retriedJoin) return false;
        reader.retriedJoin=true;
        try { restartLane(reader,failed); return true; }
        catch { stopRangePlayers(reader); return false; }
      }
      if (action === 'legacy' && reader) { legacy(reader); return; }
      if (action === 'single' && reader) { stopRangePlayers(reader); return; }
      if (!video || capture.truncated || capture.encrypted || pageEncrypted || video.mediaKeys)
        throw Error('수집할 수 없습니다. 페이지를 새로고침하고 영상을 처음부터 다시 감지해 주세요.');
      if (!Number.isFinite(video.duration) || video.duration <= 0) throw Error('전체 길이를 확인할 수 없습니다.');
      if (!reader) {
        const needsStart = video.buffered.length && video.buffered.start(0) > 0.2;
        if (!['fast','start','classic','solo'].includes(action) || !video.buffered.length || (needsStart && video.duration > 180 && !range?.reuse))
          throw Error('영상 시작 구간이 필요합니다. 페이지를 새로고침한 뒤 다시 시도해 주세요.');
        const start = range?.start ?? 0, stop = range?.stop ?? video.duration;
        if (!Number.isFinite(start+stop) || start<0 || stop<=start || stop>video.duration+0.25) throw Error('잘못된 수집 범위입니다.');
        reader = {token, fast:action==='fast'||!!range?.fast, batch:[], retained:range?.retain===true, child:!!range, adaptive:!range && action==='start', retries:0, ceiling:5, duration: video.duration, end:start, stop, tracks:new Map(), bytes:0, timer:0, events:new AbortController(), lanes:[]};
        readers.set(id, reader);
        video.pause();
        if (!range && needsStart) video.currentTime = 0;
        if (range) { if (start>0) { api.clear(id); video.currentTime = start; } }
        else {
          reader.lanes = action==='solo' ? [] : startRangePlayers(video);
          if (reader.lanes.length) reader.stop = reader.duration/3+8;
        }
        // Background tabs can throttle timers. Advance only after both
        // tracks finish updating, and retry on seeked if a seek was pending.
        const onBuffered = () => {
          if ([...capture.source.sourceBuffers].some(buffer => buffer.updating)) return;
          advanceBuffer(video, capture, reader, 8);
        };
        const options = {signal:reader.events.signal};
        video.addEventListener('seeked', onBuffered, options);
        for (const buffer of capture.source.sourceBuffers)
          buffer.addEventListener('updateend', onBuffered, options);
      }
      if (reader.child && range && Number.isFinite(range.stop) && range.stop>range.start && range.stop<=reader.duration+0.25)
        reader.stop=range.stop;
      clearTimeout(reader.timer);
      reader.timer = setTimeout(() => dropReader(id), 180000);
      if (!video.paused || Math.abs(video.duration-reader.duration) > 0.25)
        throw Error('수집 중 영상이나 재생 상태가 변경되었습니다.');
      advanceBuffer(video, capture, reader, 0.05);
      const finishTail = action==='tail' && tailReady(reader);
      pollRangePlayers(reader,finishTail);
      const partialEnd = reader.lanes.length ? reader.lanes.at(-1).partialEnd :
        finishTail && reader.stop-reader.end>0.12 ? reader.end : undefined;
      const done = (reader.stop-reader.end<=0.12 || (!reader.lanes.length && partialEnd!=null)) &&
        reader.lanes.every(lane=>lane.tracks);
      if (capture.bytes >= 8 * 1024 ** 2 || done) {
        for (const track of capture.tracks) {
          if (!track.generations.length) continue;
          const [gen] = track.generations;
          if (track.generations.length !== 1 || !gen.init) throw Error('트랙 구성이 변경되었습니다. 화질을 고정한 뒤 다시 시도해 주세요.');
          let dest = reader.tracks.get(track);
          if (!dest) {
            dest = {gen, parts:[new Blob([gen.init])], mime:gen.mime};
            reader.tracks.set(track, dest);
          }
          if (dest.gen !== gen) throw Error('재생 기록이 초기화되었습니다.');
          if (!gen.chunks.length) continue;
          const blob = new Blob(gen.chunks);
          dest.parts.push(blob);
          reader.bytes += blob.size;
          track.bytes -= blob.size; capture.bytes -= blob.size; total -= blob.size;
          gen.bytes -= blob.size; gen.chunks = [];
        }
      }
      if (done || (reader.fast && reader.bytes-(reader.sealed||0)>=48*1024**2)) {
        reader.sealed=reader.bytes;
        const tracks = [...reader.tracks.values()].map(track => {
          const blob = new Blob(track.parts);
          const url = URL.createObjectURL(blob);
          exported.add(url);
          setTimeout(() => api.release([url]), 15 * 60 * 1000);
          if (reader.fast) track.uid??=crypto.randomUUID();
          return {url, mime:track.mime, size:blob.size,uid:track.uid};
        });
        if (!done) reader.batch.push(...tracks);
        else {
          if (reader.lanes.length) return {groups:[tracks,...reader.lanes.map(lane=>lane.tracks)], duration:reader.duration, partialEnd};
          if (!reader.retained) dropReader(id);
          return {tracks, duration:reader.duration, bytes:reader.bytes, partialEnd};
        }
      }
      const active=Number(reader.end < reader.stop-0.12)+reader.lanes.filter(l=>!l.tracks).length;
      const batch=reader.batch.splice(0);
      return {batch:batch.length?batch:null,end:Math.min(covered(reader),reader.duration), duration:reader.duration,
        bytes:reader.bytes+capture.bytes+reader.lanes.reduce((n,l)=>n+l.bytes,0),
        canSaveTail:tailReady(reader), helpers:reader.lanes.length, active, retries:reader.retries, adaptive:reader.adaptive};
    },
    recordableUrl(id) {
      const capture = captures.get(id);
      return capture && !capture.encrypted && !pageEncrypted ? capture.url : '';
    },
    list() {
      return [...captures.values()].filter(capture => capture.bytes > 0).map(capture => {
        let duration = 0;
        try { duration = Number.isFinite(capture.source.duration) ? capture.source.duration : 0; } catch {}
        return {id: capture.id, bytes: capture.bytes, created: capture.created, updated: capture.updated, duration,
          active: capture.source.readyState === 'open', encrypted: capture.encrypted || pageEncrypted, truncated: capture.truncated,
          tracks: capture.tracks.filter(track => track.bytes > 0).map(track => ({mime: track.mime, bytes: track.bytes,
            generations: track.generations.length, saved: track.generations.reduce((sum, item) => sum + (item.init && item.chunks.length ? item.bytes : 0), 0)}))};
      });
    },
    // Preserve every generation with its own MIME. Multiple generations are
    // exported separately, never paired by size with an unrelated audio span.
    export(id) {
      const capture = captures.get(id);
      if (!capture) return {code: 'MSE_CAPTURE_GONE'};
      if (capture.encrypted || pageEncrypted) return {code: 'MSE_PROTECTED'};
      const generations = capture.tracks.flatMap(track => track.generations).filter(item => item.init && item.chunks.length);
      if (generations.length > 8) return {code: 'MSE_TOO_MANY_PARTS'};
      const rawOnly = capture.tracks.some(track => track.generations.length > 1);
      const tracks = [];
      for (const generation of generations) {
        // Media without its init segment cannot be decoded or remuxed.
        if (!generation?.init || !generation.chunks.length) continue;
        const mime = generation.mime.split(';')[0].trim() || 'application/octet-stream';
        const blob = new Blob([generation.init, ...generation.chunks], {type: mime});
        const url = URL.createObjectURL(blob);
        exported.add(url);
        setTimeout(() => { if (exported.delete(url)) URL.revokeObjectURL(url); }, 15 * 60 * 1000);
        tracks.push({url, mime: generation.mime, bytes: blob.size});
      }
      return tracks.length ? {code: 'MSE_EXPORTED', tracks, rawOnly} : {code: 'MSE_CAPTURE_EMPTY'};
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
        track.generations = init ? [{init, mime: track.generations.at(-1).mime, chunks: [], bytes: init.length}] : [];
        track.bytes = init?.length || 0; capture.bytes += track.bytes; total += track.bytes;
      }
      if (!live) captures.delete(id);
      return true;
    }
  });
  Object.defineProperty(globalThis, KEY, {value: api, enumerable: false, configurable: false, writable: false});
})();
