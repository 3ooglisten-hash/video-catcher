// Imported by the source document's isolated content script (web accessible).
// Reads the page-origin blob URLs exported by mse-capture.js, copies encoded
// packets of the recorded tracks into one MP4/WebM without re-encoding, and
// hands the file to the browser as a normal download.
import {Input,Output,BlobSource,ALL_FORMATS,EncodedPacketSink,EncodedVideoPacketSource,EncodedAudioPacketSource,
  Mp4OutputFormat,WebMOutputFormat,BufferTarget,AppendOnlyStreamTarget} from './vendor/mediabunny-1.61.5.mjs';
import {fileName} from './media.mjs';
import {ZipWriter} from './zip-stream.mjs';

const VIDEO_EPSILON = 0.01, AUDIO_OVERLAP = 0.25;
// The remux holds inputs plus one in-memory output (one ArrayBuffer, ~2 GB
// cap). Above this size save the recorded tracks as they are instead.
const REMUX_LIMIT = 1024 ** 3;

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = name; link.rel = 'noopener';
  link.click();
  // Revoking too early cancels a download that has not started reading yet.
  setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
  return url;
}

function extensionOf(mime) {
  const type = mime.split(';')[0].trim().toLowerCase();
  return type.endsWith('/webm') ? 'webm' : type === 'audio/mp4' ? 'm4a' : type === 'audio/mpeg' ? 'mp3' : type === 'video/mp2t' ? 'ts' : 'mp4';
}

// Packets arrive in append order. Seeking back re-appends media already seen;
// skip from such a key frame until the timeline moves past what was written.
function guard(type) {
  let end = -Infinity, skipping = false, lastAudio = -Infinity;
  return packet => {
    if (type === 'audio') {
      // A seek may repeat the last audio frames. Moving those packets to
      // the current end would shift every subsequent frame forward.
      if (packet.timestamp <= lastAudio || packet.timestamp < end - AUDIO_OVERLAP) return null;
      lastAudio = packet.timestamp;
      if (packet.timestamp < end) packet = packet.clone({timestamp: end});
    } else {
      if (packet.type === 'key') skipping = packet.timestamp < end - VIDEO_EPSILON;
      if (skipping) return null;
    }
    end = Math.max(end, packet.timestamp + (packet.duration || 0));
    return packet;
  };
}

async function remux(inputs, format, full = null) {
  const allowed = format.getSupportedCodecs();
  const tracks = [];
  for (const input of inputs) for (const track of await input.getTracks()) {
    if (!['video', 'audio'].includes(track.type)) continue;
    const codec = await track.getCodec();
    if (!codec || !allowed.includes(codec)) throw new Error('MSE_CODEC_UNSUPPORTED');
    tracks.push({track, codec, decoderConfig: await track.getDecoderConfig()});
  }
  if (!tracks.some(item => item.track.type === 'video')) throw new Error('MSE_NO_VIDEO');
  let base = Infinity;
  for (const item of tracks) {
    const sink = new EncodedPacketSink(item.track);
    if (full?.orderShortCapture) {
      // A timestamped link can append the last GOP before the first one.
      // Sort independent groups while preserving decoding order within each.
      const groups = [];
      for await (const packet of sink.packets()) {
        if (!groups.length || packet.type === 'key' || item.track.type === 'audio') groups.push([]);
        groups.at(-1).push(packet);
      }
      groups.sort((a,b) => a[0].timestamp-b[0].timestamp);
      item.iterator = groups.flat().values();
      if (groups.length) base = Math.min(base,groups[0][0].timestamp);
    } else {
      item.iterator = sink.packets()[Symbol.asyncIterator]();
      try { const first = await sink.getFirstPacket(); if (first && Number.isFinite(first.timestamp)) base = Math.min(base, first.timestamp); } catch {}
    }
  }
  if (!Number.isFinite(base)) base = 0;
  const output = new Output({format, target: full?.target ?? new BufferTarget()});
  const pumps = [];
  for (const item of tracks) {
    const video = item.track.type === 'video';
    const source = video ? new EncodedVideoPacketSource(item.codec) : new EncodedAudioPacketSource(item.codec);
    if (video) output.addVideoTrack(source, format instanceof Mp4OutputFormat ? {transformationMatrix: await item.track.getTransformationMatrix()} : {});
    else output.addAudioTrack(source);
    pumps.push({type:item.track.type, source, meta: {decoderConfig: item.decoderConfig}, accept: guard(item.track.type), count: 0, next: null, spans:full ? [] : null,
      iterator: item.iterator});
  }
  const advance = async pump => {
    for (;;) {
      const item = await pump.iterator.next();
      if (item.done) { pump.next = null; pump.source.close(); return; }
      let packet = item.value;
      if (base) packet = packet.clone({timestamp: packet.timestamp - base});
      if (packet.timestamp < -0.0005) continue;
      packet = pump.accept(packet);
      if (packet) { pump.next = packet; return; }
    }
  };
  try {
    await output.start();
    for (const pump of pumps) await advance(pump);
    // One pending packet per track keeps interleaving bounded.
    while (pumps.some(pump => pump.next)) {
      const pump = pumps.filter(p => p.next).reduce((a, b) => a.next.timestamp <= b.next.timestamp ? a : b);
      await pump.source.add(pump.next, pump.meta);
      pump.spans?.push([pump.next.timestamp, pump.next.duration]);
      pump.count++;
      await advance(pump);
    }
    if (pumps.some(pump => !pump.count)) throw new Error('MSE_TRACK_EMPTY');
    if (full) for (const pump of pumps) {
      let end = 0;
      for (const [start,length] of pump.spans.sort((a,b) => a[0]-b[0])) {
        if (!Number.isFinite(start+length) || start-end > 0.2) throw Error('트랙 중간에 빠진 구간이 있습니다.');
        end = Math.max(end,start+length);
      }
      full.ends.push({type:pump.type,end});
    }
    await output.finalize();
    return output.target.buffer;
  } catch (error) {
    await output.cancel().catch(() => {});
    for (const pump of pumps) await pump.iterator.return?.().catch(() => {});
    throw error;
  }
}

// Keep only the finalized output in the source document's isolated world.
// No media bytes or page-controlled download URLs cross the scripting boundary.
const pending = new Map();
export function resolveCapture(key, save) {
  const item = pending.get(key);
  if (!item) return false;
  const result=save?download(item.blob,item.name):true;
  clearTimeout(item.timer);
  pending.delete(key);
  return result;
}

export async function saveFullCapture(tracks, title, duration, allowRecovery = true, partial = false, returnBlob = false, disk = false) {
  if (!Number.isFinite(duration) || duration <= 0) throw Error('영상 길이가 유효하지 않습니다.');
  const inputs = [], parts = [];
  let writer,file;
  let bytes = 0;
  try {
    for (const track of tracks) {
      if (track.blob instanceof Blob) {
        bytes+=track.blob.size;
        inputs.push(new Input({source:new BlobSource(track.blob),formats:ALL_FORMATS}));
        continue;
      }
      const url = new URL(track.url);
      if (url.protocol !== 'blob:' || url.origin !== location.origin) throw Error('원본 프레임의 트랙을 찾을 수 없습니다.');
      const response = await fetch(url);
      if (!response.ok) throw Error('수집한 트랙을 읽을 수 없습니다.');
      const blob = await response.blob();
      bytes += blob.size;
      inputs.push(new Input({source:new BlobSource(blob), formats:ALL_FORMATS}));
    }
    // Write fragmented MP4 as packets arrive. Only the extension's serialized
    // job owns this scratch file. The next run overwrites interrupted output.
    if (disk && returnBlob && bytes>8*1024**2 && location.protocol==='chrome-extension:') {
      try {
        const root=await navigator.storage.getDirectory();
        file=await root.getFileHandle('vc-hybrid-output.tmp',{create:true});
        writer=await file.createWritable();
      } catch { file=null; }
    }
    let buffered=0;
    async function flush() {
      if (!writer || !parts.length) return;
      await writer.write(new Blob(parts));
      parts.length=0;
      buffered=0;
    }
    const target = new AppendOnlyStreamTarget(new WritableStream({
      write(chunk) {
        parts.push(new Blob([chunk]));
        buffered+=chunk.byteLength;
        if (writer && buffered>=4*1024**2) return flush();
      }
    }));
    const ends = [];
    await remux(inputs,new Mp4OutputFormat({fastStart:'fragmented'}),{target,duration,ends,
      orderShortCapture:duration<=180 && bytes<=32*1024**2});
    if (writer) { await flush(); await writer.close(); writer=null; }
    const blob = file?new Blob([await file.getFile()],{type:'video/mp4'}):new Blob(parts,{type:'video/mp4'});
    // Use the encoded timestamps after gap validation, never the rounded UI percentage.
    if (partial && ends.length && ends.every(({end}) => end>=duration*0.99 && end<=duration+0.25)) {
      const partialEnd=Math.min(...ends.map(t=>t.end));
      if (returnBlob) return {blob,partialEnd};
      const url=download(blob,'수집본_'+fileName(title,'','','mp4'));
      return {partialEnd,url};
    }
    if (ends.some(({end}) => Math.abs(end-duration) > 0.25)) {
      // A failed parallel join must still retry with the original player.
      if (!allowRecovery) throw Error('병렬 수집 트랙 길이가 다릅니다.');
      const key = crypto.randomUUID();
      const timer = setTimeout(() => resolveCapture(key,false), 600000);
      pending.set(key,{blob,name:'수집본_'+fileName(title,'','','mp4'),timer});
      return {key,ends};
    }
    if (returnBlob) return {blob};
    return {url:download(blob,fileName(title,'','','mp4'))};
  } finally { if (writer) await writer.abort().catch(()=>{}); for (const input of inputs) input.dispose(); }
}

export async function saveParallelCapture(groups,title,duration,partial=false,fastKey=null) {
  if (fastKey && !partial) {
    try {
      const {assembleFast}=await import('./mse-fast.mjs');
      const blob=await assembleFast(fastKey,groups,duration);
      return {url:download(blob,fileName(title,'','','mp4')),fast:true};
    } catch { /* Keep the original groups for the compatibility muxer. */ }
  }
  const {joinTrackParts}=await import('./mse-join.mjs');
  const tracks=[];
  try {
    if (groups.length<3 || groups.length>6 || !groups[0]?.length || groups[0].length>2 ||
        !groups.every(g=>g.length===groups[0].length)) throw Error('트랙 구성이 다릅니다.');
    for (const {mime} of groups[0]) {
      const blobs=[];
      for (const group of groups) {
        const matches=group.filter(t=>t.mime===mime);
        if (matches.length!==1) throw Error('트랙 구성이 다릅니다.');
        const url=new URL(matches[0].url);
        if (url.protocol!=='blob:' || url.origin!==location.origin) throw Error('트랙 출처가 다릅니다.');
        const response=await fetch(url);
        if (!response.ok) throw Error('트랙을 읽지 못했습니다.');
        blobs.push(await response.blob());
      }
      tracks.push({mime,url:URL.createObjectURL(await joinTrackParts(blobs))});
    }
    return await saveFullCapture(tracks,title,duration,false,partial);
  } finally { for (const track of tracks) URL.revokeObjectURL(track.url); }
}

export async function saveCapture(tracks, title, {rawOnly = false} = {}) {
  const blobs = [];
  for (const track of tracks) {
    const response = await fetch(track.url);
    if (!response.ok) throw new Error('MSE_CAPTURE_GONE');
    blobs.push({blob: await response.blob(), mime: track.mime});
  }
  const size = blobs.reduce((sum, item) => sum + item.blob.size, 0);
  const inputs = !rawOnly && size <= REMUX_LIMIT ? blobs.map(item => new Input({source: new BlobSource(item.blob), formats: ALL_FORMATS})) : [];
  let failure = rawOnly ? 'MSE_MULTIPLE_GENERATIONS' : inputs.length ? '' : 'MSE_TOO_LARGE';
  try {
    for (const format of inputs.length ? [new Mp4OutputFormat({fastStart: false}), new WebMOutputFormat()] : []) {
      try {
        const buffer = await remux(inputs, format);
        const extension = format instanceof Mp4OutputFormat ? 'mp4' : 'webm';
        download(new Blob([buffer], {type: extension === 'mp4' ? 'video/mp4' : 'video/webm'}), fileName(title, '', '', extension));
        return {code: 'MSE_DOWNLOAD_REQUESTED', mode: extension, bytes: buffer.byteLength, tracks: blobs.length};
      } catch (error) { failure = error?.message || String(error); }
    }
  } finally {
    for (const input of inputs) input.dispose();
  }
  // One archive avoids the browser silently blocking multiple automatic saves.
  const parts = [];
  const zip = new ZipWriter({write: async bytes => { parts.push(bytes); }, close: async () => {}, abort: async () => { parts.length = 0; }});
  for (let index = 0; index < blobs.length; index++) {
    const item = blobs[index];
    const kind = item.mime.toLowerCase().startsWith('audio/') ? 'audio' : 'video';
    await zip.start(`${kind}-${index + 1}.${extensionOf(item.mime)}`);
    for await (const bytes of item.blob.stream()) await zip.write(bytes);
    await zip.end();
  }
  await zip.add('README.txt', new TextEncoder().encode('Recorded media parts. Quality/codec changes are kept separately. Parts may cover different time ranges; this archive is not a complete merged video.\n'));
  await zip.close();
  const archive = new Blob(parts, {type: 'application/zip'});
  download(archive, fileName(title, '', '', 'zip'));
  return {code: 'MSE_ARCHIVE_REQUESTED', mode: 'zip', tracks: blobs.length, reason: failure.slice(0, 120), bytes: archive.size};
}
